package com.gaterook.core.development.internal.session;

import java.util.List;

/**
 * Where an {@link AgentSession} reports. The run implements it: it masks and stores the items, decides permission
 * requests through its broker (asking the person when the mode says so) and waits for the person's answers.
 */
public interface SessionSink {

  /** Something the agent said or did; an item with the same id updates the earlier one. */
  void item(RunItem item);

  /** One completed measurement. Re-delivering its ID preserves the first recorded values and price. */
  default void usage(String sampleId, RunItem.ModelUsage usage) {}

  /** A running counter. A resumed session's first observation is a baseline if no earlier reading was saved. */
  default void cumulativeUsage(String counterId, RunItem.ModelUsage usage, boolean resumed) {}

  /** The provider can take more user input during this turn. Schedules pending delivery and returns. */
  default void steerable() {}

  /** Whether the run already holds an item with this id: one the agent sent before, or the person's own message. */
  default boolean known(String itemId) {
    return false;
  }

  /** Recovers a terminal subagent report from history without replaying the rest of its turn. */
  default void restoreSubagentOutcome(RunItem.ToolCall outcome) {
    if (!known(outcome.itemId())) item(outcome);
  }

  /**
   * The agent asks before an action. Blocks until it is decided; never call it on the protocol's reader thread. The
   * decision names one of the ask's options (a session maps it back to its protocol's answer).
   */
  PermissionDecision permission(PermissionAsk ask);

  /** Exact host Git invocations available to a primary session. Secondary sessions have no such capability. */
  default List<WorktreeGit> worktreeGit() { return List.of(); }

  /** Obtain a one-time decision for an exact Git invocation in the current task. */
  default PermissionDecision gitPermission(WorktreeGit git, PermissionAsk ask) {
    return PermissionDecision.deny(null, "This session cannot change the task's Git metadata.");
  }

  /** A foreground native command in a host-initiated branch action always needs an individual decision. */
  default PermissionDecision reviewedCommand(PermissionAsk ask) {
    return PermissionDecision.deny(null, "This session has no reviewed branch action.");
  }

  /** The agent asks the person something. Blocks; returns the answer, or {@code null} when the run stopped first. */
  String question(Question question);

  /**
   * The agent began a turn by itself, with no message of the run, as Claude Code goes on when a command or a subagent it
   * left running in the background ends after its turn. Whether the run takes it as its turn in progress, which the
   * session then ends with {@link #turnEnded}: {@code false} when the run is already in a turn of its own or ending.
   */
  default boolean turnStarted() {
    return false;
  }

  /**
   * How many tasks the agent left running in the background still run: commands, subagents and monitors whose end
   * wakes it, so that it goes on by itself ({@link #turnStarted}) after a turn that ended while they ran. Called when
   * the number changes, and with zero once a new program of the session starts, since the last one's tasks ended with
   * it.
   */
  default void background(int tasks) {}

  /** A turn ended: the agent finished, was cancelled, hit a limit or failed. */
  void turnEnded(TurnEnd end);

  /**
   * The program ended. {@code exitCode} is {@code null} when it was killed; {@code lastLines} are the last lines it
   * wrote to its error output, unmasked (the sink masks them).
   */
  void exited(Integer exitCode, List<String> lastLines);

  /** One answer offered by the agent. The run only accepts one-time options. */
  record PermissionOption(String id, String label, Kind kind) {
    public enum Kind { ALLOW_ONCE, ALLOW_ALWAYS, REJECT_ONCE, REJECT_ALWAYS }
  }

  /**
   * A permission request.
   *
   * @param itemId  the tool call it belongs to (an item of the run), or a new id
   * @param kind    what the action does
   * @param title   the agent's own short description
   * @param command the shell command, when the action runs one
   * @param paths   the files or folders the action touches, as the agent named them (resolve before trusting)
   * @param options the answers the agent accepts, in its order
   * @param wholeWorktree the action names no path because it covers the worktree, the agent's working folder: only
   *                Claude's Grep, Glob and LS without a path say so; any other request without paths is asked
   * @param detail  what a file change would write, as the hunks of a unified diff ({@code @@} headers and
   *                {@code ' '}, {@code -}, {@code +} lines) numbered from the start of the change, not of the file;
   *                {@code null} when the agent doesn't say
   */
  record PermissionAsk(String itemId, RunItem.ToolKind kind, String title, String command, List<String> paths,
      List<PermissionOption> options, boolean wholeWorktree, String detail) {

    public PermissionAsk {
      paths = List.copyOf(paths);
      options = List.copyOf(options);
    }

    public PermissionAsk(String itemId, RunItem.ToolKind kind, String title, String command, List<String> paths,
        List<PermissionOption> options, boolean wholeWorktree) {
      this(itemId, kind, title, command, paths, options, wholeWorktree, null);
    }

    public PermissionAsk(String itemId, RunItem.ToolKind kind, String title, String command, List<String> paths,
        List<PermissionOption> options) {
      this(itemId, kind, title, command, paths, options, false);
    }
  }

  /** The chosen option; {@code message} goes back to the agent with a refusal. */
  record PermissionDecision(String optionId, boolean allowed, String message) {

    public static PermissionDecision allow(String optionId) {
      return new PermissionDecision(optionId, true, null);
    }

    public static PermissionDecision deny(String optionId, String message) {
      return new PermissionDecision(optionId, false, message);
    }
  }

  /**
   * A question of the agent, with the choices it offers (empty for a free answer).
   *
   * @param multiple     several choices may be picked: the person's answer names one per line
   * @param header       the agent's short label for the question, or {@code null}
   * @param descriptions what each choice means, in the order of {@code choices} ({@code ""} for none); empty when the
   *                     agent describes none
   * @param position     the question's place, from 1, among the {@code count} the agent asked at once
   */
  record Question(String itemId, String text, List<String> choices, boolean multiple, String header,
      List<String> descriptions, int position, int count, Boolean allowOther) {

    public Question {
      choices = List.copyOf(choices);
      descriptions = List.copyOf(descriptions);
      if (!descriptions.isEmpty() && descriptions.size() != choices.size()) {
        throw new IllegalArgumentException("A description for each choice, or none");
      }
    }

    public Question(String itemId, String text, List<String> choices, boolean multiple, String header,
        List<String> descriptions, int position, int count) {
      this(itemId, text, choices, multiple, header, descriptions, position, count, null);
    }

    public Question(String itemId, String text, List<String> choices, List<String> descriptions, boolean multiple) {
      this(itemId, text, choices, multiple, null, descriptions, 1, 1);
    }

    public Question(String itemId, String text, List<String> choices, boolean multiple) {
      this(itemId, text, choices, multiple, null, List.of(), 1, 1);
    }
  }

  /**
   * The end of a turn.
   *
   * @param stopReason {@code end_turn}, {@code cancelled}, {@code max_tokens}, {@code usage_limit}, {@code refusal}
   *                   or {@code error}
   * @param error      the provider's explanation of a failure, if any
   * @param usage      the turn's usage when the agent reports it, else {@code null}
   */
  record TurnEnd(String stopReason, String error, RunItem.Usage usage) {}
}
