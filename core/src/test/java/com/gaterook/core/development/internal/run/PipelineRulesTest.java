package com.gaterook.core.development.internal.run;

import static com.gaterook.core.development.internal.run.Stage.BRIEF;
import static com.gaterook.core.development.internal.run.Stage.CHECKS;
import static com.gaterook.core.development.internal.run.Stage.CLOSE;
import static com.gaterook.core.development.internal.run.Stage.FINDINGS;
import static com.gaterook.core.development.internal.run.Stage.HAND_OFF;
import static com.gaterook.core.development.internal.run.Stage.IMPLEMENTATION;
import static com.gaterook.core.development.internal.run.Stage.PLAN;
import static com.gaterook.core.development.internal.run.Stage.PLAN_REVIEW;
import static com.gaterook.core.development.internal.run.Stage.TEST_PLAN;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.ProblemException.Kind;
import java.util.EnumSet;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;

class PipelineRulesTest {

  @Test
  void aRunGoesThroughNineStagesInOneOrderNamedAsThePagesNameThem() {
    assertThat(List.of(Stage.values())).extracting(Stage::id).containsExactly("brief", "plan", "plan-review",
        "test-plan", "implementation", "checks", "findings", "hand-off", "close");
    assertThat(Stage.of("plan-review")).contains(PLAN_REVIEW);
    assertThat(Stage.of("PLAN_REVIEW")).isEmpty();
    assertThat(Stage.of(null)).isEmpty();
    assertThat(PLAN_REVIEW.label()).isEqualTo("Plan review");
    assertThat(HAND_OFF.label()).isEqualTo("Hand off");
  }

  @Test
  void aStageThatWorksOnAnotherGoesOffWithIt() {
    assertThat(PipelineRules.off(Set.of(PLAN))).containsExactlyInAnyOrder(PLAN, PLAN_REVIEW);
    assertThat(PipelineRules.off(Set.of(CHECKS))).containsExactlyInAnyOrder(CHECKS, FINDINGS);
    assertThat(PipelineRules.off(Set.of(PLAN_REVIEW, TEST_PLAN))).containsExactlyInAnyOrder(PLAN_REVIEW, TEST_PLAN);
    assertThat(PipelineRules.off(Set.of())).isEmpty();
  }

  @Test
  void theWorkItselfAndTheDecisionOnItCantBeTurnedOff() {
    assertThatThrownBy(() -> PipelineRules.off(Set.of(IMPLEMENTATION)))
        .isInstanceOfSatisfying(ProblemException.class, e -> assertThat(e.getMessage()).contains("Implementation"));
    // Without Hand off a run would end on work nobody decided on.
    assertThatThrownBy(() -> PipelineRules.off(Set.of(CLOSE, HAND_OFF)))
        .isInstanceOfSatisfying(ProblemException.class, e -> {
          assertThat(e.kind()).isEqualTo(Kind.UNPROCESSABLE);
          assertThat(e.getMessage()).contains("Hand off");
        });
  }

  @Test
  void aRunStartsOnTheFirstStageOfItsMainLineThatIsOn() {
    assertThat(PipelineRules.first(Set.of())).isEqualTo(BRIEF);
    assertThat(PipelineRules.first(Set.of(BRIEF))).isEqualTo(PLAN);
    // The test plan is written next to the work, never instead of it.
    assertThat(PipelineRules.first(PipelineRules.off(Set.of(BRIEF, PLAN)))).isEqualTo(IMPLEMENTATION);
  }

  @Test
  void aRunMovesToTheNextStageOfItsMainLineThatIsOn() {
    assertThat(PipelineRules.after(BRIEF, Set.of())).isEqualTo(PLAN);
    assertThat(PipelineRules.after(PLAN, Set.of())).isEqualTo(PLAN_REVIEW);
    // The test plan starts with the work, so the main line goes from the plan's review to Implementation.
    assertThat(PipelineRules.after(PLAN_REVIEW, Set.of())).isEqualTo(IMPLEMENTATION);
    assertThat(PipelineRules.after(BRIEF, PipelineRules.off(Set.of(PLAN)))).isEqualTo(IMPLEMENTATION);
    assertThat(PipelineRules.after(PLAN, Set.of(PLAN_REVIEW))).isEqualTo(IMPLEMENTATION);
    assertThat(PipelineRules.after(IMPLEMENTATION, PipelineRules.off(Set.of(CHECKS)))).isEqualTo(HAND_OFF);
    assertThat(PipelineRules.after(HAND_OFF, Set.of())).isEqualTo(CLOSE);
    assertThat(PipelineRules.after(HAND_OFF, Set.of(CLOSE))).isNull();
    assertThat(PipelineRules.after(CLOSE, Set.of())).isNull();
  }

  @Test
  void aRunPlansUntilItReachesTheWork() {
    assertThat(EnumSet.allOf(Stage.class)).filteredOn(PipelineRules::planning)
        .containsExactly(BRIEF, PLAN, PLAN_REVIEW);
  }

