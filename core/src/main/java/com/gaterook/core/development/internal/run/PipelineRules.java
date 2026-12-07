package com.gaterook.core.development.internal.run;

import com.gaterook.core.platform.ProblemException;
import java.util.Collection;
import java.util.EnumSet;
import java.util.List;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * The rules of a run's stages that hold whatever the agent does. Every stage is on unless the person turns it off; the
 * work itself (Implementation) and the person's decision on it (Hand off) can't be; Plan review goes off with Plan and
 * Findings with Checks, since they work on them; a stage that has started or ended stays as it is. The test plan is
 * written next to the work, so the main line a run moves along leaves it out. A reviewed plan waits for the person
 * unless its risk is known to be low, a revised brief can't lower the risk, and after {@link #ROUNDS} rounds of checks
 * with findings the run stops for them.
 */
public final class PipelineRules {

  /** Rounds of checks before a run with findings stops for the person. */
  public static final int ROUNDS = 3;

  /** The risk classes of a brief, from the lowest. */
  private static final List<String> RISKS = List.of("low", "medium", "high");

  private PipelineRules() {}

  /** The stages the person chose to turn off, with those that work on them. */
  public static Set<Stage> off(Collection<Stage> chosen) {
    Set<Stage> off = EnumSet.noneOf(Stage.class);
    off.addAll(chosen);
    if (off.contains(Stage.IMPLEMENTATION)) {
      throw ProblemException.unprocessable("Stages of this run", "Implementation is the work itself, so it can't be "
          + "turned off.", "/stagesOff");
    }
    if (off.contains(Stage.HAND_OFF)) {
      throw ProblemException.unprocessable("Stages of this run", "Hand off is where you decide what happens to the "
          + "work, so it can't be turned off.", "/stagesOff");
    }
    if (off.contains(Stage.PLAN)) {
      off.add(Stage.PLAN_REVIEW);
    }
    if (off.contains(Stage.CHECKS)) {
      off.add(Stage.FINDINGS);
    }
    return off;
  }

  /** Where a new run starts: the first stage of the main line that is on. */
  public static Stage first(Set<Stage> off) {
    return after(null, off);
  }

  /**
   * The stage of the main line that comes after {@code stage} ({@code null}: the first), skipping those turned off,
   * or {@code null} when none is left. Implementation and Hand off can't be off, so a run always reaches them.
   */
  public static Stage after(Stage stage, Set<Stage> off) {
    for (Stage next : Stage.values()) {
      if ((stage == null || next.ordinal() > stage.ordinal()) && next != Stage.TEST_PLAN && !off.contains(next)) {
        return next;
      }
    }
    return null;
  }

  /**
   * Whether a run on {@code stage} is still planning: until the plan is through, the agent works in Plan only, so
   * nothing changes in a file before then.
   */
  public static boolean planning(Stage stage) {
    return stage.ordinal() < Stage.TEST_PLAN.ordinal();
  }

  /**
   * Whether the person can still turn {@code stage} on or off while the run is on {@code current} ({@code null}
   * before it starts). The work and the hand-off are always on; the test plan starts with the work, so it is fixed
   * from Implementation on.
   */
  public static boolean changeable(Stage stage, Stage current) {
    return stage != Stage.IMPLEMENTATION && stage != Stage.HAND_OFF
        && (current == null || stage.ordinal() > current.ordinal());
  }

  /** The stages off after the person's change; 409 when it would change a stage that has started or ended. */
  public static Set<Stage> change(Set<Stage> before, Collection<Stage> chosen, Stage current) {
    Set<Stage> next = off(chosen);
    for (Stage stage : Stage.values()) {
      if (!changeable(stage, current) && before.contains(stage) != next.contains(stage)) {
        throw ProblemException.conflict("Stage has started", stage.label() + " has started, so it stays as it is. "
            + "Change only the stages the run hasn't reached.");
      }
    }
    return next;
  }

  /**
   * Whether a reviewed plan of this risk class waits for the person's approval: all but a known low risk, so a plan
   * whose brief is off, of a risk nobody judged, waits as a medium one does.
   */
  public static boolean needsApproval(String risk) {
    return !"low".equals(risk);
  }

  /**
   * Whether a revised brief's risk class {@code next} is lower than the {@code before} one the run has, which would let
   * the plan go on without the person it waited for.
   */
  public static boolean lowers(String before, String next) {
    return before != null && RISKS.indexOf(next) < RISKS.indexOf(before);
  }

  /** Stages named by their ids in a request; 422 for an id that isn't a stage. */
  public static Set<Stage> stages(List<String> ids, String pointer) {
    Set<Stage> stages = EnumSet.noneOf(Stage.class);
    if (ids != null) {
      for (String id : ids) {
        stages.add(Stage.of(id).orElseThrow(() -> ProblemException.unprocessable("Stages of this run",
            "Name stages by their ids: brief, plan, plan-review, test-plan, checks, findings, hand-off or close.",
            pointer)));
      }
    }
    return stages;
  }

  /** The stages off as stored: their ids in order, comma-separated. */
  public static String encode(Set<Stage> off) {
    return off.stream().sorted().map(Stage::id).collect(Collectors.joining(","));
  }

  /** Stored stages off; a value that isn't one is refused, since a signed row holds only what the core wrote. */
  public static Set<Stage> decode(String stored) {
    Set<Stage> off = EnumSet.noneOf(Stage.class);
    if (stored == null || stored.isEmpty()) {
      return off;
    }
    for (String id : stored.split(",", -1)) {
      off.add(Stage.of(id).orElseThrow(() -> new IllegalArgumentException("Not a stage")));
    }
    return off;
  }
}
