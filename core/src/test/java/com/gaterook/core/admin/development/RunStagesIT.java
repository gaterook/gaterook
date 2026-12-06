package com.gaterook.core.admin.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.development.internal.git.TestRepos;
import com.gaterook.core.development.internal.session.FakeClaude;
import com.gaterook.core.platform.FileGrants;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.SettingStore;
import com.gaterook.core.platform.TestGateway;
import com.gaterook.testfixtures.TestCore;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.function.Predicate;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The stages of a run through the API, on a core with the test program for Claude Code and a Jira server of the test's
 * own: which stages a run goes through, the ones the person turns off before it starts or while it works, and a row
 * of stages changed outside GateRook.
 */
class RunStagesIT {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final Set<String> UNFINISHED = Set.of("starting", "working", "idle");
  private static final List<String> STAGES = List.of("brief", "plan", "plan-review", "test-plan", "implementation",
      "checks", "findings", "hand-off", "close");

  private static Path base;
  private static TestCore core;
  private static AdminMvc api;
  private static TrackerServer jira;
  private static String connection;

  @BeforeAll
  static void start() throws Exception {
    base = Files.createTempDirectory("gw-run-stages-it-").toRealPath();
    Path claude = FakeClaude.install(base.resolve("bin"));
    Path userHome = Files.createDirectories(base.resolve("user"));
    Path repo = TestRepos.init(Files.createDirectories(userHome.resolve("code/shop")));
    Path hooks = Files.createDirectories(base.resolve("hooks"));
    for (String[] setting : new String[][] {{"user.name", "Ada Lovelace"}, {"user.email", "ada@example.test"},
        {"commit.gpgsign", "false"}, {"core.hooksPath", hooks.toString()}}) {
      TestRepos.git(repo, "config", setting[0], setting[1]);
    }
    jira = new TrackerServer();
    jira.json("GET", "/rest/api/2/serverInfo", 200, "{\"deploymentType\":\"Server\"}");
    jira.json("GET", "/rest/api/2/myself", 200, "{\"key\":\"JIRAUSER1\",\"displayName\":\"Ada\"}");
    jira.json("GET", "/rest/api/2/project", 200, "[{\"key\":\"PAY\",\"name\":\"Payments\"}]");
    jira.json("GET", "/rest/api/2/issue/PAY-311", 200, "{\"key\":\"PAY-311\",\"fields\":{\"summary\":\"Refunds round "
        + "the wrong way\",\"status\":{\"name\":\"Open\"},\"updated\":\"2026-11-30T10:00:00.000+0000\","
        + "\"description\":\"Refunds of 0.005 round down.\"}}");
    jira.json("GET", "/rest/api/2/field", 200, "[]");
    jira.json("GET", "/rest/api/2/issue/PAY-311/comment", 200, "{\"comments\":[]}");
    jira.json("GET", "/rest/api/2/status", 200, "[{\"name\":\"Open\"},{\"name\":\"In Progress\"}]");
    jira.json("GET", "/rest/api/2/issue/PAY-311/transitions", 200, "{\"transitions\":[]}");
    core = TestCore.reopen(TestGateway.newHome("run-stages"), "--gateway.development.user-home=" + userHome,
        "--gateway.development.restart-window=0s", "--gateway.development.test-program.claude-code=" + claude);
    api = new AdminMvc(core.context(), core.bean(LocalListener.class).port());
    connection = api.expect(201, HttpMethod.POST, "/api/development/connections", "{\"kind\":\"jira\",\"name\":"
        + "\"work-jira\",\"baseUrl\":\"" + jira.address() + "\",\"fields\":{\"token\":\"jira-pat-0d1e2f3a4b5c\"}}")
        .get("id").asString();
    String token = core.bean(FileGrants.class).grant(repo, FileGrants.Purpose.PROJECT_FOLDER);
    api.expect(200, HttpMethod.PUT, "/api/development/connections/" + connection + "/scopes",
        "{\"scope\":\"PAY\",\"folderToken\":\"" + token + "\",\"baseBranch\":\"main\"}");
  }

  @AfterAll
  static void stop() throws IOException {
    try {
      core.close();
      jira.close();
    } finally {
      try (Stream<Path> all = Files.walk(base)) {
        for (Path p : all.sorted(Comparator.reverseOrder()).toList()) {
          Files.deleteIfExists(p);
        }
      }
    }
  }

  /**
   * Whatever a test left running stops, and a run it left ready is discarded, so the account has room again; the
   * files of stage sessions go.
   */
  @AfterEach
  void endWhatATestLeft() throws IOException {
    for (JsonNode r : api.ok("/api/development/runs")) {
      String state = r.path("state").asString();
      String route = "/api/development/runs/" + r.path("id").asString();
      if (UNFINISHED.contains(state)) {
        api.send(HttpMethod.POST, route + "/stop", null);
      }
      if (!"discarded".equals(state) && !"changed".equals(state)) {
        api.send(HttpMethod.POST, route + "/discard", Map.of("confirm", r.path("branch").asString()));
      }
    }
    for (String name : List.of("test-plan.json", "test-plan.hold", "test-plan.limit", "plan-review.limit")) {
      stageFile(name, null);
    }
  }

