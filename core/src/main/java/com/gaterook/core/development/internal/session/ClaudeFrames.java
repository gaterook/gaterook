package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.session.RunItem.AgentText;
import com.gaterook.core.development.internal.session.RunItem.Notice;
import com.gaterook.core.development.internal.session.RunItem.Thinking;
import com.gaterook.core.development.internal.session.RunItem.ToolCall;
import com.gaterook.core.development.internal.session.RunItem.ToolStatus;
import com.gaterook.core.development.internal.session.RunItem.Usage;
import com.gaterook.core.development.internal.session.SessionSink.TurnEnd;
import java.time.Instant;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Claude Code's stream-json output as run items: streamed text and thinking ({@code <message id>:<block>}), tool calls
 * by their {@code toolu_…} ids, their results, the to-do list, the end of each turn with its usage, and the account's
 * limits. Text arrives twice (streamed, then whole in an {@code assistant} frame): the whole copy only counts for a
 * message that was not streamed. A subagent's text stays out of the conversation; its tool calls show. Called from the
 * session's reader thread only.
 */
final class ClaudeFrames {

  static final int MAX_OUTPUT = 2_000;
  private static final int MAX_INPUT = 1 << 20;

  private record Block(String kind, String itemId, String name, StringBuilder input) {}

  private final SessionSink sink;
  private final JsonMapper json;
  private final Set<String> streamed = new HashSet<>();
  private final Set<String> tools = new HashSet<>();
  private final Map<Integer, Block> blocks = new HashMap<>();
  private final Map<String, Integer> wholeBlocks = new HashMap<>();
  private String message;
  private String assistantError;
  private RunItem.Limit accountLimit;

  ClaudeFrames(SessionSink sink, JsonMapper json) {
    this.sink = sink;
    this.json = json;
  }

  /** One frame that is not a control message. */
  void frame(JsonNode f) {
    switch (ClaudeTools.text(f, "type") == null ? "" : ClaudeTools.text(f, "type")) {
      case "stream_event" -> {
        if (main(f)) {
          stream(f.get("event"));
        }
      }
      case "assistant" -> assistant(f);
      case "user" -> user(f);
      case "rate_limit_event" -> rateLimit(f.get("rate_limit_info"));
      case "system" -> {
        if ("compact_boundary".equals(ClaudeTools.text(f, "subtype"))) {
          sink.item(new Notice("compact-" + Instant.now().toEpochMilli(), Notice.Level.INFO, "Claude Code "
              + "compacted the conversation to make room."));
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
          default -> toolUse(b.itemId(), b.name(), parse(b.input().toString()));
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
        toolUse(ClaudeTools.text(b, "id"), ClaudeTools.text(b, "name"), b.get("input"));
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
      if (!"tool_result".equals(ClaudeTools.text(b, "type")) || id == null || !tools.contains(id)) {
        continue;
      }
      boolean failed = b.get("is_error") != null && b.get("is_error").asBoolean(false);
      sink.item(new ToolCall(id, null, null, failed ? ToolStatus.FAILED : ToolStatus.COMPLETED, null, null,
          output(b.get("content"))));
    }
  }

  /** A tool call with its whole input; the same id again only updates it. */
  private void toolUse(String id, String name, JsonNode input) {
    if (ClaudeTools.TODO.equals(name)) {
      sink.item(new RunItem.Plan("plan", ClaudeTools.steps(input)));
    } else if (ClaudeTools.EXIT_PLAN.equals(name)) {
      String plan = ClaudeTools.text(input, "plan");
      if (plan != null) {
        sink.item(new AgentText(id, plan, true));
      }
    } else if (shown(name)) {
      boolean known = !tools.add(id);
      sink.item(new ToolCall(id, ClaudeTools.kind(name), ClaudeTools.title(name, input),
          known ? null : ToolStatus.PENDING, ClaudeTools.command(name, input), ClaudeTools.paths(name, input), null));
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
