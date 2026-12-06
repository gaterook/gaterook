package com.gaterook.core.development.internal.broker;

import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.development.internal.session.SessionSink.PermissionAsk;
import com.gaterook.core.development.internal.session.SessionSink.PermissionDecision;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption;
import com.gaterook.core.platform.ProblemException;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;

/**
 * Decides a run's permission requests: what the mode answers alone ({@link ModeProfile} over the run's
 * {@link PathPolicy}), and the requests that wait for the person. The broker never picks an "always" option on its
 * own: those change the agent's own rules. The person may answer a waiting request once, with one of the options it
 * offered; a request already decided or ended (the turn was cancelled, the run stopped) is a conflict.
 */
public final class PermissionBroker {

  /**
   * How a request that waited ended: the decision for the agent, whether the person made it, and the note they gave
   * the agent with a refusal, if any.
   */
  public record Answer(PermissionDecision decision, boolean byPerson, String optionLabel, String note) {}

  private record Pending(PermissionAsk ask, CompletableFuture<Answer> answer) {}

  /** What an agent hears when it leaves Plan only on its own while its run's plan goes through GateRook. */
  public static final String STAGED_PLAN = "In this run GateRook takes your plan through the report_plan tool of the "
      + "gaterook_tickets MCP server: call it with the plan, then end your turn. GateRook tells you when to start the "
      + "work.";

  private final PathPolicy paths;
  private volatile Mode mode;
  private volatile boolean stagedPlanning;
  private final AtomicLong waitGeneration = new AtomicLong();
  private final Map<String, Pending> pending = new ConcurrentHashMap<>();
  private final Set<String> ended = ConcurrentHashMap.newKeySet();

  public PermissionBroker(Mode mode, PathPolicy paths) {
    this.mode = mode;
    this.paths = paths;
  }

  public Mode mode() {
    return mode;
  }

  /** The person changed the run's mode: requests from now on are decided by it. */
  public void mode(Mode mode) {
    this.mode = mode;
  }

  /**
   * Whether the run plans through its stages: its plan goes to GateRook, which starts the work once the plan is
   * through, so the agent's own way out of Plan only is refused.
   */
  public void stagedPlanning(boolean planning) {
    this.stagedPlanning = planning;
  }

  /**
   * What the mode answers without the person: an allowed or refused decision, or empty when the person must answer
   * (also when the agent offers no one-time option to pick).
   */
  public Optional<PermissionDecision> auto(PermissionAsk ask) {
    if (stagedPlanning && ask.kind() == RunItem.ToolKind.SWITCH_MODE) {
      return option(ask, PermissionOption.Kind.REJECT_ONCE).map(o -> PermissionDecision.deny(o.id(), STAGED_PLAN));
    }
    ModeProfile.Decision d = new ModeProfile(mode).decide(ask, paths);
    return switch (d.verdict()) {
      case ALLOW -> option(ask, PermissionOption.Kind.ALLOW_ONCE).map(o -> PermissionDecision.allow(o.id()));
      case DENY -> option(ask, PermissionOption.Kind.REJECT_ONCE).map(o -> PermissionDecision.deny(o.id(),
          d.reason()));
      case ASK -> Optional.empty();
    };
  }

  /** Why the mode leaves {@code ask} to the person, when it says why (a protected place), else {@code null}. */
  public String reason(PermissionAsk ask) {
    ModeProfile.Decision d = new ModeProfile(mode).decide(ask, paths);
    return d.verdict() == ModeProfile.Verdict.ASK ? d.reason() : null;
  }

  /** Where the run's paths are; folders the person attaches are added to it. */
  public PathPolicy paths() {
    return paths;
  }

  /**
   * Waits for the person's answer to {@code ask}, registered as {@code id}. An interrupted wait (the agent withdrew
   * the request) or {@link #endAll} ends it refused.
   */
  public Answer await(String id, PermissionAsk ask) {
    return await(id, ask, waitGeneration(), () -> {});
  }

  public long waitGeneration() {
    return waitGeneration.get();
  }