  private static JsonNode start(String message, String extra) {
    JsonNode p = api.expect(200, HttpMethod.POST, "/api/development/runs/preview", "{\"connection\":\"" + connection
        + "\",\"key\":\"PAY-311\",\"agent\":\"claude-code\"}");
    return api.expect(201, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + p.get("previewId")
        .asString() + "\",\"message\":" + JSON.writeValueAsString(message) + ",\"mode\":\"edit\"" + extra + "}");
  }

  private static JsonNode run(String id) {
    return api.ok("/api/development/runs/" + id);
  }

  private static JsonNode stage(JsonNode pipeline, String id) {
    for (JsonNode stage : pipeline.get("stages")) {
      if (id.equals(stage.get("id").asString())) {
        return stage;
      }
    }
    throw new AssertionError("No stage " + id + " in " + pipeline);
  }

  private static List<String> states(JsonNode pipeline) {
    List<String> states = new ArrayList<>();
    pipeline.get("stages").forEach(s -> states.add(s.get("id").asString() + ":" + s.get("state").asString()));
    return states;
  }

  @Test
  void aRunGoesThroughNineStagesAndThePersonTurnsTheOnesAheadOff() {
    JsonNode started = start("say Hello.", "").get("run");
    String id = started.get("id").asString();
    JsonNode pipeline = started.get("pipeline");
    assertThat(pipeline.get("stage").asString()).isEqualTo("brief");
    assertThat(pipeline.get("stages")).extracting(s -> s.get("id").asString()).containsExactlyElementsOf(STAGES);
    assertThat(states(pipeline)).containsExactly("brief:current", "plan:pending", "plan-review:pending",
        "test-plan:pending", "implementation:pending", "checks:pending", "findings:pending", "hand-off:pending",
        "close:pending");
    assertThat(pipeline.get("total").asInt()).isEqualTo(9);
    assertThat(pipeline.get("done").asInt()).isZero();
    assertThat(pipeline.get("skipped").asInt()).isZero();
    assertThat(pipeline.get("round").asInt()).isEqualTo(1);
    assertThat(pipeline.get("risk").isNull()).isTrue();
    // The stage under way and the work itself stay; the ones ahead can change.
    assertThat(stage(pipeline, "brief").get("changeable").asBoolean()).isFalse();
    assertThat(stage(pipeline, "implementation").get("changeable").asBoolean()).isFalse();
    assertThat(stage(pipeline, "plan").get("changeable").asBoolean()).isTrue();
    assertThat(stage(pipeline, "close").get("changeable").asBoolean()).isTrue();

    String route = "/api/development/runs/" + id + "/stages";
    JsonNode changed = api.expect(200, HttpMethod.PATCH, route, "{\"stagesOff\":[\"checks\"]}").get("pipeline");
    assertThat(states(changed)).contains("checks:skipped", "findings:skipped", "hand-off:pending");
    assertThat(changed.get("total").asInt()).isEqualTo(7);
    assertThat(changed.get("skipped").asInt()).isEqualTo(2);
    assertThat(run(id).at("/pipeline/skipped").asInt()).as("what the person chose is kept").isEqualTo(2);

    // On again, and Plan review off on its own.
    changed = api.expect(200, HttpMethod.PATCH, route, "{\"stagesOff\":[\"plan-review\"]}").get("pipeline");
    assertThat(states(changed)).contains("plan:pending", "plan-review:skipped", "checks:pending", "findings:pending");

    // What has started stays; the work can't be off; only stage ids, as a list, in a body of known fields.
    assertThat(api.expect(409, HttpMethod.PATCH, route, "{\"stagesOff\":[\"brief\",\"plan-review\"]}").get("detail")
        .asString()).contains("Brief has started");
    assertThat(api.expect(422, HttpMethod.PATCH, route, "{\"stagesOff\":[\"implementation\"]}").get("detail")
        .asString()).contains("Implementation");
    api.expect(422, HttpMethod.PATCH, route, "{}");
    api.expect(422, HttpMethod.PATCH, route, "{\"stagesOff\":[\"review\"]}");
    api.expect(422, HttpMethod.PATCH, route, "{\"stagesOff\":\"checks\"}");
    api.expect(422, HttpMethod.PATCH, route, "{\"stagesOff\":[],\"stage\":\"close\"}");
    api.expect(404, HttpMethod.PATCH, "/api/development/runs/dr_unknown/stages", "{\"stagesOff\":[]}");
    assertThat(states(run(id).get("pipeline"))).contains("plan-review:skipped", "checks:pending");
  }

  @Test
  void stagesChosenBeforeTheStartAreSkippedFromTheBeginning() {
    JsonNode pipeline = start("say Hello.", ",\"stagesOff\":[\"brief\",\"plan-review\"]").at("/run/pipeline");
    assertThat(pipeline.get("stage").asString()).as("Brief is off, so the run starts on Plan").isEqualTo("plan");
    assertThat(states(pipeline)).startsWith("brief:skipped", "plan:current", "plan-review:skipped",
        "test-plan:pending");
    assertThat(pipeline.get("total").asInt()).isEqualTo(7);
    assertThat(stage(pipeline, "brief").get("changeable").asBoolean()).isFalse();

    // Plan off takes its review with it.
    pipeline = start("say Hello.", ",\"stagesOff\":[\"plan\"]").at("/run/pipeline");
    assertThat(states(pipeline)).startsWith("brief:current", "plan:skipped", "plan-review:skipped");
  }

