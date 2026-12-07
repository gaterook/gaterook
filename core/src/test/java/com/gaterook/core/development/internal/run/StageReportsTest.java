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
    // Invisible characters would make a text, or a rule added from it, read otherwise than it is.
    for (String invisible : new String[] {"\\u202e", "\\u2066", "\\u200b", "\\u200f", "\\ufeff", "\\udb40\\udc41",
        "\\u200d", "\\u200c"}) {
      assertThatThrownBy(() -> StageReports.clean("report_retro", json("""
          {"rule":"Run the tests%s before a hand-off","why":"w"}""".formatted(invisible)), MASK))
          .as(invisible).isInstanceOf(IllegalArgumentException.class).hasMessageContaining("invisible");
    }
    // The joiners a script or an emoji needs are text: a Persian word and a woman technologist stay as they are.
    ObjectNode joined = StageReports.clean("report_retro", json("""
        {"rule":"Mark \\u0645\\u06cc\\u200c\\u062e\\u0648\\u0627\\u0647\\u0645 \
        with \\ud83d\\udc69\\u200d\\ud83d\\udcbb","why":"w"}"""), MASK);
    assertThat(joined.get("rule").asString()).contains("\u06cc\u200c\u062e", "\ud83d\udc69\u200d\ud83d\udcbb");
    assertThatThrownBy(() -> StageReports.clean("report_plan_review", json("""
        {"verdict":"blockers","notes":["n"]}"""), MASK))
        .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("Name each blocker");
    assertThatThrownBy(() -> StageReports.clean("report_plan_review", json("""
        {"verdict":"no-blockers","blockers":["b"]}"""), MASK))
        .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("verdict blockers");
  }

  @Test
  void theWorkAndTheChecksReportByTheirOwnTools() {
    assertThat(StageReports.stage("report_work")).isEqualTo(Stage.IMPLEMENTATION);
    assertThat(StageReports.stage("report_check")).isEqualTo(Stage.CHECKS);
    assertThat(StageReports.MAIN_TOOLS).containsExactly("report_brief", "report_plan", "report_work",
        "report_environment", "report_retro");
    assertThat(StageReports.CHECK_TOOLS).containsExactly("report_check");
    assertThat(valid("report_work", """
        {"summary":"Refunds round half up","deviations":["Kept the old helper"],"checks":[{"command":"mvn test",
         "result":"passed","detail":"12 tests"}],"rollback":"Revert","documents":["README"],"open":["Old refunds"]}
        """)).isTrue();
    assertThat(valid("report_work", """
        {"summary":"s","checks":[{"command":"mvn test","result":"green"}]}""")).as("unknown result").isFalse();
    assertThat(valid("report_work", """
        {"deviations":[]}""")).as("no summary").isFalse();
    assertThat(valid("report_check", """
        {"verdict":"findings","findings":[{"finding":"0.005 refunds 0.00","cause":"implementation",
         "evidence":"RefundTest fails"}],"evidence":["Ran mvn test"]}""")).isTrue();
    assertThat(valid("report_check", """
        {"verdict":"passed","evidence":[]}""")).as("a verdict rests on evidence").isFalse();
    assertThat(valid("report_check", """
        {"verdict":"findings","findings":[{"finding":"f","cause":"checks"}],"evidence":["e"]}"""))
        .as("only a stage before the checks causes a finding").isFalse();
    assertThat(valid("report_check", """
        {"verdict":"passed","evidence":["e"],"approved":true}""")).as("extra field").isFalse();
  }

  @Test
  void aCheckWithFindingsNamesEachAndAPassedCheckNamesNone() {
    ObjectNode check = StageReports.clean("report_check", json("""
        {"verdict":"findings","findings":[{"finding":" Logs hunter2 ","cause":"implementation"}],
         "evidence":["Read Refunds.java"]}"""), MASK);
    assertThat(check.at("/findings/0/finding").asString()).isEqualTo("Logs ‹masked›");
    assertThat(check.at("/findings/0").has("evidence")).isFalse();
    assertThat(StageReports.passed(check)).isFalse();
    assertThat(StageReports.passed(StageReports.clean("report_check", json("""
        {"verdict":"passed","evidence":["e"]}"""), MASK))).isTrue();
    assertThat(StageReports.passed(null)).isFalse();
    assertThatThrownBy(() -> StageReports.clean("report_check", json("""
        {"verdict":"findings","findings":[],"evidence":["e"]}"""), MASK))
        .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("Name each finding");
    assertThatThrownBy(() -> StageReports.clean("report_check", json("""
        {"verdict":"passed","findings":[{"finding":"f","cause":"plan"}],"evidence":["e"]}"""), MASK))
        .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("verdict findings");
    ObjectNode work = StageReports.clean("report_work", json("""
        {"summary":" Rounds half up ","checks":[{"command":"mvn test","result":"failed"}]}"""), MASK);
    assertThat(work.path("summary").asString()).isEqualTo("Rounds half up");
    assertThat(work.at("/checks/0/result").asString()).isEqualTo("failed");
  }

  @Test
  void findingsSayWhoFoundThemAndWhatCausedThemForTheAgent() {
    JsonNode findings = json("""
        [{"finding":"0.005 refunds 0.00","cause":"implementation","evidence":"RefundTest fails","from":"tests"},
         {"finding":"No case for negative refunds","cause":"test-plan","from":"code-review"},
         {"finding":"Files changed while the checks ran","cause":"implementation","from":"gaterook"}]""");
    assertThat(StageReports.findings(findings)).isEqualTo("""
        1. 0.005 refunds 0.00 (found by Tests, caused by: Implementation)
           What shows it: RefundTest fails
        2. No case for negative refunds (found by Code review, caused by: Test plan)
        3. Files changed while the checks ran (found by GateRook, caused by: Implementation)""");
    assertThat(StageReports.foundBy("security")).isEqualTo("Security review");
  }

  @Test
  void eachStageSaysInOneLineWhatItLeft() {
    assertThat(StageReports.summary(Stage.IMPLEMENTATION, json("""
        {"summary":"s","checks":[{"command":"a","result":"passed"},{"command":"b","result":"failed"}]}""")))
        .isEqualTo("1 of 2 own checks failed");
    assertThat(StageReports.summary(Stage.IMPLEMENTATION, json("""
        {"summary":"s","deviations":["d"],"checks":[{"command":"a","result":"passed"}]}""")))
        .isEqualTo("1 deviation from the plan");
    assertThat(StageReports.summary(Stage.IMPLEMENTATION, json("""
        {"summary":"s","checks":[{"command":"a","result":"passed"},{"command":"b","result":"passed"}]}""")))
        .isEqualTo("2 own checks passed");
    assertThat(StageReports.summary(Stage.IMPLEMENTATION, json("""
        {"summary":"s"}"""))).isNull();
    assertThat(StageReports.summary(Stage.CHECKS, json("""
        {"verdict":"passed","findings":[]}"""))).isEqualTo("Passed");
    assertThat(StageReports.summary(Stage.CHECKS, json("""
        {"verdict":"findings","findings":[{},{}]}"""))).isEqualTo("2 findings");
    assertThat(StageReports.summary(Stage.FINDINGS, json("""
        {"round":2,"findings":[{}],"back":"test-plan"}"""))).isEqualTo("1 finding went back to Test plan");
    assertThat(StageReports.summary(Stage.FINDINGS, json("""
        {"round":3,"findings":[{},{}]}"""))).isEqualTo("Stopped after 3 rounds · 2 findings left");
    assertThat(StageReports.summary(Stage.HAND_OFF, json("""
        {"pullRequestUrl":"https://github.com/acme/shop/pull/42","compareUrl":null}""")))
        .isEqualTo("By you · pull request #42");
    assertThat(StageReports.summary(Stage.HAND_OFF, json("""
        {"pullRequestUrl":"https://git.example.test/acme/shop/merge_requests/7"}""")))
        .isEqualTo("By you · pull request opened");
    assertThat(StageReports.summary(Stage.HAND_OFF, json("""
        {"pullRequestUrl":null,"compareUrl":"https://github.com/acme/shop/compare/main...pay-311"}""")))
        .as("what the hand-off did: Close offers the compare page").isEqualTo("Pushed by you · no pull request yet");
    assertThat(StageReports.summary(Stage.HAND_OFF, json("""
        {"pullRequestUrl":null,"compareUrl":null}"""))).isEqualTo("Pushed by you · no pull request yet");
    assertThat(StageReports.summary(Stage.TEST_PLAN, json("""
        {"cases":[{"where":"local"},{"where":"test-environment"}]}""")))
        .isEqualTo("2 cases · 1 on the test environment");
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

  @Test
  void closeReportsTheTestEnvironmentAndTheRetrospectiveFromTheRunsOwnSession() {
    assertThat(StageReports.stage("report_environment")).isEqualTo(Stage.CLOSE);
    assertThat(StageReports.stage("report_retro")).isEqualTo(Stage.CLOSE);
    assertThat(valid("report_environment", """
        {"cases":[{"case":"A refund shows on the order page","result":"passed","evidence":"Order 17 shows it"}]}"""))
        .isTrue();
    assertThat(valid("report_environment", """
        {"cases":[]}""")).as("no case").isFalse();
    assertThat(valid("report_environment", """
        {"cases":[{"case":"c","result":"skipped","evidence":"e"}]}""")).as("unknown result").isFalse();
    assertThat(valid("report_environment", """
        {"cases":[{"case":"c","result":"passed"}]}""")).as("a result rests on evidence").isFalse();
    assertThat(valid("report_retro", """
        {"rule":"Round money half up in one helper","why":"The checks sent a rounding bug back twice"}""")).isTrue();
    assertThat(valid("report_retro", """
        {"why":"The task was a one-line copy fix"}""")).as("no rule, with why").isTrue();
    assertThat(valid("report_retro", """
        {"rule":"r"}""")).as("a rule says why").isFalse();
    ObjectNode env = StageReports.clean("report_environment", json("""
        {"cases":[{"case":" c1 ","result":"failed","evidence":"token hunter2 refused"},
                  {"case":"c2","result":"passed","evidence":"ok"}]}"""), MASK);
    assertThat(env.path("cases").get(0).path("case").asString()).isEqualTo("c1");
    assertThat(env.path("cases").get(0).path("evidence").asString()).isEqualTo("token ‹masked› refused");
    assertThat(StageReports.failedCases(env)).isEqualTo(1);
    ObjectNode retro = StageReports.clean("report_retro", json("""
        {"why":"Nothing general"}"""), MASK);
    assertThat(retro.has("rule")).isFalse();
  }

  @Test
  void closeSaysInOneLineWhereItIs() {
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"pulls":[{"number":214,"url":"https://github.com/acme/shop/pull/214","state":"merged","mainCi":"passed"}]}""")))
        .isEqualTo("Pull request #214 merged");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"pulls":[{"number":214,"url":"https://github.com/acme/shop/pull/214","state":"merged","base":"main",
        "mainCi":"pending"}]}"""))).isEqualTo("Pull request #214 merged · waits for CI on main");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"pulls":[{"number":214,"url":"https://github.com/acme/shop/pull/214","state":"merged","mainCi":"pending"}]}""")))
        .as("a base it didn't read").isEqualTo("Pull request #214 merged · waits for CI on the branch it went into");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"pulls":[{"number":214,"url":"https://github.com/acme/shop/pull/214","state":"open","ci":"pending"}]}""")))
        .isEqualTo("Waits for the merge");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"pulls":[{"id":"r1","branch":"pay-311"}]}"""))).isEqualTo("Waits for the pull request to be opened");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"pulls":[{"number":214,"state":"open","ci":"failed"}],"failure":"CI failed on pull request #214."}""")))
        .isEqualTo("CI failed on pull request #214.");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"pulls":[],"via":"marked"}"""))).isEqualTo("Marked merged by you");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"pulls":[],"via":"local"}"""))).isEqualTo("Merged on this computer");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"pulls":[{"number":1,"url":"u1","state":"merged"},{"number":2,"url":"u2","state":"merged"}]}""")))
        .isEqualTo("2 pull requests merged");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"cases":[{"result":"passed"},{"result":"passed"}]}""")))
        .isEqualTo("2 of 2 cases passed on the test environment");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"cases":[{"result":"failed"},{"result":"passed"},{"result":"passed"}]}""")))
        .isEqualTo("1 of 3 cases failed on the test environment");
    // One case alone needs no "1 of 1".
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"cases":[{"result":"passed"}]}"""))).isEqualTo("1 case passed on the test environment");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"cases":[{"result":"failed"}]}"""))).isEqualTo("1 case failed on the test environment");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"rule":"r","why":"w"}"""))).isEqualTo("1 rule suggested");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"why":"w"}"""))).isEqualTo("No rule suggested");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"problem":"The retrospective ended without a report."}""")))
        .isEqualTo("The retrospective ended without a report.");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"outcome":"added","rule":"r"}"""))).isEqualTo("Closed · 1 rule added to the project");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"outcome":"added","rule":"r","already":true}"""))).isEqualTo("Closed · the project already had the rule");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"outcome":"skipped"}"""))).isEqualTo("Closed · the rule was skipped");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"outcome":"anyway","failure":"f"}"""))).isEqualTo("Closed by you after a failure");
    assertThat(StageReports.summary(Stage.CLOSE, json("""
        {"outcome":"none"}"""))).isEqualTo("Closed");
  }

  @Test
  void handOffSaysWhoOpenedThePullRequestOrHowTheWorkWasMerged() {
    assertThat(StageReports.summary(Stage.HAND_OFF, json("""
        {"via":"agent","pullRequestUrl":"https://github.com/acme/shop/pull/214"}""")))
        .isEqualTo("By the agent · pull request #214");
    assertThat(StageReports.summary(Stage.HAND_OFF, json("""
        {"via":"agent","branch":"pay-311"}"""))).isEqualTo("The agent was asked to open the pull request");
    assertThat(StageReports.summary(Stage.HAND_OFF, json("""
        {"via":"local","merges":[]}"""))).isEqualTo("Merged by you on this computer");
    assertThat(StageReports.summary(Stage.HAND_OFF, json("""
        {"via":"local","by":"agent","merges":[]}"""))).isEqualTo("Merged by the agent on this computer");
    assertThat(StageReports.summary(Stage.HAND_OFF, json("""
        {"via":"push","marked":true}"""))).isEqualTo("Marked merged by you");
  }
}
