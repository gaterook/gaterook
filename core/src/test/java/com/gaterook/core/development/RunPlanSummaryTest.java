package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.RunService.PlanSummary;
import org.junit.jupiter.api.Test;

/** A run's plan in short, as the run lists show it: steps done, all steps, and the step the agent is on. */
class RunPlanSummaryTest {

  @Test
  void countsTheStepsDoneAndNamesTheStepInProgress() {
    assertThat(RunService.planSummary("""
        {"steps":[{"text":"Find the bug","status":"completed"},{"text":"Fix it","status":"in_progress"},
        {"text":"Run the tests","status":"pending"}]}""")).isEqualTo(new PlanSummary(1, 3, "Fix it"));
  }

  @Test
  void withoutAStepInProgressTheFirstStepNotDoneIsNext() {
    assertThat(RunService.planSummary("""
        {"steps":[{"text":"Find the bug","status":"completed"},{"text":"Fix it","status":"pending"},
        {"text":"Run the tests"}]}""")).isEqualTo(new PlanSummary(1, 3, "Fix it"));
  }

  @Test
  void aPlanWithEveryStepDoneHasNoCurrentStep() {
    assertThat(RunService.planSummary("{\"steps\":[{\"text\":\"Fix it\",\"status\":\"completed\"}]}"))
        .isEqualTo(new PlanSummary(1, 1, null));
  }

  @Test
  void stepsWithoutTextDontCountAndAPlanWithoutStepsIsNone() {
    assertThat(RunService.planSummary("{\"steps\":[{\"text\":\" \",\"status\":\"completed\"},{\"status\":\"pending\"},"
        + "{\"text\":\"Fix it\",\"status\":\"pending\"}]}")).isEqualTo(new PlanSummary(0, 1, "Fix it"));
    assertThat(RunService.planSummary("{\"steps\":[]}")).isNull();
    assertThat(RunService.planSummary("{}")).isNull();
  }

  @Test
  void aPayloadThatIsntJsonIsNoPlan() {
    assertThat(RunService.planSummary("{not json")).isNull();
    assertThat(RunService.planSummary(null)).isNull();
  }

  @Test
  void aLongStepIsCutForTheLists() {
    PlanSummary plan = RunService.planSummary("{\"steps\":[{\"text\":\"" + "x".repeat(300)
        + "\",\"status\":\"in_progress\"}]}");
    assertThat(plan.current()).hasSize(200).endsWith("…");
  }

  @Test
  void everyRunIsAskedToPlanFirstAndKeepItsStepsCurrent() {
    assertThat(FirstMessage.PLAN_FIRST).contains("Before you change any file, make a short plan")
        .contains("mark each step in progress when you start it and completed when it is done")
        .contains("say in that last message what they should review and how to answer")
        .contains("Once they answer and the step is done, mark it completed.");
  }
}