  /** Registers before announcing the prompt, and refuses a request whose turn ended during registration. */
  public Answer await(String id, PermissionAsk ask, long generation, Runnable registered) {
    Pending p = new Pending(ask, new CompletableFuture<>());
    if (ended.contains(id) || pending.putIfAbsent(id, p) != null) {
      throw new IllegalStateException("A request " + id + " exists already");
    }
    try {
      if (waitGeneration() != generation) {
        end(id, "The turn ended before this request was ready.");
      } else {
        registered.run();
      }
      return p.answer().get();
    } catch (InterruptedException e) {
      end(id, "The request was withdrawn.");
      Thread.currentThread().interrupt();
      return p.answer().getNow(refused(ask, "The request was withdrawn."));
    } catch (ExecutionException e) {
      end(id, "The request failed.");
      return refused(ask, "The request failed.");
    } finally {
      pending.remove(id, p);
    }
  }

  /** Whether {@code id} waits for the person. */
  public boolean waiting(String id) {
    return pending.containsKey(id);
  }

  /** Any request waits for the person. */
  public boolean anyWaiting() {
    return !pending.isEmpty();
  }

  /**
   * The person's answer.
   *
   * @throws ProblemException 404 for a request this run never had, 409 for one already decided or ended, 422 for an
   *                          option the request did not offer
   */
  public Answer answer(String id, String optionId) {
    return answer(id, optionId, null, chosen -> {});
  }

  /**
   * The person's answer, with {@code note} for the agent when they refuse (Claude Desktop's "tell Claude what to do
   * instead"); 422 for a note with an answer that allows. {@code chosen} runs with the option of the answer that ends
   * the request, before the agent hears it (an approved plan switches the run's mode); when it fails, the agent is
   * refused and the failure is thrown.
   */
  public Answer answer(String id, String optionId, String note, Consumer<PermissionOption> chosen) {
    Pending p = pending.get(id);
    if (p == null) {
      if (ended.contains(id)) {
        throw ProblemException.conflict("Already decided", "This request was already decided or is no longer "
            + "waiting.");
      }
      throw ProblemException.notFound("No such request", "This run has no permission request " + id + ".");
    }
    PermissionOption option = p.ask().options().stream().filter(o -> o.id().equals(optionId)).findFirst()
        .orElseThrow(() -> ProblemException.unprocessable("Not an answer", "Choose one of the answers the agent "
            + "offered.", "/optionId"));
    boolean allow = option.kind() == PermissionOption.Kind.ALLOW_ONCE
        || option.kind() == PermissionOption.Kind.ALLOW_ALWAYS;
    if (allow && note != null) {
      throw ProblemException.unprocessable("Note", "A note goes to the agent only with a refusal.", "/message");
    }
    Answer answer = new Answer(allow ? PermissionDecision.allow(option.id())
        : PermissionDecision.deny(option.id(), note == null ? "The person refused this."
            : "The person refused this and wrote: " + note), true, option.label(), note);
    if (!pending.remove(id, p)) {
      throw ProblemException.conflict("Already decided", "This request was already decided or is no longer waiting.");
    }
    ended.add(id);
    try {
      chosen.accept(option);
    } catch (RuntimeException e) {
      p.answer().complete(refused(p.ask(), "GateRook could not carry out the person's answer."));
      throw e;
    }
    p.answer().complete(answer);
    return answer;
  }

  /** Ends every waiting request refused: the turn was cancelled or the run stopped. */
  public void endAll(String reason) {
    waitGeneration.incrementAndGet();
    for (String id : Set.copyOf(pending.keySet())) {
      end(id, reason);
    }
  }

  private void end(String id, String reason) {
    Pending p = pending.remove(id);
    ended.add(id);
    if (p != null) {
      p.answer().complete(refused(p.ask(), reason));
    }
  }

  /** A refusal not made by the person: the one-time refusal when offered. */
  private static Answer refused(PermissionAsk ask, String reason) {
    String option = option(ask, PermissionOption.Kind.REJECT_ONCE).map(PermissionOption::id).orElse(null);
    return new Answer(PermissionDecision.deny(option, reason), false, null, null);
  }

  private static Optional<PermissionOption> option(PermissionAsk ask, PermissionOption.Kind kind) {
    return ask.options().stream().filter(o -> o.kind() == kind).findFirst();
  }
}
