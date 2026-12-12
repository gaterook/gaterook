package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.session.RunItem.AgentText;
import com.gaterook.core.development.internal.session.RunItem.Notice;
import com.gaterook.core.development.internal.session.RunItem.Thinking;
import com.gaterook.core.development.internal.session.RunItem.ToolCall;
import com.gaterook.core.development.internal.session.RunItem.ToolStatus;
import com.gaterook.core.development.internal.session.RunItem.Usage;
import com.gaterook.core.development.internal.session.SessionSink.TurnEnd;
import com.gaterook.plugin.protocol.Semver;
import java.time.Instant;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Predicate;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Claude Code's stream-json output as run items: streamed text and thinking ({@code <message id>:<block>}), tool calls
 * by their {@code toolu_…} ids, their results, the to-do list, the end of each turn with its usage, and the account's
 * limits. Text arrives twice (streamed, then whole in an {@code assistant} frame): the whole copy only counts for a
 * message that was not streamed. A subagent ({@code Task} or {@code Agent}) is a call of its own: its tool calls name it
 * as their parent, its text, to-do list and plan stay out of the conversation, and its {@code task_started} and
 * {@code task_notification} frames say which task it is and how it ended (a subagent in the background ends after its
 * call does). Called from the session's reader thread only, but for {@link #task}.
 */
final class ClaudeFrames {

  static final int MAX_OUTPUT = 2_000;
  private static final int MAX_INPUT = 1 << 20;
  /** The most background tasks counted: past that, the run shows the same, and their ids would only take room. */
  static final int MAX_BACKGROUND = 1_000;

  private record Block(String kind, String itemId, String name, StringBuilder input) {}

  private final SessionSink sink;
  private final JsonMapper json;
  private final List<AgentSession.Endpoint> endpoints;
  private String processKey;
  private String sessionId;
  private boolean resumed;
  private boolean processTotals;
  private String meteredSession;
  private boolean perModel;
  private final Set<String> streamed = new HashSet<>();
  private final Set<String> tools = new HashSet<>();
  private final Set<String> plans = new HashSet<>();
  private final Map<Integer, Block> blocks = new HashMap<>();
  private final Map<String, Integer> wholeBlocks = new HashMap<>();
  /** Claude's task id of each subagent call, as its {@code task_started} frame said. */
  private final Map<String, String> tasks = new ConcurrentHashMap<>();
  /** Subagent calls that went to the background: their call's result doesn't end them. */
  private final Set<String> background = new HashSet<>();
  /** Subagent calls that were stopped: their call's result, an error, doesn't make them failed. */
  private final Set<String> stopped = new HashSet<>();
  /**
   * The tasks Claude runs in the background, by task id: commands, subagents and monitors whose end wakes it. They are
   * the list of its last {@code background_tasks_changed}, or, from a program that sends none, the tasks a
   * backgrounded {@code task_started} began and no {@code task_notification} ended yet.
   */
  private final Set<String> running = new HashSet<>();
  /** Whether this program lists its background tasks itself ({@code background_tasks_changed}). */
  private boolean listing;
  /** How many background tasks the run last heard of. */
  private int reported;
  /**
   * Fewer tasks run than the run heard of. The work that ended wakes Claude, so the run hears of it with Claude's next
   * response or the end of its turn: never as a pause, waiting for the person, just before the turn it wakes for.
   */
  private boolean falling;
  /** A new program started: the run hears its count, none, with its first frame, on the reader's thread. */
  private boolean restarted;
  private String message;
  private String assistantError;
  private RunItem.Limit accountLimit;

  ClaudeFrames(SessionSink sink, JsonMapper json, List<AgentSession.Endpoint> endpoints) {
    this.sink = sink;
    this.json = json;
    this.endpoints = endpoints;
  }

  void opened(String sessionId, boolean resumed) {
    this.sessionId = sessionId;
    this.resumed = resumed;
    processKey = UUID.randomUUID().toString();
    processTotals = false;
    // The last program's background tasks ended with it.
    running.clear();
    listing = false;
    falling = false;
    restarted = true;
  }

