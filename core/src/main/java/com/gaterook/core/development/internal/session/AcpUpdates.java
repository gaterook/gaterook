package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.session.RunItem.ToolKind;
import com.gaterook.core.development.internal.session.RunItem.ToolStatus;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Consumer;
import tools.jackson.databind.JsonNode;

/**
 * Turns an ACP agent's {@code session/update} messages into run items: message and thought chunks into text items
 * (a new item whenever something else came between them), tool calls and their updates, and the plan. Called on the
 * session's events thread; {@link #tool} is read by permission requests on theirs.
 */
final class AcpUpdates {

  /** What is known of a tool call when the agent asks permission for it. */
  record Tool(ToolKind kind, String title, String command, List<String> paths) {}

  private final Consumer<RunItem> emit;
  private final Map<String, Tool> tools = new ConcurrentHashMap<>();
  private String text;
  private String thought;
  private String messageId;
  private int count;

  AcpUpdates(Consumer<RunItem> emit) {
    this.emit = emit;
  }

  /** ACP quota/status and quota/status_update both replace the entire account snapshot. Keep no provider URLs,
   * account IDs, free-form labels or metadata. A zero balance alone says nothing about the size of a plan. */
  boolean quota(JsonNode snapshot) {
    JsonNode pools = snapshot.path("pools");
    if (!pools.isArray() || pools.size() > 32) return false;
    List<RunItem.Window> windows = new ArrayList<>();
    for (var pool : pools) {
      String state = pool.path("state").asString("");
      if (!state.isEmpty() && !"available".equals(state) && !"exhausted".equals(state)) continue;
      JsonNode meters = pool.path("meters");
      if (!meters.isArray() || meters.size() > 32) continue;
      for (var meter : meters) {
        Double used = usedPercent(meter);
        if (used == null) continue;
        String label = switch (meter.path("window").asString("")) {
          case "PT5H" -> "5-hour limit";
          case "P1D", "PT24H" -> "Daily limit";
          case "P7D", "P1W" -> "Weekly limit";
          case "P1M" -> "Monthly limit";
          default -> "Plan limit " + (windows.size() + 1);
        };
        windows.add(new RunItem.Window(label, Math.min(100, used), SessionUsage.resetTime(meter, "resetsAt")));
        if (windows.size() == 32) break;
      }
      if (windows.size() == 32) break;
    }
    emit.accept(RunItem.Usage.snapshot(new RunItem.Quota(null, windows)));
    return true;
  }

  private static Double usedPercent(JsonNode meter) {
    if (meter.hasNonNull("usedPercent")) return SessionUsage.amount(meter, "usedPercent");
    Double limit = SessionUsage.amount(meter, "limit");
    Double used = SessionUsage.amount(meter, "used");
    Double left = SessionUsage.amount(meter, "remaining");
    if (limit == null && !meter.hasNonNull("limit") && used != null && left != null) limit = used + left;
    if (limit == null || !Double.isFinite(limit) || limit <= 0) return null;
    if (used == null && left != null && left <= limit) used = limit - left;
    return used == null ? null : Math.min(1, used / limit) * 100;
  }

  /** One update of turn {@code turn}; {@code false} for a kind this class doesn't map. */
  boolean apply(int turn, JsonNode update) {
    String kind = update.path("sessionUpdate").asString("");
    switch (kind) {
      case "agent_message_chunk" -> {
        String chunk = chunk(update);
        String id = JsonRpcAgentSession.text(update.get("messageId"));
        if (thought != null || (id != null && !id.equals(messageId))) {
          closeText();
        }
        messageId = id;
        if (chunk != null) {
          if (text == null) {
            text = "t" + turn + "-m" + (++count);
          }
          emit.accept(new RunItem.AgentText(text, chunk, false));
        }
      }
      case "agent_thought_chunk" -> {
        String chunk = chunk(update);
        if (text != null) {
          closeText();
        }
        if (chunk != null) {
          if (thought == null) {
            thought = "t" + turn + "-r" + (++count);
          }
          emit.accept(new RunItem.Thinking(thought, chunk, false));
        }
      }
      case "tool_call", "tool_call_update" -> {
        closeText();
        RunItem.ToolCall call = toolCall(update, kind.equals("tool_call"));
        if (call != null) {
          remember(call);
          emit.accept(call);
        }
      }
      case "plan" -> {
        closeText();
        List<RunItem.Plan.Step> steps = new ArrayList<>();
        for (JsonNode e : update.path("entries")) {
          String content = JsonRpcAgentSession.text(e.get("content"));
          if (content != null) {
            steps.add(new RunItem.Plan.Step(content, status(e.path("status").asString(""))));
          }
        }
        emit.accept(new RunItem.Plan("t" + turn + "-plan", steps));
      }
      case "user_message_chunk", "available_commands_update", "session_info_update" -> {
        // The person's own words, the agent's slash commands and its title: nothing for the run to show.
      }
      default -> {
        return false;
      }
    }
    return true;
  }

  /** Closes the open text and thought items, at a change of kind and at the end of a turn. */
  void closeText() {
    if (text != null) {
      emit.accept(new RunItem.AgentText(text, "", true));
      text = null;
    }
    if (thought != null) {
      emit.accept(new RunItem.Thinking(thought, "", true));
      thought = null;
    }
  }

  /** What the updates said about tool call {@code id}, or {@code null}. */
  Tool tool(String id) {
    return id == null ? null : tools.get(id);
  }