  @Test
  void beforeTheRunEveryStageButTheWorkAndTheHandOffCanChange() {
    for (Stage stage : Stage.values()) {
      assertThat(PipelineRules.changeable(stage, null)).as(stage.id())
          .isEqualTo(stage != IMPLEMENTATION && stage != HAND_OFF);
    }
  }

  @Test
  void aStageThatHasStartedOrEndedStaysAsItIs() {
    assertThat(PipelineRules.changeable(BRIEF, BRIEF)).isFalse();
    assertThat(PipelineRules.changeable(PLAN, BRIEF)).isTrue();
    // The test plan starts with the work.
    assertThat(PipelineRules.changeable(TEST_PLAN, PLAN_REVIEW)).isTrue();
    assertThat(PipelineRules.changeable(TEST_PLAN, IMPLEMENTATION)).isFalse();
    assertThat(PipelineRules.changeable(CHECKS, IMPLEMENTATION)).isTrue();
    assertThat(PipelineRules.changeable(HAND_OFF, IMPLEMENTATION)).isFalse();
    assertThat(PipelineRules.changeable(CLOSE, HAND_OFF)).isTrue();
    assertThat(PipelineRules.changeable(CLOSE, CLOSE)).isFalse();
  }

  @Test
  void aChangeTurnsLaterStagesOffAndOn() {
    Set<Stage> before = EnumSet.of(PLAN_REVIEW);
    assertThat(PipelineRules.change(before, Set.of(PLAN_REVIEW, CHECKS), PLAN))
        .containsExactlyInAnyOrder(PLAN_REVIEW, CHECKS, FINDINGS);
    assertThat(PipelineRules.change(EnumSet.of(CHECKS, FINDINGS), Set.of(), IMPLEMENTATION)).isEmpty();
  }

  @Test
  void aChangeCantTouchAStageThatHasStarted() {
    // Plan is under way: turning it off now would leave its review without a plan.
    assertThatThrownBy(() -> PipelineRules.change(Set.of(), Set.of(PLAN), PLAN))
        .isInstanceOfSatisfying(ProblemException.class, e -> {
          assertThat(e.kind()).isEqualTo(Kind.CONFLICT);
          assertThat(e.getMessage()).contains("Plan");
        });
    // A skipped stage behind the run can't come back either.
    assertThatThrownBy(() -> PipelineRules.change(EnumSet.of(BRIEF), Set.of(), PLAN))
        .isInstanceOfSatisfying(ProblemException.class, e -> assertThat(e.kind()).isEqualTo(Kind.CONFLICT));
    // What has started may be named again as it is.
    assertThat(PipelineRules.change(EnumSet.of(BRIEF), Set.of(BRIEF, CHECKS), PLAN))
        .containsExactlyInAnyOrder(BRIEF, CHECKS, FINDINGS);
  }

  @Test
  void aPlanWaitsForThePersonUnlessItsRiskIsKnownToBeLow() {
    assertThat(PipelineRules.needsApproval("low")).isFalse();
    assertThat(PipelineRules.needsApproval("medium")).isTrue();
    assertThat(PipelineRules.needsApproval("high")).isTrue();
    // With the brief off nobody judged the risk.
    assertThat(PipelineRules.needsApproval(null)).isTrue();
    assertThat(PipelineRules.ROUNDS).isEqualTo(3);
  }

  @Test
  void aRevisedBriefCanRaiseTheRiskButNeverLowerIt() {
    assertThat(PipelineRules.lowers("high", "medium")).isTrue();
    assertThat(PipelineRules.lowers("high", "low")).isTrue();
    assertThat(PipelineRules.lowers("medium", "low")).isTrue();
    assertThat(PipelineRules.lowers("medium", "medium")).isFalse();
    assertThat(PipelineRules.lowers("low", "high")).isFalse();
    // The first brief sets it.
    assertThat(PipelineRules.lowers(null, "low")).isFalse();
  }

  @Test
  void stagesAreReadFromTheirIdsAndUnknownOnesAreRefused() {
    assertThat(PipelineRules.stages(List.of("plan-review", "checks"), "/stagesOff"))
        .containsExactlyInAnyOrder(PLAN_REVIEW, CHECKS);
    assertThat(PipelineRules.stages(null, "/stagesOff")).isEmpty();
    assertThatThrownBy(() -> PipelineRules.stages(List.of("review"), "/stagesOff"))
        .isInstanceOfSatisfying(ProblemException.class, e -> assertThat(e.kind()).isEqualTo(Kind.UNPROCESSABLE));
  }

  @Test
  void stagesOffAreStoredInOrderAndReadBack() {
    assertThat(PipelineRules.encode(EnumSet.of(FINDINGS, PLAN_REVIEW, CHECKS))).isEqualTo("plan-review,checks,findings");
    assertThat(PipelineRules.decode("plan-review,checks,findings")).containsExactly(PLAN_REVIEW, CHECKS, FINDINGS);
    assertThat(PipelineRules.decode("")).isEmpty();
    assertThatThrownBy(() -> PipelineRules.decode("plan,unknown")).isInstanceOf(IllegalArgumentException.class);
  }
}