  /** One frame that is not a control message. */
  void frame(JsonNode f) {
    if (restarted) {
      restarted = false;
      tell();
    }
    if (falling && response(f)) {
      // Claude responds: the turn the ended work woke it for began first.
      tell();
    }
    switch (ClaudeTools.text(f, "type") == null ? "" : ClaudeTools.text(f, "type")) {
      case "stream_event" -> {
        if (main(f)) {
          stream(f.get("event"));
        }
      }
      case "assistant" -> assistant(f);
      case "user" -> user(f);
      case "conversation_reset" -> {
        String next = ClaudeTools.text(f, "new_conversation_id");
        if (sessionId != null && sessionId.equals(ClaudeTools.text(f, "session_id"))
            && next != null && ClaudeStreamSession.SESSION_ID.matcher(next).matches()) {
          sessionId = next;
          resumed = false;
        }
      }
      case "rate_limit_event" -> rateLimit(f.get("rate_limit_info"));
      case "system" -> {
        switch (ClaudeTools.text(f, "subtype") == null ? "" : ClaudeTools.text(f, "subtype")) {
          case "init" -> {
            // Earlier CLIs start their cumulative counters at zero even when resuming a conversation.
            String version = ClaudeTools.text(f, "claude_code_version");
            processTotals = Semver.valid(version) && Semver.parse(version).compareTo(new Semver(2, 1, 277, null)) < 0;
          }
          case "compact_boundary" -> sink.item(new Notice("compact-" + Instant.now().toEpochMilli(),
              Notice.Level.INFO, "Claude Code compacted the conversation to make room."));
          case "task_started" -> taskStarted(f);
          case "task_notification" -> taskEnded(f);
          case "background_tasks_changed" -> backgroundTasks(f.get("tasks"));
          default -> {
            // Other system frames change nothing in the conversation.
          }
        }
      }
      default -> {
        // status, keep-alive, progress and the like change nothing in the conversation.
      }
    }
  }

  /**
   * The end of a turn from a {@code result} frame, with the conversation's usage as an item of its own.
   *
   * @param interrupted whether the run asked Claude to stop this turn
   */
  TurnEnd result(JsonNode f, boolean interrupted) {
    if (falling) {
      // A turn ends, or a notice ended one without a response: the run waits on what still runs in the background.
      tell();
    }
    String finalError = assistantError;
    assistantError = null;
    JsonNode u = f.get("usage");
    Usage usage = new Usage("usage", number(u, "input_tokens"), number(u, "output_tokens"),
        f.get("total_cost_usd") != null && f.get("total_cost_usd").isNumber() ? f.get("total_cost_usd").asDouble()
            : null, null);
    closeOpen();
    sink.item(usage);
    String subtype = ClaudeTools.text(f, "subtype");
    boolean error = f.get("is_error") != null && f.get("is_error").asBoolean(false);
    String reason = ClaudeTools.text(f, "stop_reason");
    if ("success".equals(subtype) && !error) {
      return new TurnEnd(switch (reason == null ? "" : reason) {
        case "max_tokens", "model_context_window_exceeded" -> "max_tokens";
        case "refusal" -> "refusal";
        default -> "end_turn";
      }, null, usage);
    }
    if (interrupted) {
      return new TurnEnd("cancelled", null, usage);
    }
    String text = ClaudeTools.text(f, "result");
    JsonNode errors = f.get("errors");
    if ((text == null || text.isBlank()) && errors != null && errors.isArray() && !errors.isEmpty()) {
      text = errors.get(0).isString() ? errors.get(0).asString() : errors.get(0).toString();
    }
    if ("error_max_turns".equals(subtype)) {
      text = "Claude Code reached its limit of turns.";
    }
    String stop = switch (finalError == null ? "" : finalError) {
      case "rate_limit" -> "usage_limit";
      case "max_output_tokens" -> "max_tokens";
      default -> "error";
    };
    if ("usage_limit".equals(stop) && accountLimit != null) {
      usage = new Usage(usage.itemId(), usage.inputTokens(), usage.outputTokens(), usage.costUsd(), null, accountLimit);
    }
    return new TurnEnd(stop, text == null || text.isBlank() ? "Claude Code stopped with an error." : cut(text), usage);
  }