  private void remember(RunItem.ToolCall call) {
    tools.merge(call.itemId(), new Tool(call.kind(), call.title(), call.command(), call.paths()),
        (was, now) -> new Tool(now.kind() != null ? now.kind() : was.kind(),
            now.title() != null ? now.title() : was.title(),
            now.command() != null ? now.command() : was.command(),
            now.paths() != null ? now.paths() : was.paths()));
  }

  /** A tool call or its update; fields the update leaves out are {@code null} (the earlier value stays). */
  static RunItem.ToolCall toolCall(JsonNode u, boolean first) {
    String id = JsonRpcAgentSession.text(u.get("toolCallId"));
    if (id == null) {
      return null;
    }
    ToolKind kind = u.has("kind") ? kind(u.path("kind").asString("")) : first ? ToolKind.OTHER : null;
    ToolStatus status = u.has("status") ? toolStatus(u.path("status").asString(""))
        : first ? ToolStatus.PENDING : null;
    List<String> paths = paths(u);
    return new RunItem.ToolCall(id, kind, JsonRpcAgentSession.text(u.get("title")), status, command(u.get("rawInput")),
        paths.isEmpty() && !first && !u.has("locations") ? null : paths, output(u));
  }

  static ToolKind kind(String kind) {
    return switch (kind) {
      case "read" -> ToolKind.READ;
      case "edit" -> ToolKind.EDIT;
      case "delete" -> ToolKind.DELETE;
      case "move" -> ToolKind.MOVE;
      case "search" -> ToolKind.SEARCH;
      case "execute" -> ToolKind.EXECUTE;
      case "think" -> ToolKind.THINK;
      case "fetch" -> ToolKind.FETCH;
      default -> ToolKind.OTHER;
    };
  }

  private static ToolStatus toolStatus(String status) {
    return switch (status) {
      case "in_progress" -> ToolStatus.IN_PROGRESS;
      case "completed" -> ToolStatus.COMPLETED;
      case "failed" -> ToolStatus.FAILED;
      default -> ToolStatus.PENDING;
    };
  }

  /** A plan or to-do status as {@link RunItem.Plan.Step} has them. */
  static String status(String status) {
    return switch (status) {
      case "in_progress", "inProgress" -> "in_progress";
      case "completed", "cancelled" -> "completed";
      default -> "pending";
    };
  }

  /** Keep argument boundaries visible when the provider supplies an argv rather than a shell command. */
  static String command(JsonNode rawInput) {
    if (rawInput == null || !rawInput.isObject()) {
      return null;
    }
    JsonNode c = null;
    for (String name : List.of("command", "cmd", "CommandLine", "commandLine", "command_line")) {
      c = c != null ? c : rawInput.get(name);
    }
    if (c == null) {
      return null;
    }
    if (c.isArray()) {
      List<String> parts = new ArrayList<>();
      if (c.isEmpty()) return null;
      for (JsonNode argument : c) {
        if (!argument.isString()) return null;
        parts.add(argument.asString());
      }
      return parts.stream().allMatch(p -> p.matches("[a-zA-Z0-9_./=:@+-]+")) ? String.join(" ", parts) : c.toString();
    }
    return c.isString() ? JsonRpcAgentSession.text(c) : null;
  }

  /**
   * The files a tool call names: its locations, the files of its diffs, and the paths of its raw input
   * ({@code path}, {@code file_path}, {@code filePath}, {@code paths}, {@code cwd}), so a call that names its file
   * only there is still placed.
   */
  static List<String> paths(JsonNode u) {
    List<String> paths = new ArrayList<>();
    for (JsonNode l : u.path("locations")) {
      add(paths, JsonRpcAgentSession.text(l.get("path")));
    }
    for (JsonNode c : u.path("content")) {
      add(paths, "diff".equals(c.path("type").asString("")) ? JsonRpcAgentSession.text(c.get("path")) : null);
    }
    JsonNode raw = u.path("rawInput");
    for (String field : List.of("path", "file_path", "filePath")) {
      add(paths, JsonRpcAgentSession.text(raw.get(field)));
    }
    for (JsonNode p : raw.path("paths")) {
      add(paths, JsonRpcAgentSession.text(p));
    }
    add(paths, JsonRpcAgentSession.text(raw.get("cwd")));
    return paths;
  }

  private static void add(List<String> paths, String p) {
    if (p != null && !paths.contains(p)) {
      paths.add(p);
    }
  }

  /** The text a tool call returned, trimmed; {@code null} when the update carries none. */
  private static String output(JsonNode u) {
    StringBuilder b = new StringBuilder();
    for (JsonNode c : u.path("content")) {
      if ("content".equals(c.path("type").asString("")) && "text".equals(c.at("/content/type").asString(""))) {
        if (!b.isEmpty()) {
          b.append('\n');
        }
        b.append(c.at("/content/text").asString(""));
      }
    }
    if (b.isEmpty()) {
      JsonNode raw = u.get("rawOutput");
      String out = raw == null ? null : raw.isString() ? JsonRpcAgentSession.text(raw)
          : firstText(raw, "content", "stdout", "output", "combinedOutput", "combined_output");
      return JsonRpcAgentSession.trim(out);
    }
    return JsonRpcAgentSession.trim(b.toString());
  }

  private static String firstText(JsonNode object, String... names) {
    for (String n : names) {
      String t = JsonRpcAgentSession.text(object.get(n));
      if (t != null) {
        return t;
      }
    }
    return null;
  }

  /** The text of a message or thought chunk; other content (images, links) isn't shown. */
  private static String chunk(JsonNode update) {
    JsonNode content = update.get("content");
    return content != null && "text".equals(content.path("type").asString("")) ? content.path("text").asString("")
        : null;
  }
}
