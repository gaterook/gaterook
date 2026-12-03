package com.gaterook.core.development.internal.session;

import java.util.List;

/**
 * Where an {@link AgentSession} reports. The run implements it: it masks and stores the items, decides permission
 * requests through its broker (asking the person when the mode says so) and waits for the person's answers.
 */
public interface SessionSink {

  /** Something the agent said or did; an item with the same id updates the earlier one. */
  void item(RunItem item);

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

  /** The agent asks the person something. Blocks; returns the answer, or {@code null} when the run stopped first. */
  String question(Question question);

  /** A turn ended: the agent finished, was cancelled, hit a limit or failed. */
  void turnEnded(TurnEnd end);

  /**
   * The program ended. {@code exitCode} is {@code null} when it was killed; {@code lastLines} are the last lines it
   * wrote to its error output, unmasked (the sink masks them).
   */
  void exited(Integer exitCode, List<String> lastLines);

  /** One answer the agent offers. GateRook never picks an "always" option on its own: those can change its rules. */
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
   */
  record PermissionAsk(String itemId, RunItem.ToolKind kind, String title, String command, List<String> paths,
      List<PermissionOption> options, boolean wholeWorktree) {

    public PermissionAsk {
      paths = List.copyOf(paths);
      options = List.copyOf(options);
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
   * @param descriptions what each choice means, in the choices' order and {@code ""} where the agent said nothing;
   *                     empty when the agent describes no choice
   */
  record Question(String itemId, String text, List<String> choices, List<String> descriptions, boolean multiple) {

    public Question {
      choices = List.copyOf(choices);
      descriptions = List.copyOf(descriptions);
      if (!descriptions.isEmpty() && descriptions.size() != choices.size()) {
        throw new IllegalArgumentException("A question describes each of its choices or none");
      }
    }

    /** A question whose choices come without descriptions. */
    public Question(String itemId, String text, List<String> choices, boolean multiple) {
      this(itemId, text, choices, List.of(), multiple);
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