  /** Streaming results mix cumulative per-model spend with a per-turn main-loop fallback. */
  void meter(JsonNode result, String turnId) {
    String id = ClaudeTools.text(result, "session_id");
    if (sessionId == null || !main(result) || (result.has("session_id") && !sessionId.equals(id))) return;
    if (id == null) id = sessionId;
    String scope = processTotals ? processKey : id;
    boolean baseline = !processTotals && resumed;
    boolean hasModels = result.path("modelUsage").isObject() && !result.path("modelUsage").isEmpty();
    if (!id.equals(meteredSession)) {
      if (!hasModels && SessionUsage.claudeSummary(result) == null) return;
      meteredSession = id;
      perModel = hasModels;
    }
    // A sparse error result must never add the whole conversation to its model counters a second time.
    if (perModel) {
      if (!hasModels) return;
      var readings = SessionUsage.claudeResult(result, endpoints);
      for (var usage : readings) {
        sink.cumulativeUsage(SessionUsage.key("claude-model", scope, id, usage.model()), usage, baseline);
      }
      // The first complete model map covers the restored history. A model added afterwards starts in this run.
      if (!readings.isEmpty()) resumed = false;
      return;
    }
    var usage = SessionUsage.claudeSummary(result);
    if (usage == null) return;
    String resultId = ClaudeTools.text(result, "uuid");
    if (resultId == null) resultId = turnId;
    var tokens = SessionUsage.counts(null, usage.inputTokens(), usage.cachedInputTokens(), usage.cacheWriteTokens(),
        usage.outputTokens(), null, false);
    if (tokens != null && resultId != null) sink.usage(SessionUsage.key("claude-turn", id, resultId), tokens);
    if (usage.costUsd() != null) {
      sink.cumulativeUsage(SessionUsage.key("claude-cost", scope, id),
          new RunItem.ModelUsage(null, null, null, null, null, usage.costUsd()), baseline);
      resumed = false;
    }
  }

  /** Claude's task id of the subagent whose call matches the run item, or {@code null} when Claude didn't say it. */
  String task(Predicate<String> matchesItem) {
    return tasks.entrySet().stream().filter(e -> matchesItem.test(e.getKey()))
        .map(Map.Entry::getValue).findFirst().orElse(null);
  }

  private void taskStarted(JsonNode f) {
    String call = ClaudeTools.text(f, "tool_use_id");
    String task = ClaudeTools.text(f, "task_id");
    if (!listing && task != null && f.path("is_backgrounded").asBoolean(false) && wakes(f)
        && running.size() < MAX_BACKGROUND) {
      running.add(task);
      report();
    }
    if (call == null || task == null || !tools.contains(call)) {
      return;
    }
    tasks.put(call, task);
    if (f.get("is_backgrounded") != null && f.get("is_backgrounded").asBoolean(false)) {
      background.add(call);
    }
  }

  /** A task ended: completed, failed, or stopped. A subagent's summary is its call's result. */
  private void taskEnded(JsonNode f) {
    String task = ClaudeTools.text(f, "task_id");
    // A program that lists its background tasks sends the list without the task next.
    if (!listing && task != null && running.remove(task)) {
      report();
    }
    String call = ClaudeTools.text(f, "tool_use_id");
    if (call == null || !tools.contains(call)) {
      return;
    }
    background.remove(call);
    tasks.remove(call);
    String status = ClaudeTools.text(f, "status") == null ? "" : ClaudeTools.text(f, "status");
    ToolStatus ended = switch (status) {
      case "completed" -> ToolStatus.COMPLETED;
      case "failed" -> ToolStatus.FAILED;
      default -> ToolStatus.STOPPED;
    };
    if (ended == ToolStatus.STOPPED) {
      stopped.add(call);
    }
    String summary = ClaudeTools.text(f, "summary");
    sink.item(new ToolCall(call, null, null, ended, null, null, summary == null || summary.isBlank() ? null
        : cut(summary)));
  }

  /**
   * Claude's whole list of the tasks it runs in the background, as Claude Code 2.1 sends it each time it changes. Like
   * Claude Desktop, the run leaves out what Claude Code runs for itself: {@code ambient} tasks and its {@code dream}.
   */
  private void backgroundTasks(JsonNode tasks) {
    listing = true;
    running.clear();
    if (tasks != null && tasks.isArray()) {
      for (JsonNode t : tasks) {
        String task = ClaudeTools.text(t, "task_id");
        if (task != null && wakes(t) && running.size() < MAX_BACKGROUND) {
          running.add(task);
        }
      }
    }
    report();
  }

  /** Whether a background task is one whose end wakes Claude to go on: not one Claude Code runs for itself. */
  private static boolean wakes(JsonNode task) {
    return !task.path("ambient").asBoolean(false) && !"dream".equals(ClaudeTools.text(task, "task_type"));
  }

  /** Tells the run how many background tasks run when there are more, and holds a fall back (see {@link #falling}). */
  private void report() {
    falling = running.size() < reported;
    if (!falling) {
      tell();
    }
  }

  /** Tells the run how many background tasks run, when that changed. */
  private void tell() {
    falling = false;
    if (running.size() != reported) {
      reported = running.size();
      sink.background(reported);
    }
  }

  /** Ends the text and thinking still streaming: their turn ended, was interrupted, or the program ended. */
  void closeOpen() {
    for (Block b : blocks.values()) {
      switch (b.kind()) {
        case "text" -> sink.item(new AgentText(b.itemId(), "", true));
        case "thinking" -> sink.item(new Thinking(b.itemId(), "", true));
        default -> {
          // A tool call that never ended its input: its call shows as it was.
        }
      }
    }
    blocks.clear();
  }

