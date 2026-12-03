package com.gaterook.core.development.internal.session;

import java.util.List;

/**
 * Something an agent said or did during a run, in one shape for every protocol. A session sends an item again with
 * the same id to update it: text arrives as deltas closed by {@code done}, a tool call moves from pending to
 * completed. A {@code null} field of an update leaves the earlier value.
 */
public sealed interface RunItem {

  String itemId();

  /**
   * What a tool call does; ACP's kinds plus MCP (a call to a GateRook endpoint) and AGENT (a subagent the agent
   * started: its title is what it was asked to do, and its own calls name it as their {@code parent}).
   */
  enum ToolKind { READ, EDIT, DELETE, MOVE, SEARCH, EXECUTE, THINK, FETCH, MCP, AGENT, OTHER }

  /** {@code STOPPED}: a subagent that was stopped before it finished. */
  enum ToolStatus { PENDING, IN_PROGRESS, COMPLETED, FAILED, STOPPED }

  /** The agent's answer text: {@code delta} is appended; {@code done} closes the item. */
  record AgentText(String itemId, String delta, boolean done) implements RunItem {}

  /** A message the person wrote to the agent in another app, brought into the run with the turn it started. */
  record UserText(String itemId, String text) implements RunItem {}

  /** The agent's reasoning, when it shares it. */
  record Thinking(String itemId, String delta, boolean done) implements RunItem {}

  /**
   * A tool call.
   *
   * @param command the shell command it runs, if any
   * @param paths   the files it reads or changes, as the agent names them
   * @param output  a short result for the conversation (the session trims long output)
   * @param parent  the subagent's call ({@link ToolKind#AGENT}) this call is one of, or {@code null} for the agent's own
   */
  record ToolCall(String itemId, ToolKind kind, String title, ToolStatus status, String command, List<String> paths,
      String output, String parent) implements RunItem {

    public ToolCall {
      paths = paths == null ? null : List.copyOf(paths);
    }

    /** A call of the agent itself. */
    public ToolCall(String itemId, ToolKind kind, String title, ToolStatus status, String command, List<String> paths,
        String output) {
      this(itemId, kind, title, status, command, paths, output, null);
    }

    /** This call as one of subagent {@code parent}'s; the same call for {@code null}. */
    public ToolCall under(String parent) {
      return parent == null ? this : new ToolCall(itemId, kind, title, status, command, paths, output, parent);
    }
  }

  /** The agent's plan or to-do list, replaced as a whole each time. */
  record Plan(String itemId, List<Step> steps) implements RunItem {

    public Plan {
      steps = List.copyOf(steps);
    }

    /** {@code status} is {@code pending}, {@code in_progress} or {@code completed}. */
    public record Step(String text, String status) {}
  }

  /** Tokens and cost of a turn or the conversation, and the account's limit when the agent reports one. */
  record Usage(String itemId, Long inputTokens, Long outputTokens, Double costUsd, String limit) implements RunItem {}

  /** Something the person should see that isn't the agent's answer: a warning, an error, a mode change. */
  record Notice(String itemId, Level level, String text) implements RunItem {

    public enum Level { INFO, WARNING, ERROR }
  }
}
