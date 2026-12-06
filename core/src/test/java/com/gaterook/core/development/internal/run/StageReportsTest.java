package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.SchemaValidator;
import java.util.function.UnaryOperator;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class StageReportsTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final UnaryOperator<String> MASK = s -> s.replace("hunter2", "‹masked›");
  private final SchemaValidator validator = new SchemaValidator();

  private static JsonNode json(String text) {
    return JSON.readTree(text);
  }

  private boolean valid(String tool, String args) {
    return validator.validateBounded(StageReports.schema(tool), json(args), SchemaValidator.BUDGET).isEmpty();
  }

  @Test
  void eachReportToolNamesTheStageItReports() {
    assertThat(StageReports.stage("report_brief")).isEqualTo(Stage.BRIEF);
    assertThat(StageReports.stage("report_plan")).isEqualTo(Stage.PLAN);
    assertThat(StageReports.stage("report_plan_review")).isEqualTo(Stage.PLAN_REVIEW);
    assertThatThrownBy(() -> StageReports.stage("merge_branch")).isInstanceOf(IllegalArgumentException.class);
    assertThat(StageReports.MAIN_TOOLS).doesNotContain(StageReports.PLAN_REVIEW);
    assertThat(StageReports.REVIEW_TOOLS).containsExactly(StageReports.PLAN_REVIEW);
  }

  @Test
  void theSchemasTakeTheFieldsTheTaskFileShowsAndNothingElse() {
    assertThat(valid("report_brief", """
        {"goal":"Retry refund webhooks","criteria":["Retried with backoff"],"risk":"medium",
         "riskReason":"Money events reach customers","outOfScope":["Other webhooks"],"questions":["How many tries?"]}
        """)).isTrue();
    assertThat(valid("report_brief", """
        {"goal":"g","criteria":[],"risk":"medium","riskReason":"r"}""")).as("no criterion").isFalse();
    assertThat(valid("report_brief", """
        {"goal":"g","criteria":["c"],"risk":"tiny","riskReason":"r"}""")).as("unknown risk").isFalse();
    assertThat(valid("report_brief", """
        {"goal":"g","criteria":["c"],"risk":"low","riskReason":"r","approved":true}""")).as("extra field").isFalse();
    assertThat(valid("report_plan", """
        {"steps":["Add a failing test"],"now":"Posts once","threats":"A double send","rollback":"Revert"}"""))
        .isTrue();
    assertThat(valid("report_plan", """
        {"steps":["s"],"now":"n","threats":"t"}""")).as("no rollback").isFalse();
    assertThat(valid("report_plan_review", """
        {"verdict":"no-blockers","notes":["Cap the total wait"]}""")).isTrue();
    assertThat(valid("report_plan_review", """
        {"verdict":"maybe"}""")).isFalse();
  }

  @Test
  void aReportKeepsItsFieldsStrippedAndMasked() {
    ObjectNode brief = StageReports.clean("report_brief", json("""
        {"goal":"  Retry with the key hunter2 \\n twice ","criteria":["One"," ","Two"],"risk":"high",
         "riskReason":"Money","questions":[]}"""), MASK);
    assertThat(brief.path("goal").asString()).isEqualTo("Retry with the key ‹masked› \n twice");
    assertThat(brief.path("criteria").toString()).isEqualTo("[\"One\",\"Two\"]");
    assertThat(brief.path("risk").asString()).isEqualTo("high");
    assertThat(brief.has("outOfScope")).isFalse();
    assertThat(brief.path("questions").isEmpty()).isTrue();
  }

  @Test
  void whatASchemaCantSayIsRefusedWithAMessageForTheAgent() {
    assertThatThrownBy(() -> StageReports.clean("report_brief", json("""
        {"goal":"  ","criteria":["c"],"risk":"low","riskReason":"r"}"""), MASK))
        .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("goal");
    assertThatThrownBy(() -> StageReports.clean("report_plan", json("""
        {"steps":[" ","\\t"],"now":"n","threats":"t","rollback":"r"}"""), MASK))
        .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("steps");
    assertThatThrownBy(() -> StageReports.clean("report_plan", json("""
        {"steps":["a\\u0007b"],"now":"n","threats":"t","rollback":"r"}"""), MASK))
        .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("control characters");
    assertThatThrownBy(() -> StageReports.clean("report_plan_review", json("""
        {"verdict":"blockers","notes":["n"]}"""), MASK))
        .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("Name each blocker");
    assertThatThrownBy(() -> StageReports.clean("report_plan_review", json("""
        {"verdict":"no-blockers","blockers":["b"]}"""), MASK))
        .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("verdict blockers");
  }

  @Test
  void eachStageSaysInOneLineWhatItLeft() {
    assertThat(StageReports.summary(Stage.BRIEF, json("""
        {"criteria":["a","b","c","d"],"risk":"medium","questions":["q"]}""")))
        .isEqualTo("4 criteria · medium risk · 1 question that can wait");
    assertThat(StageReports.summary(Stage.BRIEF, json("""
        {"criteria":["a"],"risk":"low"}"""))).isEqualTo("1 criterion · low risk");
    assertThat(StageReports.summary(Stage.PLAN, json("""
        {"steps":["a","b","c","d"]}"""))).isEqualTo("4 steps");
    assertThat(StageReports.summary(Stage.PLAN_REVIEW, json("""
        {"verdict":"no-blockers","notes":["n"]}"""))).isEqualTo("No blockers, 1 note");
    assertThat(StageReports.summary(Stage.PLAN_REVIEW, json("""
        {"verdict":"blockers","blockers":["a","b"]}"""))).isEqualTo("2 blockers");
    assertThat(StageReports.summary(Stage.PLAN, null)).isNull();
    assertThat(StageReports.blocked(json("""
        {"verdict":"blockers","blockers":["a"]}"""))).isTrue();
    assertThat(StageReports.blocked(null)).isFalse();
  }
}