  private void stream(JsonNode e) {
    if (e == null) {
      return;
    }
    JsonNode index = e.get("index");
    int i = index == null ? -1 : index.asInt();
    switch (ClaudeTools.text(e, "type") == null ? "" : ClaudeTools.text(e, "type")) {
      case "message_start" -> {
        message = ClaudeTools.text(e.get("message"), "id");
        if (message != null) {
          streamed.add(message);
        }
        closeOpen();
      }
      case "content_block_start" -> {
        JsonNode b = e.get("content_block");
        String type = ClaudeTools.text(b, "type");
        if ("text".equals(type) || "thinking".equals(type)) {
          blocks.put(i, new Block(type, message + ":" + i, null, null));
        } else if ("tool_use".equals(type) && ClaudeTools.text(b, "id") != null) {
          String name = ClaudeTools.text(b, "name");
          blocks.put(i, new Block(type, ClaudeTools.text(b, "id"), name, new StringBuilder()));
          if (shown(name)) {
            tools.add(ClaudeTools.text(b, "id"));
            sink.item(new ToolCall(ClaudeTools.text(b, "id"), ClaudeTools.kind(name), ClaudeTools.title(name, null),
                ToolStatus.PENDING, null, null, null));
          }
        }
      }
      case "content_block_delta" -> {
        Block b = blocks.get(i);
        JsonNode d = e.get("delta");
        if (b == null || d == null) {
          return;
        }
        switch (ClaudeTools.text(d, "type") == null ? "" : ClaudeTools.text(d, "type")) {
          case "text_delta" -> sink.item(new AgentText(b.itemId(), ClaudeTools.text(d, "text"), false));
          case "thinking_delta" -> sink.item(new Thinking(b.itemId(), ClaudeTools.text(d, "thinking"), false));
          case "input_json_delta" -> {
            String part = ClaudeTools.text(d, "partial_json");
            if (part != null && b.input().length() + part.length() <= MAX_INPUT) {
              b.input().append(part);
            }
          }
          default -> {
            // Signatures and the like.
          }
        }
      }
      case "content_block_stop" -> {
        Block b = blocks.remove(i);
        if (b == null) {
          return;
        }
        switch (b.kind()) {
          case "text" -> sink.item(new AgentText(b.itemId(), "", true));
          case "thinking" -> sink.item(new Thinking(b.itemId(), "", true));
          default -> toolUse(b.itemId(), b.name(), parse(b.input().toString()), null);
        }
      }
      default -> {
        // message_delta, message_stop.
      }
    }
  }

  private void assistant(JsonNode f) {
    boolean main = main(f);
    if (main) {
      assistantError = ClaudeTools.text(f, "error");
    }
    JsonNode m = f.get("message");
    String id = ClaudeTools.text(m, "id");
    JsonNode content = m == null ? null : m.get("content");
    if (content == null || !content.isArray()) {
      return;
    }
    for (JsonNode b : content) {
      String type = ClaudeTools.text(b, "type");
      if ("tool_use".equals(type) && ClaudeTools.text(b, "id") != null) {
        toolUse(ClaudeTools.text(b, "id"), ClaudeTools.text(b, "name"), b.get("input"),
            main ? null : ClaudeTools.text(f, "parent_tool_use_id"));
      } else if (main && id != null && !streamed.contains(id) && ("text".equals(type) || "thinking".equals(type))) {
        // Not streamed: the whole block is the item.
        int n = wholeBlocks.merge(id, 1, Integer::sum) - 1;
        String text = ClaudeTools.text(b, type);
        sink.item("text".equals(type) ? new AgentText(id + ":" + n, text == null ? "" : text, true)
            : new Thinking(id + ":" + n, text == null ? "" : text, true));
      }
    }
  }

  private void user(JsonNode f) {
    if (f.get("isReplay") != null && f.get("isReplay").asBoolean(false)) {
      return;
    }
    JsonNode content = f.get("message") == null ? null : f.get("message").get("content");
    if (content == null || !content.isArray()) {
      return;
    }
    for (JsonNode b : content) {
      String id = ClaudeTools.text(b, "tool_use_id");
      if (!"tool_result".equals(ClaudeTools.text(b, "type")) || id == null || !tools.contains(id)
          || background.contains(id)) {
        // A subagent in the background goes on after its call answered: its task_notification ends it.
        continue;
      }
      boolean failed = b.get("is_error") != null && b.get("is_error").asBoolean(false);
      sink.item(new ToolCall(id, null, null, stopped.remove(id) ? null : failed ? ToolStatus.FAILED
          : ToolStatus.COMPLETED, null, null, output(b.get("content"))));
    }
  }