  @Test
  void theWorkItselfCantBeLeftOutOfAStart() {
    int before = api.ok("/api/development/runs").size();
    JsonNode p = api.expect(200, HttpMethod.POST, "/api/development/runs/preview", "{\"connection\":\"" + connection
        + "\",\"key\":\"PAY-311\",\"agent\":\"claude-code\"}");
    String previewId = p.get("previewId").asString();
    assertThat(api.expect(422, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + previewId
        + "\",\"stagesOff\":[\"implementation\"]}").get("detail").asString()).contains("Implementation");
    api.expect(422, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + previewId
        + "\",\"stagesOff\":[\"close\",\"later\"]}");
    assertThat(api.ok("/api/development/runs").size()).as("nothing started").isEqualTo(before);
  }

  @Test
  void aRowOfStagesChangedOutsideGateRookIsNeverActedOn() {
    String id = start("say Hello.", "").at("/run/id").asString();
    // Turning the checks off by hand would let a run hand off unchecked work.
    core.jdbc().update("update development_run_pipeline set stages_off = 'checks,findings' where run_id = ?", id);

    assertThat(run(id).get("state").asString()).isEqualTo("changed");
    assertThat(run(id).get("pipeline").isNull()).isTrue();
    assertThat(core.bean(IntegrityAlerts.class).has("development-run", id)).isTrue();
    assertThat(api.expect(409, HttpMethod.PATCH, "/api/development/runs/" + id + "/stages", "{\"stagesOff\":[]}")
        .get("title").asString()).isEqualTo("Changed outside GateRook");
    // Nothing goes on with it; stopping it, the safe way, stays possible (the cleanup below does).
    assertThat(api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/messages", "{\"text\":\"Go on\"}")
        .get("title").asString()).isEqualTo("Changed outside GateRook");

    // Put back as it was signed, the row holds again.
    core.jdbc().update("update development_run_pipeline set stages_off = '' where run_id = ?", id);
    assertThat(run(id).at("/pipeline/skipped").asInt()).isZero();
  }

  // ── Reports, the review of the plan and the person's approval ────────────────────────────────────────────────

  private static final String BRIEF = "report report_brief {\"goal\":\"Refunds of half a cent round up\","
      + "\"criteria\":[\"0.005 refunds 0.01\"],\"risk\":\"%s\",\"riskReason\":\"Only the refund rounding changes\"}";
  private static final String PLAN = "report report_plan {\"steps\":[\"Write the failing test\",\"Round half up\"],"
      + "\"now\":\"Refunds truncate\",\"threats\":\"Other amounts change\",\"rollback\":\"Revert the commit\"}";

  /** What the next plan review reports, as the test program for Claude Code reads it; {@code null}: no verdict. */
  private static void nextReview(String verdict) throws IOException {
    stageFile("plan-review.json", verdict);
  }

  /**
   * A file the test program for Claude Code reads in a stage's session: {@code <stage>.json} its report,
   * {@code <stage>.hold} holds it, {@code <stage>.limit} ends it at the usage limit; {@code null} takes it away.
   */
  private static void stageFile(String name, String content) throws IOException {
    Path file = base.resolve("bin").resolve(name);
    if (content == null) {
      Files.deleteIfExists(file);
    } else {
      Files.writeString(file, content);
    }
  }

  private static JsonNode awaitRun(String id, Predicate<JsonNode> condition, String what) {
    JsonNode last = null;
    long deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos();
    while (System.nanoTime() < deadline) {
      last = run(id);
      if (condition.test(last)) {
        return last;
      }
      sleep();
    }
    throw new AssertionError("Timed out waiting for " + what + "; last: " + last);
  }

  private static List<JsonNode> items(String id, String kind) {
    List<JsonNode> all = new ArrayList<>();
    api.ok("/api/development/runs/" + id + "/items?after=0").get("items").forEach(i -> {
      if (kind.equals(i.get("kind").asString())) all.add(i);
    });
    return all;
  }

  private static JsonNode awaitItem(String id, String kind, Predicate<JsonNode> condition) {
    long deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos();
    while (System.nanoTime() < deadline) {
      Optional<JsonNode> found = items(id, kind).stream().filter(condition).findFirst();
      if (found.isPresent()) {
        return found.get();
      }
      sleep();
    }
    throw new AssertionError("Timed out waiting for a " + kind + " item of " + id + ": " + items(id, kind));
  }

  private static JsonNode gateRooks(String id, String start) {
    return awaitItem(id, "user", i -> "gaterook".equals(i.at("/payload/by").asString())
        && i.at("/payload/text").asString().startsWith(start));
  }

  private static List<String> stageItems(String id) {
    return items(id, "stage").stream().map(i -> i.at("/payload/text").asString()).toList();
  }

  /** What the agent said, one text a line. */
  private static String said(String id) {
    StringBuilder all = new StringBuilder();
    items(id, "text").forEach(i -> all.append(i.at("/payload/text").asString()).append('\n'));
    return all.toString();
  }

  private static Path runDir(String folder) {
    return core.bean(GatewayPaths.class).home().resolve("agents").resolve("runs").resolve(folder);
  }

  private static List<JsonNode> lines(Path jsonl) throws IOException {
    return Files.readAllLines(jsonl).stream().filter(l -> !l.isBlank()).map(JSON::readTree).toList();
  }

