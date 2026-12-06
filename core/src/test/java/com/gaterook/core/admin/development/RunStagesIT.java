package com.gaterook.core.admin.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.development.internal.git.TestRepos;
import com.gaterook.core.development.internal.session.FakeClaude;
import com.gaterook.core.platform.FileGrants;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.TestGateway;
import com.gaterook.testfixtures.TestCore;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Set;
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

  /** Whatever a test left running stops, and a run it left ready is discarded, so the account has room again. */
  @AfterEach
  void endWhatATestLeft() {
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
}