  /**
   * A tool call with its whole input; the same id again only updates it. {@code parent} names the subagent that made
   * it: a subagent's to-do list and plan are its own, not the run's.
   */
  private void toolUse(String id, String name, JsonNode input, String parent) {
    if (parent != null && !shown(name)) {
      return;
    }
    if (ClaudeTools.TODO.equals(name)) {
      sink.item(new RunItem.Plan("plan", ClaudeTools.steps(input)));
    } else if (ClaudeTools.EXIT_PLAN.equals(name)) {
      String plan = ClaudeTools.text(input, "plan");
      // The call comes streamed and then whole; text appends, so its plan is said once.
      if (plan != null && plans.add(id)) {
        sink.item(new AgentText(id, plan, true));
      }
    } else if (shown(name)) {
      boolean known = !tools.add(id);
      sink.item(new ToolCall(id, ClaudeTools.kind(name), ClaudeTools.title(name, input),
          known ? null : ToolStatus.PENDING, ClaudeTools.command(name, input), ClaudeTools.paths(name, input), null,
          parent));
    }
  }

  private void rateLimit(JsonNode info) {
    if (info == null) {
      return;
    }
    String status = ClaudeTools.text(info, "status");
    String type = ClaudeTools.text(info, "rateLimitType");
    StringBuilder text = new StringBuilder(type == null ? "Usage limit" : type.replace('_', ' '));
    if (status != null) {
      text.append(": ").append(status.replace('_', ' '));
    }
    JsonNode used = info.get("utilization");
    if (used != null && used.isNumber()) {
      text.append(", ").append(Math.round(used.asDouble() * 100)).append("% used");
    }
    Long resets = number(info, "resetsAt");
    if (resets != null && resets > 0 && resets <= Instant.MAX.getEpochSecond()) {
      text.append(", resets ").append(Instant.ofEpochSecond(resets));
    } else {
      resets = null;
    }
    RunItem.Limit limit = switch (status == null ? "" : status) {
      case "rejected" -> new RunItem.Limit(true, resets);
      case "allowed", "allowed_warning" -> new RunItem.Limit(false, null);
      default -> null;
    };
    if (limit != null) {
      accountLimit = limit;
    }
    sink.item(new Usage("rate-limit", null, null, null, text.toString(), limit));
  }

  /** The text of a tool's result, cut for the conversation. */
  static String output(JsonNode content) {
    if (content == null || content.isNull()) {
      return null;
    }
    if (content.isString()) {
      return cut(content.asString());
    }
    StringBuilder text = new StringBuilder();
    if (content.isArray()) {
      for (JsonNode c : content) {
        String t = ClaudeTools.text(c, "text");
        if (t != null) {
          text.append(text.isEmpty() ? "" : "\n").append(t);
        } else if (ClaudeTools.text(c, "type") != null) {
          text.append(text.isEmpty() ? "" : "\n").append('[').append(ClaudeTools.text(c, "type").toLowerCase(
              Locale.ROOT)).append(']');
        }
        if (text.length() > MAX_OUTPUT) {
          break;
        }
      }
    }
    return cut(text.toString());
  }

  static String cut(String text) {
    return text.length() <= MAX_OUTPUT ? text : text.substring(0, MAX_OUTPUT) + "…";
  }

  private static boolean shown(String name) {
    return !ClaudeTools.TODO.equals(name) && !ClaudeTools.QUESTION.equals(name)
        && !ClaudeTools.EXIT_PLAN.equals(name);
  }

  /**
   * A new response of the main conversation, streamed ({@code message_start}) or whole: Claude works on a turn. A
   * subagent's frames name its call as their {@code parent_tool_use_id}, and a subagent may work on after its turn.
   */
  static boolean response(JsonNode f) {
    String type = ClaudeTools.text(f, "type");
    return main(f) && ("assistant".equals(type)
        || "stream_event".equals(type) && "message_start".equals(ClaudeTools.text(f.get("event"), "type")));
  }

  /** A frame of the main conversation, not of a subagent. */
  private static boolean main(JsonNode f) {
    JsonNode parent = f.get("parent_tool_use_id");
    return parent == null || parent.isNull();
  }

  private static Long number(JsonNode node, String field) {
    JsonNode v = node == null ? null : node.get(field);
    return v == null || !v.isNumber() ? null : v.asLong();
  }

  private JsonNode parse(String text) {
    if (text.isBlank()) {
      return null;
    }
    try {
      return json.readTree(text);
    } catch (JacksonException e) {
      return null;
    }
  }
}
