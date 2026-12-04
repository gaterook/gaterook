package com.gaterook.core.development.internal.broker;

import com.gaterook.core.development.internal.broker.PathPolicy.Place;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.RunItem.ToolKind;
import com.gaterook.core.development.internal.session.SessionSink.PermissionAsk;
import java.util.List;

/**
 * What a run's mode answers to a permission request on its own, and what it leaves to the person.
 *
 * <ul>
 *   <li>Plan only: reads in the worktree and the attached folders go ahead; changes and commands are refused; the
 *       rest is asked. A read or search that names no path is asked, except Claude's search of its working folder
 *       ({@link PermissionAsk#wholeWorktree()}).</li>
 *   <li>Ask me: everything is asked.</li>
 *   <li>Edit in its worktree: reads in the worktree and attached folders and changes inside the worktree go ahead; a
 *       change to an attached folder is refused; a change to a protected place of the worktree (what configures git
 *       and the agents) and anything else is asked. Commands run free only inside the agent's own sandbox, which the
 *       session turns on where this computer has it: a sandboxed command never reaches the broker, so a command that
 *       does is one the sandbox did not take, and it is asked.</li>
 *   <li>Bypass permissions (chosen explicitly): everything goes ahead.</li>
 * </ul>
 * A request left to the person because it changes a protected place says so ({@link Decision#reason()}).
 */
public record ModeProfile(Mode mode) {

  /** What the mode says. */
  public enum Verdict { ALLOW, DENY, ASK }

  /** A verdict and, for a refusal, the reason the agent is told. */
  public record Decision(Verdict verdict, String reason) {

    static Decision allow() {
      return new Decision(Verdict.ALLOW, null);
    }

    static Decision ask() {
      return new Decision(Verdict.ASK, null);
    }

    static Decision ask(String reason) {
      return new Decision(Verdict.ASK, reason);
    }

    static Decision deny(String reason) {
      return new Decision(Verdict.DENY, reason);
    }
  }

  public Decision decide(PermissionAsk ask, PathPolicy paths) {
    ToolKind kind = ask.kind() == null ? ToolKind.OTHER : ask.kind();
    boolean reading = kind == ToolKind.READ || kind == ToolKind.SEARCH;
    boolean changing = kind == ToolKind.EDIT || kind == ToolKind.DELETE || kind == ToolKind.MOVE;
    // Only Claude's search without a path says it covers the worktree; any other request without paths is asked.
    boolean readsHere = reading && (ask.wholeWorktree() && ask.paths().isEmpty() || paths.allIn(ask.paths(),
        Place.WORKTREE, Place.PROTECTED, Place.READ_ONLY));
    List<String> touched = changing ? ask.paths().stream().filter(p -> paths.place(p) == Place.PROTECTED).toList()
        : List.of();
    String guarded = touched.isEmpty() ? null : "It changes " + String.join(", ", touched) + ", which can run code "
        + "or change how git, an editor or a coding agent works in this worktree. GateRook never allows that on its "
        + "own.";
    return switch (mode) {
      case BYPASS -> Decision.allow();
      case ASK -> Decision.ask(guarded);
      case PLAN -> {
        if (readsHere) {
          yield Decision.allow();
        }
        if (changing || kind == ToolKind.EXECUTE) {
          yield Decision.deny("This run is in Plan only mode: it changes nothing and runs no commands. Describe the "
              + "change in your plan instead.");
        }
        yield Decision.ask();
      }
      case EDIT -> {
        if (readsHere) {
          yield Decision.allow();
        }
        if (changing && paths.anyIn(ask.paths(), Place.READ_ONLY)) {
          yield Decision.deny("The folders the person attached are read only. Change files in your worktree only.");
        }
        if (guarded != null) {
          yield Decision.ask(guarded);
        }
        if (changing && paths.allIn(ask.paths(), Place.WORKTREE)) {
          yield Decision.allow();
        }
        yield Decision.ask();
      }
    };
  }
}
