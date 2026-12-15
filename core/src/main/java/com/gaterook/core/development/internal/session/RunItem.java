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
   * What a tool call does; ACP's kinds plus MCP (a call to a GateRook endpoint), SWITCH_MODE (plan approval) and AGENT (a subagent the agent
   * started: its title is what it was asked to do, and its own calls name it as their {@code parent}).
   */
  enum ToolKind { READ, EDIT, DELETE, MOVE, SEARCH, EXECUTE, THINK, FETCH, SWITCH_MODE, MCP, AGENT, OTHER }

  /** {@code STOPPED}: a subagent that was stopped before it finished. */
  enum ToolStatus { PENDING, IN_PROGRESS, COMPLETED, FAILED, STOPPED }

  /** An agent message can ask for a reply in the conversation while the current turn keeps working. */
  record AsyncQuestion(String title, List<String> options) {
    public AsyncQuestion {
      options = List.copyOf(options);
    }
  }

  /** Text arrives as deltas. The completed item carries any questions the provider attached to the message. */
  record AgentText(String itemId, String delta, boolean done, List<AsyncQuestion> questions) implements RunItem {
    public AgentText {
      questions = List.copyOf(questions);
    }

    public AgentText(String itemId, String delta, boolean done) {
      this(itemId, delta, done, List.of());
    }
  }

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

  /** A provider-reported limit and its optional reset time in Unix seconds. */
  record Limit(boolean reached, Long resetsAt, Scope scope) {

    public enum Scope { ACCOUNT, TURN }

    public Limit(boolean reached, Long resetsAt) {
      this(reached, resetsAt, Scope.ACCOUNT);
    }
  }

  /** Last main conversation context, independent of cumulative spend and account limits. */
  record Context(Long used, Long size) implements RunItem {
    @Override public String itemId() { return "context-usage"; }
  }

  /** Percentages and reset times (Unix seconds) are reported even before a limit is reached. */
  record Window(String label, double usedPercent, Long resetsAt) {}

  record Quota(String plan, List<Window> windows) {
    public Quota {
      windows = List.copyOf(windows);
    }
  }

  /** Tokens, cost and limit information. A count or a display label alone gives no limit status. */
  record Usage(String itemId, Long inputTokens, Long outputTokens, Double costUsd, String limit, Limit status,
      Quota quota) implements RunItem {

    /** A passive reading must never refresh a previous rejection or trigger a retry alert. */
    static Usage snapshot(Quota quota) {
      return new Usage("plan-usage", null, null, null, null, null, quota);
    }

    public Usage(String itemId, Long inputTokens, Long outputTokens, Double costUsd, String limit, Limit status) {
      this(itemId, inputTokens, outputTokens, costUsd, limit, status, null);
    }

    public Usage(String itemId, Long inputTokens, Long outputTokens, Double costUsd, String limit) {
      this(itemId, inputTokens, outputTokens, costUsd, limit, null);
    }
  }

  /** Provider accounting. Input includes cache reads and writes; null means the agent didn't report the field. */
  record ModelUsage(String model, Long inputTokens, Long cachedInputTokens, Long cacheWriteTokens, Long outputTokens,
      Double costUsd) {}

  /** Something the person should see that isn't the agent's answer: a warning, an error, a mode change. */
  record Notice(String itemId, Level level, String text) implements RunItem {

    public enum Level { INFO, WARNING, ERROR }
  }
}