  private static String content(JsonNode userFrame) {
    JsonNode c = userFrame.at("/message/content");
    return c.isString() ? c.asString() : c.get(0).get("text").asString();
  }

  private static void sleep() {
    try {
      Thread.sleep(50);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new AssertionError(e);
    }
  }

  private static boolean idle(JsonNode run) {
    return "idle".equals(run.get("state").asString());
  }

  @Test
  void theAgentReportsItsBriefAndPlanAndACleanReviewStartsTheWorkInTheModeThePersonChose() throws Exception {
    nextReview("{\"verdict\":\"no-blockers\",\"notes\":[\"Name the rounding mode in the test\"]}");
    JsonNode started = start(BRIEF.formatted("low") + "\n" + PLAN, "").get("run");
    String id = started.get("id").asString();
    assertThat(started.get("mode").asString()).as("the run plans in Plan only").isEqualTo("plan");
    assertThat(started.at("/pipeline/workMode").asString()).isEqualTo("edit");

    JsonNode working = awaitRun(id, r -> "implementation".equals(r.at("/pipeline/stage").asString()), "the work");
    assertThat(working.get("mode").asString()).isEqualTo("edit");
    assertThat(working.at("/pipeline/workMode").isNull()).isTrue();
    assertThat(working.at("/pipeline/waiting").isNull()).isTrue();
    assertThat(working.at("/pipeline/risk").asString()).isEqualTo("low");
    assertThat(states(working.get("pipeline"))).startsWith("brief:done", "plan:done", "plan-review:done",
        "test-plan:current", "implementation:current");
    JsonNode brief = stage(working.get("pipeline"), "brief");
    assertThat(brief.get("summary").asString()).isEqualTo("1 criterion · low risk");
    assertThat(brief.at("/report/goal").asString()).isEqualTo("Refunds of half a cent round up");
    assertThat(brief.at("/report/criteria/0").asString()).isEqualTo("0.005 refunds 0.01");
    assertThat(stage(working.get("pipeline"), "plan").get("summary").asString()).isEqualTo("2 steps");
    JsonNode reviewed = stage(working.get("pipeline"), "plan-review");
    assertThat(reviewed.get("summary").asString()).isEqualTo("No blockers, 1 note");
    assertThat(reviewed.get("rounds").asInt()).isOne();
    assertThat(reviewed.get("outcome").asString()).isEqualTo("done");
    assertThat(api.ok("/api/development/runs").findValues("report")).as("a list leaves the reports out")
        .allMatch(JsonNode::isNull);

    assertThat(stageItems(id)).containsSubsequence("Brief written", "Plan written",
        "A separate session of Claude Code reviews the plan", "Plan reviewed");
    gateRooks(id, "Your plan is through its review, and this run is now in Edit in its worktree. Start the work: "
        + "list the plan's steps");
    awaitRun(id, RunStagesIT::idle, "the end of the work's first turn");
    assertThat(said(id)).contains("report report_brief: GateRook has the brief. Next, the plan:",
        "report report_plan: GateRook has the plan, and a separate session reviews it now.")
        .as("what the review session did stays out of the run's conversation").doesNotContain("review GateRook");

    // The review ran apart, in Plan only, in a private folder of its own.
    List<JsonNode> launches = lines(runDir(id + "-plan-review").resolve("launches.jsonl"));
    assertThat(launches).hasSize(1);
    assertThat(launches.getFirst().get("argv")).extracting(JsonNode::asString)
        .containsSequence("--permission-mode", "plan");
    // The agent leaves Plan only before the message that starts the work: Claude Code starts again on the same
    // conversation in the person's mode, since Plan only runs without the sandbox of Edit.
    List<JsonNode> starts = lines(runDir(id).resolve("launches.jsonl"));
    assertThat(starts.getFirst().get("argv")).extracting(JsonNode::asString)
        .containsSequence("--permission-mode", "plan");
    assertThat(starts.getLast().get("argv")).extracting(JsonNode::asString)
        .containsSequence("--permission-mode", "acceptEdits").contains("--resume");
    List<JsonNode> frames = lines(runDir(id).resolve("stdin.jsonl"));
    int relaunched = -1;
    int go = -1;
    for (int i = 0; i < frames.size() && go < 0; i++) {
      JsonNode f = frames.get(i);
      if ("initialize".equals(f.at("/request/subtype").asString())) relaunched = i;
      if ("user".equals(f.path("type").asString()) && content(f).startsWith("Your plan is through")) go = i;
    }
    assertThat(relaunched).as("the go message reaches the program started in Edit").isPositive().isLessThan(go);

    api.send(HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/discard", Map.of("confirm",
        working.get("branch").asString()));
    assertThat(runDir(id + "-plan-review")).as("discard deletes the review's folder too").doesNotExist();
  }

  @Test
  void aPlanOfMediumRiskWaitsForThePersonAndTheWorkStartsInTheModeTheyChoseMeanwhile() throws Exception {
    nextReview("{\"verdict\":\"no-blockers\"}");
    String id = start(BRIEF.formatted("medium") + "\n" + PLAN, "").at("/run/id").asString();
    JsonNode waiting = awaitRun(id, r -> "approval".equals(r.at("/pipeline/waiting").asString()) && idle(r),
        "the person's approval");
    assertThat(waiting.at("/pipeline/stage").asString()).isEqualTo("plan-review");
    assertThat(waiting.get("mode").asString()).isEqualTo("plan");
    assertThat(stage(waiting.get("pipeline"), "plan-review").get("summary").asString()).isEqualTo("No blockers");

    // The person picks the mode for the work; the agent goes on in Plan only until the plan is through.
    JsonNode chosen = api.expect(200, HttpMethod.PATCH, "/api/development/runs/" + id, "{\"mode\":\"ask\"}");
    assertThat(chosen.get("mode").asString()).isEqualTo("plan");
    assertThat(chosen.at("/pipeline/workMode").asString()).isEqualTo("ask");
    assertThat(awaitItem(id, "notice", i -> i.at("/payload/text").asString().startsWith("Mode for the work"))
        .at("/payload/text").asString()).isEqualTo("Mode for the work: Ask me. The agent plans in Plan only until the "
            + "plan is through, then works this way.");

    JsonNode approved = api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/plan/approve", null);
    assertThat(approved.at("/pipeline/stage").asString()).isEqualTo("implementation");
    assertThat(approved.at("/pipeline/waiting").isNull()).isTrue();
    // The review keeps when the person let the plan through; the approval is no round of its own.
    JsonNode reviewed = stage(approved.get("pipeline"), "plan-review");
    assertThat(reviewed.get("approvedAt").asString()).isNotBlank();
    assertThat(reviewed.get("rounds").asInt()).isEqualTo(1);
    assertThat(stage(approved.get("pipeline"), "plan").get("approvedAt").isNull()).isTrue();
    assertThat(approved.get("mode").asString()).isEqualTo("ask");
    gateRooks(id, "The person approved your plan, and this run is now in Ask me. Start the work");
    assertThat(stageItems(id)).contains("You approved the plan");
    assertThat(api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/plan/approve", null).get("detail")
        .asString()).contains("doesn't wait for your approval");
  }

  @Test
  void blockersSendThePlanBackAndAPlanTheAgentDidntReportWaitsForOneClick() throws Exception {
    nextReview("{\"verdict\":\"blockers\",\"blockers\":[\"No rollback for refunds already stored\"]}");
    String id = start(BRIEF.formatted("low") + "\n" + PLAN, "").at("/run/id").asString();
    JsonNode back = awaitRun(id, r -> "plan".equals(r.at("/pipeline/waiting").asString()) && idle(r),
        "the plan the agent owes");
    assertThat(back.at("/pipeline/stage").asString()).isEqualTo("plan");
    assertThat(stage(back.get("pipeline"), "plan-review").get("summary").asString()).isEqualTo("1 blocker");
    assertThat(gateRooks(id, "A separate session of Claude Code reviewed your plan").at("/payload/text").asString())
        .contains("No rollback for refunds already stored", "report it again with report_plan");

    // One click asks for the revision, which the conversation records as the person's; a turn that again ends without
    // it leaves it owed.
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stages/ask", null);
    gateRooks(id, "Report your revised plan now");
    assertThat(items(id, "stage").stream()
        .filter(i -> "You asked for the revised plan".equals(i.at("/payload/text").asString()))
        .map(i -> i.at("/payload/tone").asString() + " " + i.at("/payload/stage").asString()).toList())
        .containsExactly("info plan");
    awaitRun(id, r -> "plan".equals(r.at("/pipeline/waiting").asString()) && idle(r), "the plan owed again");

    // The person's own message answers the wait, and the revised plan goes through a second review.
    nextReview("{\"verdict\":\"no-blockers\"}");
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages", Map.of("text", PLAN));
    JsonNode working = awaitRun(id, r -> "implementation".equals(r.at("/pipeline/stage").asString()), "the work");
    assertThat(stage(working.get("pipeline"), "plan").get("rounds").asInt()).isEqualTo(2);
    assertThat(stage(working.get("pipeline"), "plan-review").get("rounds").asInt()).isEqualTo(2);
    assertThat(stage(working.get("pipeline"), "plan-review").get("summary").asString()).isEqualTo("No blockers");
    assertThat(stage(working.get("pipeline"), "plan-review").get("approvedAt").isNull())
        .as("a low risk goes on without the person").isTrue();
    assertThat(items(id, "stage").stream().filter(i -> "Plan reviewed".equals(i.at("/payload/text").asString()))
        .map(i -> i.at("/payload/tone").asString()).toList()).as("a review with blockers stands out")
        .containsExactly("warning", "success");
    assertThat(api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/stages/ask", null).get("detail")
        .asString()).contains("has reported");
  }

  @Test
  void aReviewWithoutAVerdictLeavesThePlanToThePersonWhoseMessageSendsItBack() throws Exception {
    nextReview(null);
    String id = start(BRIEF.formatted("low") + "\n" + PLAN, "").at("/run/id").asString();
    JsonNode waiting = awaitRun(id, r -> "approval".equals(r.at("/pipeline/waiting").asString()) && idle(r),
        "the person's approval");
    JsonNode reviewed = stage(waiting.get("pipeline"), "plan-review");
    assertThat(reviewed.get("outcome").asString()).isEqualTo("ended");
    assertThat(reviewed.get("summary").isNull()).isTrue();
    assertThat(stageItems(id)).contains("The review ended without a verdict");

    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages",
        Map.of("text", "say Keep the old rounding for refunds made before 2026"));
    JsonNode back = awaitRun(id, r -> "plan".equals(r.at("/pipeline/waiting").asString()) && idle(r),
        "the plan owed after the person's message");
    assertThat(back.at("/pipeline/stage").asString()).isEqualTo("plan");
    assertThat(back.get("mode").asString()).isEqualTo("plan");
    assertThat(stageItems(id)).contains("Back to Plan with your message");
    // The conversation keeps the person's words; the agent also got what to do with them.
    assertThat(awaitItem(id, "user", i -> i.at("/payload/text").asString().contains("Keep the old rounding"))
        .at("/payload/text").asString()).isEqualTo("say Keep the old rounding for refunds made before 2026");
    JsonNode sent = lines(runDir(id).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type")
        .asString()) && content(f).contains("Keep the old rounding")).findFirst().orElseThrow();
    assertThat(content(sent)).startsWith("The person wrote this while your plan waited for their approval.")
        .contains("report_plan").endsWith("say Keep the old rounding for refunds made before 2026");
  }

  @Test
  void aReportOutOfTurnIsRefusedWithWhatToDoInstead() {
    String id = start(PLAN + "\nreport report_plan_review {\"verdict\":\"no-blockers\"}\nreport report_test_plan "
        + TEST_PLAN, "").at("/run/id").asString();
    JsonNode owed = awaitRun(id, r -> "brief".equals(r.at("/pipeline/waiting").asString()) && idle(r),
        "the brief the agent owes");
    // The review and the test plan are separate sessions' tools, never the agent's own.
    assertThat(said(id)).contains("report report_plan: error: Report the brief with report_brief before the plan.",
        "report report_plan_review: error: Choose one of the listed tools.",
        "report report_test_plan: error: Choose one of the listed tools.");
    assertThat(stage(owed.get("pipeline"), "plan").get("rounds").asInt()).isZero();
    assertThat(owed.get("mode").asString()).isEqualTo("plan");
  }

  @Test
  void withTheReviewOffEvenAPlanOfHighRiskStartsTheWorkAsStagesOfThisRunSays() {
    String id = start(BRIEF.formatted("high") + "\n" + PLAN, ",\"stagesOff\":[\"plan-review\"]").at("/run/id")
        .asString();
    JsonNode working = awaitRun(id, r -> "implementation".equals(r.at("/pipeline/stage").asString()), "the work");
    assertThat(working.at("/pipeline/risk").asString()).isEqualTo("high");
    assertThat(working.at("/pipeline/waiting").isNull()).isTrue();
    assertThat(working.get("mode").asString()).isEqualTo("edit");
    assertThat(states(working.get("pipeline"))).startsWith("brief:done", "plan:done", "plan-review:skipped");
    gateRooks(id, "Your plan is through, and this run is now in Edit in its worktree. Start the work");
    awaitRun(id, RunStagesIT::idle, "the end of the work's first turn");
    assertThat(said(id)).contains("report report_plan: GateRook has the plan. End your turn now");
    assertThat(stageItems(id)).doesNotContain("A separate session of Claude Code reviews the plan");
  }

  @Test
  void withThePlanOffTheBriefStartsTheWorkAndWithBothOffTheRunStartsWorking() {
    String id = start(BRIEF.formatted("high"), ",\"stagesOff\":[\"plan\"]").at("/run/id").asString();
    JsonNode working = awaitRun(id, r -> "implementation".equals(r.at("/pipeline/stage").asString()), "the work");
    assertThat(working.get("mode").asString()).isEqualTo("edit");
    gateRooks(id, "GateRook has the brief, and this run is now in Edit in its worktree. Start the work: list the "
        + "steps you will take");
    awaitRun(id, RunStagesIT::idle, "the end of the work's first turn");
    assertThat(said(id)).contains("report report_brief: GateRook has the brief, and the plan is off for this run.");

    JsonNode straight = start("say Hello.", ",\"stagesOff\":[\"brief\",\"plan\"]").get("run");
    assertThat(straight.get("mode").asString()).isEqualTo("edit");
    assertThat(straight.at("/pipeline/stage").asString()).isEqualTo("implementation");
    assertThat(straight.at("/pipeline/workMode").isNull()).isTrue();
  }

  @Test
  void aRunStartedBeforeStagesHasNoneAndKeepsWorking() {
    String id = start("say Hello.", "").at("/run/id").asString();
    core.jdbc().update("delete from development_run_pipeline where run_id = ?", id);

    JsonNode legacy = run(id);
    assertThat(legacy.get("pipeline").isNull()).isTrue();
    assertThat(legacy.get("state").asString()).isNotEqualTo("changed");
    assertThat(api.expect(409, HttpMethod.PATCH, "/api/development/runs/" + id + "/stages", "{\"stagesOff\":[]}")
        .get("detail").asString()).contains("started before");
  }

  // ── The test plan, next to the work ───────────────────────────────────────────────────────────────────────────

  private static final String TEST_PLAN = "{\"cases\":[{\"case\":\"A refund of 0.005 refunds 0.01\",\"criteria\":[1],"
      + "\"where\":\"local\",\"kind\":\"main\"},{\"case\":\"A refund of 0 stays 0\",\"criteria\":[1],\"where\":"
      + "\"local\",\"kind\":\"edge\"},{\"case\":\"Refunds round the same on the test environment\",\"criteria\":[1],"
      + "\"where\":\"test-environment\",\"kind\":\"main\"}]}";

  /** The run's test plan once its latest result is {@code outcome}: working, queued, limited, ended or done. */
  private static JsonNode awaitTestPlan(String id, String outcome) {
    return stage(awaitRun(id, r -> outcome.equals(stage(r.get("pipeline"), "test-plan").path("outcome").asString()),
        "a test plan " + outcome).get("pipeline"), "test-plan");
  }

  private static JsonNode retry(String id, int status) {
    return api.expect(status, HttpMethod.POST, "/api/development/runs/" + id + "/stages/retry", null);
  }

  @Test
  void aSeparateSessionWritesTheTestPlanNextToTheWorkFromTheBriefAndThePlan() throws Exception {
    nextReview("{\"verdict\":\"no-blockers\"}");
    stageFile("test-plan.json", TEST_PLAN);
    String id = start(BRIEF.formatted("low") + "\n" + PLAN, "").at("/run/id").asString();
    JsonNode written = awaitTestPlan(id, "done");
    assertThat(written.get("state").asString()).as("done while the work goes on").isEqualTo("done");
    assertThat(written.get("summary").asString()).isEqualTo("3 cases · 1 on the test environment");
    assertThat(written.at("/report/cases/1/kind").asString()).isEqualTo("edge");
    assertThat(written.at("/report/cases/2/where").asString()).isEqualTo("test-environment");
    assertThat(written.at("/report/cases/0/criteria/0").asInt()).isOne();
    assertThat(written.get("rounds").asInt()).isOne();
    JsonNode working = run(id);
    assertThat(working.at("/pipeline/stage").asString()).isEqualTo("implementation");
    assertThat(states(working.get("pipeline"))).contains("test-plan:done", "implementation:current");
    assertThat(working.at("/pipeline/done").asInt()).isEqualTo(4);
    assertThat(stageItems(id)).containsSubsequence("Plan reviewed",
        "A separate session of Claude Code writes the test plan", "Test plan written");
    assertThat(items(id, "stage").stream().filter(i -> "Test plan written".equals(i.at("/payload/text").asString()))
        .map(i -> i.at("/payload/stage").asString() + " " + i.at("/payload/tone").asString() + " "
            + i.at("/payload/summary").asString()).toList())
        .containsExactly("test-plan success 3 cases · 1 on the test environment");

    // It ran apart, in Plan only, from the brief and the plan, and its words stay out of the run's conversation.
    Path dir = runDir(id + "-test-plan");
    assertThat(lines(dir.resolve("launches.jsonl")).getFirst().get("argv")).extracting(JsonNode::asString)
        .containsSequence("--permission-mode", "plan");
    String first = content(lines(dir.resolve("stdin.jsonl")).stream()
        .filter(f -> "user".equals(f.path("type").asString())).findFirst().orElseThrow());
    assertThat(first).startsWith("You write the test plan for PAY-311 in a separate session").contains(
        "/ecc:tdd-workflow", "/ecc:e2e-testing", "report_test_plan", "Refunds of half a cent round up",
        "Round half up");
    assertThat(said(id)).doesNotContain("test-plan GateRook");
    assertThat(retry(id, 409).get("detail").asString()).contains("No stage of this run waits");

    api.send(HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/discard", Map.of("confirm",
        working.get("branch").asString()));
    assertThat(dir).as("discard deletes the test plan's folder too").doesNotExist();
  }

  @Test
  void aTestPlanStoppedByTheUsageLimitOrEndedWithoutOneWaitsForTheRetry() throws Exception {
    stageFile("test-plan.limit", "");
    String id = start(BRIEF.formatted("low"), ",\"stagesOff\":[\"plan\"]").at("/run/id").asString();
    JsonNode limited = awaitTestPlan(id, "limited");
    assertThat(limited.get("state").asString()).isEqualTo("current");
    assertThat(limited.get("endedAt").asString()).as("the stage waits until the limit resets")
        .isEqualTo("2030-03-17T17:46:40Z");
    assertThat(limited.get("rounds").asInt()).isOne();
    assertThat(stageItems(id)).contains("Test plan waits: Claude Code reached its usage limit");
    assertThat(run(id).at("/pipeline/stage").asString()).as("the work goes on meanwhile").isEqualTo("implementation");

    // Tried again, the session ends without a test plan; tried once more, it writes one, in a round of its own.
    stageFile("test-plan.limit", null);
    retry(id, 200);
    awaitTestPlan(id, "ended");
    assertThat(stageItems(id)).containsSubsequence("You asked to write the test plan again",
        "The test plan session ended without one");
    stageFile("test-plan.json", TEST_PLAN);
    retry(id, 200);
    JsonNode written = awaitTestPlan(id, "done");
    assertThat(written.get("rounds").asInt()).as("the limited round was tried again").isEqualTo(2);
    assertThat(retry(id, 409).get("detail").asString()).contains("No stage of this run waits");
    api.expect(404, HttpMethod.POST, "/api/development/runs/dr_unknown/stages/retry", null);
  }

  /** Four runs of one account that start on the work, each with a test plan. */
  private static List<String> fourRuns() {
    List<String> ids = new ArrayList<>();
    for (int i = 0; i < 4; i++) {
      ids.add(start("say Hello.", ",\"stagesOff\":[\"brief\",\"plan\"]").at("/run/id").asString());
    }
    return ids;
  }

  @Test
  void anAccountRunsThreeStageSessionsAtOnceAndTheNextStartsWhenOneIsDone() throws Exception {
    SettingStore settings = core.bean(SettingStore.class);
    settings.put("development", JSON.readTree("{\"runsPerAccount\":4}"), null);
    try {
      stageFile("test-plan.hold", "");
      stageFile("test-plan.json", TEST_PLAN);
      List<String> ids = fourRuns();
      for (String id : ids.subList(0, 3)) {
        awaitTestPlan(id, "working");
      }
      JsonNode waits = awaitTestPlan(ids.get(3), "queued");
      assertThat(waits.get("state").asString()).isEqualTo("current");
      assertThat(runDir(ids.get(3) + "-test-plan").resolve("launches.jsonl")).as("nothing started for it yet")
          .doesNotExist();

      stageFile("test-plan.hold", null);
      for (String id : ids) {
        awaitTestPlan(id, "done");
      }
      assertThat(lines(runDir(ids.get(3) + "-test-plan").resolve("launches.jsonl"))).hasSize(1);
    } finally {
      settings.put("development", JSON.readTree("{}"), null);
    }
  }

  @Test
  void aUsageLimitStopsTheSessionsThatWaitForAPlaceOfTheSameAccountToo() throws Exception {
    SettingStore settings = core.bean(SettingStore.class);
    settings.put("development", JSON.readTree("{\"runsPerAccount\":4}"), null);
    try {
      stageFile("test-plan.hold", "");
      List<String> ids = fourRuns();
      awaitTestPlan(ids.get(3), "queued");
      stageFile("test-plan.limit", "");
      stageFile("test-plan.hold", null);
      for (String id : ids) {
        awaitTestPlan(id, "limited");
      }
      assertThat(runDir(ids.get(3) + "-test-plan").resolve("launches.jsonl")).as("the one that waited never started")
          .doesNotExist();
      assertThat(stageItems(ids.get(3))).contains("Test plan waits: Claude Code reached its usage limit");

      stageFile("test-plan.limit", null);
      stageFile("test-plan.json", TEST_PLAN);
      retry(ids.get(3), 200);
      assertThat(awaitTestPlan(ids.get(3), "done").get("rounds").asInt()).isOne();
    } finally {
      settings.put("development", JSON.readTree("{}"), null);
    }
  }

  @Test
  void aReviewStoppedByTheUsageLimitWaitsForThePersonWhoTriesAgainOrSwitchesTheAgent() throws Exception {
    nextReview("{\"verdict\":\"no-blockers\"}");
    stageFile("plan-review.limit", "");
    String id = start(BRIEF.formatted("low") + "\n" + PLAN, ",\"stagesOff\":[\"test-plan\"]").at("/run/id")
        .asString();
    JsonNode waits = awaitRun(id, r -> "limit".equals(r.at("/pipeline/waiting").asString()) && idle(r),
        "the review at the usage limit");
    assertThat(waits.at("/pipeline/stage").asString()).isEqualTo("plan-review");
    JsonNode review = stage(waits.get("pipeline"), "plan-review");
    assertThat(review.get("outcome").asString()).isEqualTo("limited");
    assertThat(review.get("endedAt").asString()).isEqualTo("2030-03-17T17:46:40Z");
    assertThat(stageItems(id)).contains("Plan review waits: Claude Code reached its usage limit");
    assertThat(api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/plan/approve", null).get("detail")
        .asString()).contains("doesn't wait for your approval");

    // Tried again once the limit is gone, the review goes on in the round it stopped in.
    stageFile("plan-review.limit", null);
    assertThat(retry(id, 200).at("/pipeline/waiting").isNull()).isTrue();
    JsonNode working = awaitRun(id, r -> "implementation".equals(r.at("/pipeline/stage").asString()), "the work");
    assertThat(stage(working.get("pipeline"), "plan-review").get("rounds").asInt()).isOne();
    assertThat(stageItems(id)).containsSubsequence("Plan review waits: Claude Code reached its usage limit",
        "You asked to review the plan again", "Plan reviewed");

    // Switching the agent instead starts the review again with the account chosen, in one step.
    stageFile("plan-review.limit", "");
    String other = start(BRIEF.formatted("low") + "\n" + PLAN, ",\"stagesOff\":[\"test-plan\"]").at("/run/id")
        .asString();
    JsonNode limited = awaitRun(other, r -> "limit".equals(r.at("/pipeline/waiting").asString()) && idle(r),
        "the second review at the usage limit");
    stageFile("plan-review.limit", null);
    String account = api.expect(201, HttpMethod.POST, "/api/development/agents/claude-code/accounts",
        "{\"name\":\"Stage account\"}").get("id").asString();
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + other + "/switch-agent", JSON.createObjectNode()
        .put("agent", "claude-code").put("accountId", account).put("fromAgent", "claude-code")
        .put("fromAccountId", limited.get("accountId").asString()).put("version", limited.get("version").asLong())
        .toString());
    JsonNode switched = awaitRun(other, r -> "implementation".equals(r.at("/pipeline/stage").asString()),
        "the work after the switch");
    assertThat(switched.get("accountId").asString()).isEqualTo(account);
    assertThat(stageItems(other).stream().filter("A separate session of Claude Code reviews the plan"::equals))
        .hasSize(2);
  }
}
