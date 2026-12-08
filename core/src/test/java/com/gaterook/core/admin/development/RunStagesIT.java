package com.gaterook.core.admin.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.development.RunService;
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
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermission;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.MissingNode;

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
  private static Path repo;
  private static TestCore core;
  private static AdminMvc api;
  private static TrackerServer jira;
  private static String connection;

  @BeforeAll
  static void start() throws Exception {
    base = Files.createTempDirectory("gw-run-stages-it-").toRealPath();
    Path userHome = Files.createDirectories(base.resolve("user"));
    repo = TestRepos.init(Files.createDirectories(userHome.resolve("code/shop")));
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
    open(TestGateway.newHome("run-stages"));
    connection = api.expect(201, HttpMethod.POST, "/api/development/connections", "{\"kind\":\"jira\",\"name\":"
        + "\"work-jira\",\"baseUrl\":\"" + jira.address() + "\",\"fields\":{\"token\":\"jira-pat-0d1e2f3a4b5c\"}}")
        .get("id").asString();
    String token = core.bean(FileGrants.class).grant(repo, FileGrants.Purpose.PROJECT_FOLDER);
    api.expect(200, HttpMethod.PUT, "/api/development/connections/" + connection + "/scopes",
        "{\"scope\":\"PAY\",\"folderToken\":\"" + token + "\",\"baseBranch\":\"main\"}");
  }

  private static void open(Path home) throws IOException {
    Path bin = base.resolve("bin");
    core = TestCore.reopen(home, "--gateway.development.user-home=" + base.resolve("user"),
        "--gateway.development.restart-window=0s",
        "--gateway.development.test-program.claude-code=" + FakeClaude.install(bin),
        "--gateway.development.test-program.gh=" + fakeGh(bin), "--gateway.development.close-poll=0s");
    api = new AdminMvc(core.context(), core.bean(LocalListener.class).port());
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
    for (String stage : List.of("plan-review", "test-plan", "tests", "code-review", "security", "environment",
        "retro")) {
      for (String kind : List.of(".json", ".hold", ".limit", ".write")) {
        stageFile(stage + kind, null);
      }
    }
    for (String gh : List.of("gh-pr.json", "gh-checks.json", "gh-create.fail", "gh-read.fail")) {
      stageFile(gh, null);
    }
  }

  /**
   * A gh that records its arguments and opens pull request 42 of the repository it is given, unless
   * {@code gh-create.fail} is next to it. It reads a pull request from {@code gh-pr.json} ({@code pr view}, and
   * {@code pr list} of its branch; none without the file) and the check runs of a commit from {@code gh-checks.json};
   * with {@code gh-read.fail} next to it, it reads nothing, as a gh signed out.
   */
  private static Path fakeGh(Path bin) throws IOException {
    Path program = Files.createDirectories(bin).resolve("gh");
    Files.writeString(program, """
        #!/bin/sh
        here=$(dirname "$0")
        printf '%s\\n' "$@" > "$here/gh-args.txt"
        if [ "$1 $2" != "pr create" ] && [ -f "$here/gh-read.fail" ]; then
          echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4
        fi
        case "$1 $2" in
          "pr create") if [ -f "$here/gh-create.fail" ]; then echo "GraphQL: refused" >&2; exit 1; fi;;
          "pr view") if [ -f "$here/gh-pr.json" ]; then cat "$here/gh-pr.json"; exit 0; fi
            echo "no pull requests found" >&2; exit 1;;
          "pr list") if [ -f "$here/gh-pr.json" ]; then printf '['; cat "$here/gh-pr.json"; printf ']'
            else printf '[]'; fi; exit 0;;
        esac
        if [ "$1" = api ]; then
          case "$3" in
            *check-runs*) if [ -f "$here/gh-checks.json" ]; then cat "$here/gh-checks.json"
              else printf '{"check_runs":[]}'; fi;;
            *) printf '{"statuses":[]}';;
          esac
          exit 0
        fi
        for a in "$@"; do case "$a" in --repo=*) echo "https://${a#--repo=}/pull/42";; esac; done
        """);
    Files.setPosixFilePermissions(program, PosixFilePermissions.fromString("rwx------"));
    return program;
  }

  /** origin of the project: {@code url} as runs see it, while pushes go to a new bare repository here. */
  private static Path origin(String url) throws Exception {
    Path bare = Files.createTempDirectory(base, "origin-").resolve("shop.git");
    TestRepos.git(base, "init", "-q", "--bare", bare.toString());
    TestRepos.git(repo, "remote", "add", "origin", url);
    TestRepos.git(repo, "config", "remote.origin.pushurl", bare.toString());
    return bare;
  }

  private static void noOrigin() throws Exception {
    TestRepos.GIT.run(repo, "remote", "remove", "origin");
  }

  private static JsonNode start(String message, String extra) {
    return start(message, "edit", extra);
  }

  /** A run started in {@code mode} for the work. */
  private static JsonNode start(String message, String mode, String extra) {
    JsonNode p = api.expect(200, HttpMethod.POST, "/api/development/runs/preview", "{\"connection\":\"" + connection
        + "\",\"key\":\"PAY-311\",\"agent\":\"claude-code\"}");
    return api.expect(201, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + p.get("previewId")
        .asString() + "\",\"message\":" + JSON.writeValueAsString(message) + ",\"mode\":\"" + mode + "\"" + extra
        + "}");
  }

  private static JsonNode run(String id) {
    return api.ok("/api/development/runs/" + id);
  }

  @Test
  void implementerRunsARequiredCheckWithItsOwnLiveTicketGrant() throws Exception {
    String id = start("say hello", "edit", ",\"workProfile\":\"quick\"").at("/run/id").asString();
    JsonNode idle = awaitRun(id, r -> waits(r, "work"), "implementation");
    Files.writeString(Path.of(idle.get("worktree").asString()).resolve("guide.md"), "[Project](README.md)\n");
    Tickets agent = Tickets.of(runDir(id));
    JsonNode view = agent.tool("get_verification", "{}");
    var request = JSON.createObjectNode().put("tree", view.path("tree").asString())
        .put("criterion", view.at("/requiredCriteria/0").asString()).put("repository", view.at("/repositories/0/id").asString())
        .put("phase", "check").put("recipe", "markdown-links").put("selector", "guide.md");
    assertThat(agent.refusal("run_task_check", request.deepCopy().put("recipe", "manual-content").toString()))
        .contains("human inspection");
    assertThat(agent.refusal("run_task_check", request.deepCopy().put("tree", "stale").toString())).contains("snapshot");
    assertThat(agent.refusal("run_task_check", request.deepCopy().put("repository", "another").toString())).contains("snapshot");
    assertThat(agent.tool("run_task_check", request.toString()).path("outcome").asString()).isEqualTo("passed");
    say(id, WORK);
    awaitRun(id, r -> "hand-off".equals(r.at("/pipeline/stage").asString()), "automatic hand-off");
    assertThat(agent.refusal("run_task_check", request.toString())).contains("during implementation");
  }

  @Test
  void quickFixChecksTheActualLinkAndStatusDoesNotReopenImplementation() throws IOException {
    String root = "/api/development/runs";
    JsonNode preview = api.expect(200, HttpMethod.POST, root + "/preview", Map.of("connection", connection,
        "key", "PAY-311", "agent", "claude-code", "workProfile", "quick"));
    assertThat(preview.at("/workPolicy/reviewers")).isEmpty();
    JsonNode started = api.expect(201, HttpMethod.POST, root, Map.of("previewId", preview.path("previewId").asString(),
        "mode", "edit", "workProfile", "quick", "message", "say Hello."));
    String id = started.at("/run/id").asString();
    Path tree = Path.of(awaitRun(id, r -> waits(r, "work"), "the work's first turn").get("worktree").asString());
    Files.writeString(tree.resolve("note.md"), "[Project](README.md)\n");
    say(id, WORK);
    JsonNode ready = awaitRun(id, r -> idle(r) && waits(r, "verification"), "the executable check");
    String url = root + "/" + id;
    say(id, "What is the status?");
    assertThat(run(id).at("/pipeline/round")).isEqualTo(ready.at("/pipeline/round"));
    assertThat(run(id).at("/pipeline/waiting").asString()).isEqualTo("verification");
    JsonNode available = api.ok(url + "/verification");
    String snapshot = available.path("tree").asString();
    JsonNode prepared = api.expect(200, HttpMethod.POST, url + "/verification/prepare", Map.of("tree", snapshot,
        "repository", available.at("/repositories/0/id").asString(), "criterion", available.at("/criteria/0").asString(),
        "recipe", "markdown-links", "selector", "note.md", "phase", "check"));
    JsonNode running = api.expect(200, HttpMethod.POST, url + "/verification/" + prepared.path("id").asString() + "/execute",
        Map.of("tree", snapshot, "background", true));
    assertThat(running.path("outcome").asString()).isEqualTo("running");
    awaitStage(id, "hand-off");
    assertThat(api.ok(url + "/verification").at("/checks/0/passed").asInt()).isEqualTo(1);
    assertThat(stageItems(id)).doesNotContain("Back to Implementation with your message");
    assertThat(runDir(id + "-code-review")).doesNotExist();
    api.expect(409, HttpMethod.POST, url + "/stages/request-changes",
        Map.of("stage", "checks", "round", 1, "text", "Change the link."));
    api.expect(200, HttpMethod.POST, url + "/stages/request-changes",
        Map.of("stage", "hand-off", "round", 1, "text", "Update the link label."));
    awaitStage(id, "implementation");
  }

  @Test
  void stoppedLegacyWorkCanBeVerifiedWithItsUntrackedChangesAndOriginalStageReport() throws Exception {
    String id = startWorking("say Hello.", "test-plan");
    JsonNode first = awaitRun(id, RunStagesIT::idle, "the first legacy turn");
    String route = "/api/development/runs/" + id;
    Path repo = Path.of(first.path("worktree").asString());
    Files.writeString(repo.resolve("untracked-note.md"), "[Project](README.md)\n");
    JsonNode target = api.ok(route + "/verification");
    assertThat(target.path("workProfile").asString()).isEqualTo("legacy");
    var request = Map.of("tree", target.path("tree").asString(), "repository", target.at("/repositories/0/id").asString(),
        "criterion", target.at("/criteria/0").asString(), "recipe", "markdown-links", "selector", "untracked-note.md",
        "phase", "check");
    api.expect(409, HttpMethod.POST, route + "/verification/prepare", request);
    JsonNode stopped = api.expect(200, HttpMethod.POST, route + "/stop", null);
    var check = api.expect(200, HttpMethod.POST, route + "/verification/prepare", request);
    var result = api.expect(200, HttpMethod.POST, route + "/verification/" + check.path("id").asString() + "/execute",
        Map.of("tree", target.path("tree").asString()));
    assertThat(result.path("outcome").asString()).isEqualTo("passed");
    assertThat(run(id).path("state").asString()).isEqualTo("stopped");
    assertThat(run(id).path("pipeline")).isEqualTo(stopped.path("pipeline"));
    assertThat(Files.readString(repo.resolve("untracked-note.md"))).isEqualTo("[Project](README.md)\n");
  }

  @Test
  @org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable(named = "GATEROOK_TEST_PROFILE_EXECUTOR", matches = "true")
  void standardRunsTheTargetedRegressionAndOneCodeReviewer() throws Exception {
    checksPass();
    String id = start(BRIEF.formatted("low") + "\n" + PLAN, ",\"workProfile\":\"standard\"").at("/run/id").asString();
    Path repo = Path.of(awaitRun(id, r -> waits(r, "work") && idle(r), "the approved plan").path("worktree").asString());
    Files.writeString(repo.resolve("round.cjs"), "exports.cents=x=>Math.round(x*100);");
    writeRoundingTest(repo);
    say(id, WORK);
    awaitRun(id, r -> waits(r, "verification") && idle(r), "the targeted regression");
    assertThat(verifyRounding(id, "check").path("outcome").asString()).isEqualTo("passed");
    awaitStage(id, "hand-off");
    assertThat(runDir(id + "-code-review")).exists();
    assertThat(runDir(id + "-security")).doesNotExist();
    assertThat(runDir(id + "-tests")).doesNotExist();
  }

  @Test
  @org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable(named = "GATEROOK_TEST_PROFILE_EXECUTOR", matches = "true")
  void tddPassesTheSameTestOnTheImplementedBehaviorBeforeHandOff() throws Exception {
    nextReview("{\"verdict\":\"no-blockers\"}");
    checksPass();
    stageFile("test-plan.json", """
        {"cases":[{"case":"Half cents round up","criteria":[1],"kind":"main","where":"local",
        "expected":"A half cent becomes a cent","procedure":"node --test round.test.cjs",
        "recipe":"node-test","selector":"round.test.cjs","testFile":"round.test.cjs","expectedFailure":"round half cents"},
        {"case":"Rounding from the caller","criteria":[1],"kind":"edge","where":"local",
        "expected":"A half cent becomes a cent","procedure":"Run the same rounding assertion",
        "recipe":"node-test","selector":"round.test.cjs","testFile":"round.test.cjs","expectedFailure":"round half cents"},
        {"case":"Zero stays zero","criteria":[1],"kind":"edge","where":"local","method":"check",
        "expected":"Zero cents","procedure":"Run the zero regression","recipe":"node-test","selector":"zero.test.cjs"}]}""");
    String id = start(BRIEF.formatted("low") + "\n" + PLAN, ",\"workProfile\":\"tdd\"").at("/run/id").asString();
    Path repo = Path.of(awaitRun(id, r -> waits(r, "red") && idle(r), "the first TDD slice").path("worktree").asString());
    String route = "/api/development/runs/" + id + "/verification";
    JsonNode target = api.ok(route);
    assertThat(target.path("criteria")).hasSize(2);
    assertThat(target.path("plannedChecks")).hasSize(2);
    assertThat(target.at("/plannedChecks/0/label").asString()).isEqualTo("Half cents round up");
    assertThat(target.at("/plannedChecks/1/method").asString()).isEqualTo("check");
    api.expect(422, HttpMethod.POST, route + "/prepare", Map.of("tree", target.path("tree").asString(),
        "repository", target.at("/repositories/0/id").asString(), "criterion", target.at("/criteria/1").asString(),
        "recipe", "node-test", "selector", "round.test.cjs", "phase", "check"));
    assertThat(verifyRounding(id, "baseline").path("outcome").asString()).isEqualTo("baseline-captured");
    writeRoundingTest(repo);
    var red = verifyRounding(id, "red");
    assertThat(red.path("outcome").asString()).as(red.path("diagnostic").asString()).isEqualTo("expected-red");
    assertThat(red.path("reconstructed").asBoolean()).isFalse();
    Files.writeString(repo.resolve("round.cjs"), "exports.cents=x=>Math.round(x*100);");
    Files.writeString(repo.resolve("zero.test.cjs"), """
        const test = require('node:test'), assert = require('node:assert/strict');
        test('zero cents', () => assert.equal(require('./round.cjs').cents(0), 0));
        """);
    var green = verifyRounding(id, "green");
    assertThat(green.path("outcome").asString()).as(green.path("diagnostic").asString()).isEqualTo("passed");
    assertThat(green.path("assertionCase")).isEqualTo(red.path("assertionCase"));
    awaitRun(id, RunStagesIT::idle, "the authorized implementation turn");
    say(id, WORK);
    awaitRun(id, r -> waits(r, "verification") && idle(r), "the independent zero regression");
    target = api.ok(route);
    var finalCheck = api.expect(200, HttpMethod.POST, route + "/prepare", Map.of("tree", target.path("tree").asString(),
        "repository", target.at("/repositories/0/id").asString(), "criterion", target.at("/criteria/1").asString(),
        "recipe", "node-test", "selector", "zero.test.cjs", "phase", "check"));
    var result = api.expect(200, HttpMethod.POST, route + "/" + finalCheck.path("id").asString() + "/execute",
        Map.of("tree", target.path("tree").asString()));
    assertThat(result.path("outcome").asString()).isEqualTo("passed");
    awaitStage(id, "hand-off");
    assertThat(runDir(id + "-code-review")).exists();
  }

  private static void writeRoundingTest(Path repo) throws IOException {
    Files.writeString(repo.resolve("round.test.cjs"), """
        const test = require('node:test'), assert = require('node:assert/strict');
        const cents = require('node:fs').existsSync(__dirname + '/round.cjs') ? require('./round.cjs').cents : () => 0;
        test('rounds half a cent', () => assert.equal(cents(0.005), 1, 'round half cents'));
        """);
  }

  private static JsonNode verifyRounding(String id, String phase) {
    String route = "/api/development/runs/" + id + "/verification";
    var target = api.ok(route);
    var request = new java.util.HashMap<String, String>();
    request.put("tree", target.path("tree").asString());
    request.put("repository", target.at("/repositories/0/id").asString());
    request.put("criterion", target.at("/criteria/0").asString());
    request.put("recipe", "node-test");
    request.put("selector", "round.test.cjs");
    request.put("phase", phase);
    if (!phase.equals("check")) {
      request.put("testFile", "round.test.cjs");
      request.put("expectedFailure", "round half cents");
    }
    var check = api.expect(200, HttpMethod.POST, route + "/prepare", request);
    return api.expect(200, HttpMethod.POST, route + "/" + check.path("id").asString() + "/execute",
        Map.of("tree", request.get("tree")));
  }

  /** How many runs wait for the person, as the sidebar's counter on Tasks says. */
  private static int attention() {
    return api.ok("/api/development/summary").get("attention").asInt();
  }

  /** The keys of the tasks the sidebar lists under Tasks. */
  private static List<String> sidebarTasks() {
    return api.ok("/api/development/summary").get("activeTasks").valueStream().map(t -> t.get("key").asString())
        .toList();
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
    // The stage under way, the work itself and the person's decision on it stay; the others ahead can change.
    assertThat(stage(pipeline, "brief").get("changeable").asBoolean()).isFalse();
    assertThat(stage(pipeline, "implementation").get("changeable").asBoolean()).isFalse();
    assertThat(stage(pipeline, "hand-off").get("changeable").asBoolean()).isFalse();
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
    assertThat(api.expect(422, HttpMethod.PATCH, route, "{\"stagesOff\":[\"hand-off\"]}").get("detail")
        .asString()).contains("Hand off");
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
    assertThat(api.expect(422, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + previewId
        + "\",\"stagesOff\":[\"close\",\"hand-off\"]}").get("detail").asString()).contains("Hand off");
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
  void aQuickWorkReportWaitsForObservedVerificationWithoutLaunchingReviewers() throws Exception {
    JsonNode preview = api.expect(200, HttpMethod.POST, "/api/development/runs/preview", Map.of(
        "connection", connection, "key", "PAY-311", "agent", "claude-code", "workProfile", "quick"));
    assertThat(preview.at("/workPolicy/reviewers").isEmpty()).isTrue();
    assertThat(preview.at("/workPolicy/stages").toString()).doesNotContain("test-plan", "plan-review");
    String previewId = preview.path("previewId").asString();
    api.expect(422, HttpMethod.POST, "/api/development/runs", Map.of("previewId", previewId, "workProfile", "quick",
        "stagesOff", List.of("checks")));
    String id = api.expect(201, HttpMethod.POST, "/api/development/runs", Map.of("previewId", previewId,
        "workProfile", "quick", "message", WORK)).at("/run/id").asString();
    JsonNode run = awaitRun(id, r -> waits(r, "verification") && idle(r), "the executor verification");
    assertThat(run.at("/pipeline/workPolicy/version").asInt()).isOne();
    assertThat(run.at("/pipeline/workPolicy/workProfile").asString()).isEqualTo("quick");
    assertThat(run.at("/pipeline/stage").asString()).isEqualTo("checks");
    for (String role : CHECKS) assertThat(runDir(id + "-" + role)).doesNotExist();
    String route = "/api/development/runs/" + id;
    api.expect(409, HttpMethod.POST, route + "/stages/skip-verification", Map.of("stage", "checks", "round", 1, "tree", "stale"));
    api.expect(409, HttpMethod.PATCH, route + "/stages", Map.of("stage", "implementation", "round", 1, "stagesOff", List.of()));
    core.jdbc().update("update development_run_pipeline set work_profile = 'tdd' where run_id = ?", id);
    assertThat(run(id).path("state").asString()).isEqualTo("changed");
    core.jdbc().update("update development_run_pipeline set work_profile = 'quick' where run_id = ?", id);
    core.jdbc().update("delete from development_run_pipeline where run_id = ?", id);
    assertThat(run(id).path("state").asString()).isEqualTo("changed");
    api.expect(409, HttpMethod.GET, route + "/handoff/plan", null);
  }

  @Test
  void quickReassessesTheActualChangeWithoutWideningPermissions() throws Exception {
    String id = start("say hello", "ask", ",\"workProfile\":\"quick\"").at("/run/id").asString();
    awaitRun(id, RunStagesIT::idle, "the editable task");
    Path path = Path.of(run(id).path("worktree").asString());
    Files.writeString(path.resolve("permissions.txt"), "Changed access policy");
    say(id, WORK);
    JsonNode blocked = awaitRun(id, r -> waits(r, "profile"), "scope reassessment");
    assertThat(blocked.path("mode").asString()).isEqualTo("ask");
    String route = "/api/development/runs/" + id + "/stages/profile";
    api.expect(409, HttpMethod.POST, route, Map.of("workProfile", "standard", "round", 2));
    JsonNode upgraded = api.expect(200, HttpMethod.POST, route, Map.of("workProfile", "standard", "round", 1));
    assertThat(upgraded.at("/pipeline/workPolicy/reviewers").toString()).contains("code-review", "security");
    assertThat(upgraded.at("/pipeline/workMode").asString()).isEqualTo("ask");
  }

  @Test
  void theTddImplementationWaitsForAnExecutablePlanAndTheExpectedRed() throws Exception {
    nextReview("{\"verdict\":\"no-blockers\"}");
    stageFile("test-plan.hold", "");
    stageFile("test-plan.json", """
        {"cases":[{"case":"Half cents round up","criteria":[1],"kind":"main","where":"local",
        "expected":"0.005 rounds to 0.01","procedure":"mvn -Dtest=RefundTest test"}]}""");
    String id = start(BRIEF.formatted("low") + "\n" + PLAN, ",\"workProfile\":\"tdd\"").at("/run/id").asString();
    JsonNode planning = awaitStage(id, "test-plan");
    assertThat(planning.path("mode").asString()).isEqualTo("plan");
    assertThat(stage(planning.path("pipeline"), "implementation").path("state").asString()).isEqualTo("pending");
    stageFile("test-plan.hold", null);
    JsonNode red = awaitRun(id, r -> waits(r, "red") && idle(r), "the first test to reproduce the behavior");
    assertThat(red.at("/pipeline/stage").asString()).isEqualTo("implementation");
    assertThat(stage(red.path("pipeline"), "test-plan").at("/report/cases/0/id").asString()).startsWith("check-");
    say(id, WORK);
    awaitRun(id, RunStagesIT::idle, "the refused premature work report");
    assertThat(run(id).at("/pipeline/stage").asString()).isEqualTo("implementation");
    assertThat(runDir(id + "-tests")).doesNotExist();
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
  void stoppingAndContinuingThePrimaryStageResumesTheSameConversation() throws Exception {
    String id = startWorking("agentwait Check the rounding", "test-plan");
    String route = "/api/development/runs/" + id;
    awaitItem(id, "tool", i -> "agent".equals(i.at("/payload/kind").asString()));
    long pid = lines(runDir(id).resolve("launches.jsonl")).getLast().get("pid").asLong();
    assertThat(api.expect(200, HttpMethod.POST, route + "/stop", null).get("state").asString()).isEqualTo("stopped");
    assertThat(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false)).isFalse();
    assertThat(items(id, "tool").stream().filter(i -> "agent".equals(i.at("/payload/kind").asString())))
        .extracting(i -> i.at("/payload/status").asString()).containsExactly("stopped");
    assertThat(run(id).at("/pipeline/stage").asString()).isEqualTo("implementation");
    api.expect(200, HttpMethod.POST, route + "/resume?continueStage=true", null);
    gateRooks(id, "Continue the Implementation stage");
    assertThat(lines(runDir(id).resolve("launches.jsonl")).getLast().get("argv")).extracting(JsonNode::asString)
        .contains("--resume");
    api.expect(409, HttpMethod.POST, route + "/resume?continueStage=true", null);
  }

  @Test
  void continuingAfterRestartResumesImplementationWhileTheTestPlanCanBeRetriedSeparately() throws Exception {
    String id = startWorking("wait");
    awaitItem(id, "text", i -> "waiting".equals(i.at("/payload/text").asString()));
    awaitTestPlan(id, "ended");

    Path home = core.home();
    core.close();
    open(home);
    assertThat(run(id).get("state").asString()).isEqualTo("interrupted");
    String route = "/api/development/runs/" + id;
    api.expect(200, HttpMethod.POST, route + "/resume?continueStage=true", null);
    gateRooks(id, "Continue the Implementation stage");

    stageFile("test-plan.json", TEST_PLAN);
    retry(id, 200);
    awaitTestPlan(id, "done");
    awaitRun(id, r -> waits(r, "work"), "the implementation turn to finish");
    assertThat(sent(runDir(id))).hasSize(2).last().asString().contains("Continue the Implementation stage");
    assertThat(lines(runDir(id).resolve("launches.jsonl")).getLast().get("argv")).extracting(JsonNode::asString)
        .contains("--resume");
    api.expect(409, HttpMethod.POST, route + "/resume?continueStage=true", null);
  }

  @Test
  void stopEndsEveryCheckProcessAndContinueRunsTheUnfinishedChecksInTheSameRound() throws Exception {
    List<String> roles = List.of("tests", "code-review", "security");
    for (String role : roles) stageFile(role + ".hold", "");
    checksPass();
    String id = startWorking(WORK, "test-plan");
    String route = "/api/development/runs/" + id;
    List<Long> pids = new ArrayList<>();
    for (String role : roles) {
      Path folder = runDir(id + "-" + role);
      awaitRun(id, r -> Files.exists(folder.resolve("stdin.jsonl")), "the " + role + " process");
      sentAtLeast(folder, 1);
      pids.add(lines(folder.resolve("launches.jsonl")).getFirst().get("pid").asLong());
    }
    Tickets oldTickets = Tickets.of(runDir(id + "-tests"));
    api.expect(200, HttpMethod.POST, route + "/stop", null);
    for (long pid : pids) assertThat(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false)).isFalse();
    assertThat(oldTickets.post("tools/list", null).statusCode()).isEqualTo(401);
    for (String role : roles) stageFile(role + ".hold", null);
    assertThat(run(id).at("/pipeline/stage").asString()).isEqualTo("checks");
    api.expect(200, HttpMethod.POST, route + "/resume?continueStage=true", null);
    JsonNode done = awaitStage(id, "hand-off");
    assertThat(done.at("/pipeline/round").asInt()).isOne();
    for (String role : roles) assertThat(outcome(done, "checks", 1, role)).isEqualTo("done");
    assertThat(toldAgent(id, "Continue the")).isEmpty();
  }

  /** An idle run whose stages wait for {@code what} from the person. */
  private static boolean waits(JsonNode run, String what) {
    return what.equals(run.at("/pipeline/waiting").asString()) && idle(run);
  }

  /**
   * The work goes on: nothing waits, or only the report of the work, once a turn of the test program, which reports
   * nothing unasked, has ended.
   */
  private static boolean workGoesOn(JsonNode run) {
    JsonNode waiting = run.at("/pipeline/waiting");
    return waiting.isNull() || "work".equals(waiting.asString());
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
    assertThat(workGoesOn(working)).isTrue();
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
    assertThat(attention()).as("the plan waits for the person").isOne();
    String route = "/api/development/runs/" + id;
    api.expect(200, HttpMethod.POST, route + "/stop", null);
    api.expect(200, HttpMethod.POST, route + "/resume?continueStage=true", null);
    awaitRun(id, r -> waits(r, "approval"), "continued at the existing plan approval");
    assertThat(toldAgent(id, "Continue the")).isEmpty();

    // The person picks the mode for the work; the agent goes on in Plan only until the plan is through.
    JsonNode chosen = api.expect(200, HttpMethod.PATCH, "/api/development/runs/" + id, "{\"mode\":\"ask\"}");
    assertThat(chosen.get("mode").asString()).isEqualTo("plan");
    assertThat(chosen.at("/pipeline/workMode").asString()).isEqualTo("ask");
    assertThat(awaitItem(id, "notice", i -> i.at("/payload/text").asString().startsWith("Mode for the work"))
        .at("/payload/text").asString()).isEqualTo("Mode for the work: Ask me. The agent plans in Plan only until the "
            + "plan is through, then works this way.");

    // The approval names the plan the person read: one the agent revised since isn't theirs to approve unread.
    String approve = "/api/development/runs/" + id + "/plan/approve";
    assertThat(api.expect(409, HttpMethod.POST, approve, "{\"plan\":2}").get("title").asString())
        .isEqualTo("Plan changed");
    api.expect(422, HttpMethod.POST, approve, null);
    JsonNode approved = api.expect(200, HttpMethod.POST, approve, "{\"plan\":1}");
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
    assertThat(api.expect(409, HttpMethod.POST, approve, "{\"plan\":1}").get("detail").asString())
        .contains("doesn't wait for your approval");
  }

  @Test
  void withTheBriefOffTheReviewedPlanWaitsForThePersonAndARevisedBriefNeverLowersTheRisk() throws Exception {
    nextReview("{\"verdict\":\"no-blockers\"}");
    // Nobody judged the risk, so the plan waits as one of medium risk does.
    String id = start(PLAN, ",\"stagesOff\":[\"brief\"]").at("/run/id").asString();
    JsonNode waiting = awaitRun(id, r -> "approval".equals(r.at("/pipeline/waiting").asString()) && idle(r),
        "the person's approval of a plan of unknown risk");
    assertThat(waiting.at("/pipeline/risk").isNull()).isTrue();
    assertThat(waiting.at("/pipeline/stage").asString()).isEqualTo("plan-review");
    assertThat(waiting.get("mode").asString()).isEqualTo("plan");
    assertThat(stage(waiting.get("pipeline"), "plan-review").get("summary").asString()).isEqualTo("No blockers");

    // A brief the agent revises while it plans may raise the risk, never lower it below what the person saw.
    String other = start(BRIEF.formatted("medium") + "\n" + BRIEF.formatted("low") + "\n" + PLAN, "").at("/run/id")
        .asString();
    JsonNode kept = awaitRun(other, r -> "approval".equals(r.at("/pipeline/waiting").asString()) && idle(r),
        "the person's approval of a plan that stayed of medium risk");
    assertThat(kept.at("/pipeline/risk").asString()).isEqualTo("medium");
    assertThat(said(other)).contains("report report_brief: error: The brief before had medium risk, and a revised "
        + "brief can't lower it. Report it again with medium risk or higher, and say in riskReason what changed.");
    assertThat(stage(kept.get("pipeline"), "brief").get("rounds").asInt()).as("the refused brief isn't kept").isOne();
  }

  @Test
  void skippingTheRunningReviewStartsOnlyTheDisplayedPlanAndRetiresItsReviewer() throws Exception {
    stageFile("plan-review.hold", "");
    String question = "Should historical refunds appear in a later report?";
    String brief = BRIEF.formatted("high").replace("}", ",\"questions\":[\"" + question + "\"]}");
    String revised = "Should the follow-up include archived invoices too?";
    String id = start(brief + "\n" + brief.replace(question, revised) + "\n" + PLAN, "ask",
        ",\"stagesOff\":[\"test-plan\"]").at("/run/id").asString();
    Path folder = runDir(id + "-plan-review");
    awaitRun(id, r -> idle(r) && Files.exists(folder.resolve("stdin.jsonl")), "the separate plan reviewer");
    Tickets tickets = Tickets.of(folder);
    assertThat(tickets.tools()).contains("report_plan_review").doesNotContain("run_task_check", "get_verification");
    assertThat(items(id, "stage").stream().filter(i -> "Brief written".equals(i.at("/payload/text").asString())))
        .extracting(i -> i.at("/payload/questions/0").asString()).containsExactly(question, revised);
    assertThat(stage(run(id).get("pipeline"), "brief").get("parts"))
        .extracting(part -> part.at("/report/questions/0").asString()).containsExactly(question, revised);
    String skip = "/api/development/runs/" + id + "/stages/skip-plan-review";
    api.expect(422, HttpMethod.POST, skip, Map.of("planRound", 1, "mode", "bypass"));
    api.expect(422, HttpMethod.POST, skip, Map.of("planRound", 1));
    api.expect(409, HttpMethod.POST, skip, Map.of("planRound", 2, "afterBlockers", false));
    assertThat(run(id).get("mode").asString()).isEqualTo("plan");
    JsonNode working = api.expect(200, HttpMethod.POST, skip, Map.of("planRound", 1, "afterBlockers", false));
    assertThat(working.at("/pipeline/stage").asString()).isEqualTo("implementation");
    assertThat(working.get("mode").asString()).isEqualTo("ask");
    JsonNode review = stage(working.get("pipeline"), "plan-review");
    assertThat(review.path("outcome").asString()).isEqualTo("skipped");
    assertThat(review.get("report").isNull()).isTrue();
    assertThat(tickets.post("tools/list", null).statusCode()).isEqualTo(401);
    assertThat(stageItems(id)).containsOnlyOnce("You skipped the plan review").doesNotContain("Plan reviewed");
    api.expect(409, HttpMethod.POST, skip, Map.of("planRound", 1, "afterBlockers", false));
    gateRooks(id, "The person approved your plan, and this run is now in Ask me. Start the work");
  }

  @Test
  void startingImplementationAfterBlockersKeepsTheReportAndSupersedesTheRevision() throws Exception {
    nextReview("{\"verdict\":\"blockers\",\"blockers\":[\"Refund totals need a rollback\"]}");
    String id = start(BRIEF.formatted("low") + "\n" + PLAN, ",\"stagesOff\":[\"test-plan\"]").at("/run/id").asString();
    awaitRun(id, r -> waits(r, "plan"), "the blocker revision");
    String skip = "/api/development/runs/" + id + "/stages/skip-plan-review";
    api.expect(409, HttpMethod.POST, skip, Map.of("planRound", 1, "afterBlockers", false));
    JsonNode working = api.expect(200, HttpMethod.POST, skip, Map.of("planRound", 1, "afterBlockers", true));
    assertThat(working.at("/pipeline/stage").asString()).isEqualTo("implementation");
    JsonNode review = stage(working.get("pipeline"), "plan-review");
    assertThat(review.at("/parts/0/report/blockers/0").asString()).isEqualTo("Refund totals need a rollback");
    assertThat(review.at("/parts/0/round").asInt()).isOne();
    assertThat(stageItems(id)).containsSubsequence("Plan reviewed", "You chose to start implementation with blockers");
    assertThat(review.path("approvedAt").asString()).isNotBlank();
  }

  private static String revisingSavedPlan() throws Exception {
    nextReview("{\"verdict\":\"blockers\",\"blockers\":[\"Refund totals need a rollback\"]}");
    String id = start(BRIEF.formatted("low") + "\n" + PLAN, "ask", ",\"stagesOff\":[\"test-plan\"]").at("/run/id").asString();
    awaitRun(id, r -> waits(r, "plan"), "the returned plan");
    Files.createFile(runDir(id).resolve("interrupt.hold"));
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages", Map.of("text", "wait"));
    awaitItem(id, "text", i -> "waiting".equals(i.at("/payload/text").asString()));
    return id;
  }

  @Test
  void implementationWaitsForTheActiveRevisionToEndAndStartsWithTheExactSavedPlan() throws Exception {
    String id = revisingSavedPlan();
    String route = "/api/development/runs/" + id;
    String skip = route + "/stages/skip-plan-review";
    Map<String, Object> choice = Map.of("planRound", 1, "afterBlockers", true);
    api.expect(200, HttpMethod.POST, route + "/messages", Map.of("text", "say Queued follow-up", "later", true));
    CompletableFuture<JsonNode> approved = CompletableFuture.supplyAsync(() -> api.expect(200, HttpMethod.POST, skip, choice));
    try {
      awaitItem(id, "text", i -> "Finishing the interrupted turn".equals(i.at("/payload/text").asString()));
      JsonNode stillPlanning = run(id);
      assertThat(stillPlanning.get("mode").asString()).isEqualTo("plan");
      assertThat(stillPlanning.at("/pipeline/stage").asString()).isEqualTo("plan");
      assertThat(Tickets.of(runDir(id)).refusal("report_work", WORK.substring(WORK.indexOf('{'))))
          .contains("Wait for GateRook's next message");
      api.expect(409, HttpMethod.POST, skip, choice);
      assertThat(approved.isDone()).isFalse();
    } finally {
      Files.deleteIfExists(runDir(id).resolve("interrupt.hold"));
    }
    assertThat(approved.get(15, TimeUnit.SECONDS).at("/pipeline/stage").asString()).isEqualTo("implementation");
    String start = gateRooks(id, "The person approved your plan").at("/payload/text").asString();
    assertThat(start).contains("saved plan the person approved (round 1)", "Write the failing test", "Round half up",
        "Refunds truncate", "Other amounts change", "Revert the commit");
    awaitItem(id, "text", i -> "Queued follow-up".equals(i.at("/payload/text").asString()));
    assertThat(stageItems(id)).containsOnlyOnce("You chose to start implementation with blockers");
  }

  @Test
  void stoppingDuringPlanApprovalLeavesTheResumedSessionPlanning() throws Exception {
    String id = revisingSavedPlan();
    String route = "/api/development/runs/" + id;
    CompletableFuture<JsonNode> refused = CompletableFuture.supplyAsync(() -> api.expect(409, HttpMethod.POST,
        route + "/stages/skip-plan-review", Map.of("planRound", 1, "afterBlockers", true)));
    try {
      awaitItem(id, "text", i -> "Finishing the interrupted turn".equals(i.at("/payload/text").asString()));
      api.expect(200, HttpMethod.POST, route + "/stop", null);
      assertThat(refused.get(15, TimeUnit.SECONDS).get("title").asString()).isEqualTo("Planning turn did not finish");
    } finally {
      Files.deleteIfExists(runDir(id).resolve("interrupt.hold"));
    }
    api.expect(200, HttpMethod.POST, route + "/resume?continueStage=true", null);
    JsonNode resumed = awaitRun(id, RunStagesIT::idle, "the resumed planning session");
    assertThat(resumed.get("mode").asString()).isEqualTo("plan");
    assertThat(resumed.at("/pipeline/stage").asString()).isEqualTo("plan");
    assertThat(stage(resumed.get("pipeline"), "plan-review").get("approvedAt").isNull()).isTrue();
    assertThat(toldAgent(id, "The person approved your plan")).isEmpty();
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
    assertThat(items(id, "stage").stream().filter(i -> "Plan reviewed".equals(i.at("/payload/text").asString())))
        .extracting(i -> i.at("/payload/reviewRound").asInt()).containsExactly(1, 2);
    assertThat(stage(working.get("pipeline"), "plan-review").get("parts"))
        .extracting(part -> part.at("/report/verdict").asString()).containsExactly("blockers", "no-blockers");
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
    assertThat(workGoesOn(working)).isTrue();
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
    assertThat(api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/stages/skip-verification",
        Map.of("stage", "checks", "round", 1)).path("title").asString()).isEqualTo("No stages");
    api.expect(404, HttpMethod.POST, "/api/development/runs/dr_unknown/stages/skip-verification",
        Map.of("stage", "checks", "round", 1));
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
    String id = start(BRIEF.formatted("low") + "\n" + PLAN, ",\"model\":\"usage-fixture\"").at("/run/id").asString();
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
    // Each session sends its final provider usage after reporting the stage. Only this test uses these model IDs.
    TestCore.await(() -> {
      for (JsonNode task : api.ok("/api/development/task-costs").path("tasks")) {
        if (!id.equals(task.path("runId").asString())) continue;
        List<String> measured = new ArrayList<>();
        for (JsonNode m : task.path("models")) {
          JsonNode totals = m.path("totals");
          if (totals.path("inputTokens").asLong() == 14 && totals.path("cachedInputTokens").asLong() == 4
              && totals.path("reportedUsd").decimalValue().compareTo(new java.math.BigDecimal("0.0123")) == 0) {
            measured.add(m.path("model").asString());
          }
        }
        return measured.containsAll(List.of("fixture-main", "fixture-test-plan"));
      }
      return false;
    }, "Insights to count the main agent and separate test-plan session");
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

  @Test
  void withTheChecksOffTheTestPlanComesInOnHandOffAndAHandOffBeforeItEndsItsSession() throws Exception {
    stageFile("test-plan.hold", "");
    stageFile("test-plan.json", TEST_PLAN);
    String id = startWorking(CHANGE, "checks");
    JsonNode ready = awaitRun(id, r -> "hand-off".equals(r.at("/pipeline/stage").asString()) && idle(r)
        && "working".equals(stage(r.get("pipeline"), "test-plan").path("outcome").asString()), "the work on Hand off");
    assertThat(stage(ready.get("pipeline"), "test-plan").get("state").asString())
        .as("still written while the work waits for the hand-off").isEqualTo("current");

    // Close runs its case on the test environment after the merge, so the test plan still comes in.
    stageFile("test-plan.hold", null);
    JsonNode written = awaitTestPlan(id, "done");
    assertThat(written.get("state").asString()).isEqualTo("done");
    assertThat(written.get("summary").asString()).isEqualTo("3 cases · 1 on the test environment");
    assertThat(run(id).at("/pipeline/stage").asString()).isEqualTo("hand-off");
    assertThat(stageItems(id)).contains("Test plan written");

    // Handed off before its test plan is in, a run has none: the hand-off ended the session that wrote it.
    stageFile("test-plan.hold", "");
    String other = startWorking(CHANGE, "checks");
    awaitRun(other, r -> "hand-off".equals(r.at("/pipeline/stage").asString()) && idle(r)
        && "working".equals(stage(r.get("pipeline"), "test-plan").path("outcome").asString()), "the second hand-off");
    origin("https://github.com/acme/shop.git");
    try {
      JsonNode done = handOff(other, "").at("/run/pipeline");
      assertThat(done.get("stage").asString()).isEqualTo("close");
      JsonNode none = stage(done, "test-plan");
      assertThat(none.get("state").asString()).isEqualTo("done");
      assertThat(none.get("outcome").asString()).isEqualTo("ended");
      assertThat(stageItems(other)).contains("The test plan wasn't written before the hand-off");
    } finally {
      noOrigin();
    }
  }

  @Test
  void aTestPlanThatCantStartAgainOnChecksLetsTheChecksStartWithoutIt() throws Exception {
    checksPass();
    stageFile("test-plan.limit", "");
    String id = startWorking(CHANGE);
    awaitRun(id, r -> waits(r, "limit") && "checks".equals(r.at("/pipeline/stage").asString()),
        "the checks waiting for the test plan");
    stageFile("test-plan.limit", null);
    Path claude = base.resolve("bin").resolve("claude");
    Set<PosixFilePermission> runs = Files.getPosixFilePermissions(claude);
    Files.setPosixFilePermissions(claude, PosixFilePermissions.fromString("rw-------"));
    try {
      // Claude Code is gone when the person tries again: neither the test plan nor the checks start.
      retry(id, 200);
      JsonNode waits = awaitRun(id, r -> waits(r, "check"), "the checks that couldn't start");
      assertThat(stage(waits.get("pipeline"), "test-plan").get("outcome").asString()).isEqualTo("ended");
      assertThat(outcome(waits, "checks", 1, "tests")).isEqualTo("ended");
    } finally {
      Files.setPosixFilePermissions(claude, runs);
    }
    retry(id, 200);
    JsonNode ready = awaitStage(id, "hand-off");
    assertThat(stage(ready.get("pipeline"), "checks").get("summary").asString()).isEqualTo("All 3 passed");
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
    assertThat(api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/plan/approve", "{\"plan\":1}")
        .get("detail").asString()).contains("doesn't wait for your approval");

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

  // ── Checks and findings ───────────────────────────────────────────────────────────────────────────────────────

  private static final String WORK = "report report_work {\"summary\":\"Refunds of half a cent round up\","
      + "\"checks\":[{\"command\":\"mvn test\",\"result\":\"passed\",\"detail\":\"12 tests\"}],"
      + "\"rollback\":\"Revert the commit\"}";
  private static final String PASSED = "{\"verdict\":\"passed\",\"evidence\":[\"Read the diff of every changed "
      + "file\"]}";
  private static final List<String> CHECKS = List.of("tests", "code-review", "security");
  /** A value that looks like a secret, as an agent might leave one in a file. */
  private static final String LEAKED = "ghp_" + "Rk42LmN0pR4sT7uV2wX5yA9bC3dE6fG1hJ8q";

  /** A check's report with one finding, which {@code cause} caused. */
  private static String finding(String finding, String cause) {
    return "{\"verdict\":\"findings\",\"findings\":[{\"finding\":\"" + finding + "\",\"cause\":\"" + cause
        + "\",\"evidence\":\"RefundTest fails\"}],\"evidence\":[\"Ran mvn test\"]}";
  }

  /** All three checks pass next. */
  private static void checksPass() throws IOException {
    for (String check : CHECKS) {
      stageFile(check + ".json", PASSED);
    }
  }

  /** A run that starts on the work, with the brief, the plan and {@code off} turned off; its id. */
  private static String startWorking(String message, String... off) {
    List<String> stages = new ArrayList<>(List.of("brief", "plan"));
    stages.addAll(List.of(off));
    return start(message, ",\"stagesOff\":" + JSON.writeValueAsString(stages)).at("/run/id").asString();
  }

  private static JsonNode awaitStage(String id, String stage) {
    return awaitRun(id, r -> stage.equals(r.at("/pipeline/stage").asString()), "the run on " + stage);
  }

  /** The person's message to the run's agent. */
  private static void say(String id, String text) {
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages", Map.of("text", text));
  }

  /** A text field, or an empty string for none. */
  private static String text(JsonNode node) {
    return node == null || node.isNull() || node.isMissingNode() ? "" : node.asString();
  }

  /** The result of a stage's part in a round, as the run shows it; a missing node while it has none. */
  private static JsonNode part(JsonNode run, String stage, int round, String part) {
    for (JsonNode p : stage(run.get("pipeline"), stage).get("parts")) {
      if (p.get("round").asInt() == round && part.equals(p.get("part").asString())) {
        return p;
      }
    }
    return MissingNode.getInstance();
  }

  private static String outcome(JsonNode run, String stage, int round, String part) {
    return text(part(run, stage, round, part).path("outcome"));
  }

  /** A stage's parts, one line each: round, part, outcome and summary. */
  private static List<String> parts(JsonNode run, String stage) {
    List<String> all = new ArrayList<>();
    stage(run.get("pipeline"), stage).get("parts").forEach(p -> all.add((p.get("round").asInt() + " "
        + p.get("part").asString() + " " + p.get("outcome").asString() + " " + text(p.get("summary"))).strip()));
    return all;
  }

  /** What GateRook sent a session, from the record in its folder: its messages, in order. */
  private static List<String> sent(Path folder) throws IOException {
    return lines(folder.resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type").asString()))
        .map(RunStagesIT::content).toList();
  }

  /**
   * The same, once there are at least {@code n}: a session's stage says it works as soon as GateRook starts it, a
   * moment before the session reads its message.
   */
  private static List<String> sentAtLeast(Path folder, int n) throws Exception {
    long until = System.nanoTime() + Duration.ofSeconds(20).toNanos();
    List<String> all = sent(folder);
    while (all.size() < n && System.nanoTime() < until) {
      Thread.sleep(50);
      all = sent(folder);
    }
    assertThat(all).as("the messages of the session in " + folder.getFileName()).hasSizeGreaterThanOrEqualTo(n);
    return all;
  }

  /** GateRook's messages to the run's agent that start with {@code start}. */
  private static List<String> toldAgent(String id, String start) {
    return items(id, "user").stream().filter(i -> "gaterook".equals(i.at("/payload/by").asString()))
        .map(i -> i.at("/payload/text").asString()).filter(t -> t.startsWith(start)).toList();
  }

  /** A session's ticket server, at the address and with the token that the MCP configuration in its folder gives. */
  private record Tickets(String url, String authorization) {

    static Tickets of(Path folder) throws IOException {
      JsonNode server = JSON.readTree(Files.readString(folder.resolve("mcp.json"))).at("/mcpServers/gaterook_tickets");
      return new Tickets(server.get("url").asString(), server.at("/headers/Authorization").asString());
    }

    HttpResponse<String> post(String method, String params) throws IOException, InterruptedException {
      String body = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"" + method + "\""
          + (params == null ? "" : ",\"params\":" + params) + "}";
      try (HttpClient http = HttpClient.newHttpClient()) {
        return http.send(HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(20))
            .header("Authorization", authorization).header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .POST(HttpRequest.BodyPublishers.ofString(body)).build(), HttpResponse.BodyHandlers.ofString());
      }
    }

    private JsonNode call(String name, String args) throws IOException, InterruptedException {
      HttpResponse<String> answer = post("tools/call", "{\"name\":\"" + name + "\",\"arguments\":" + args + "}");
      return JSON.readTree(answer.body());
    }

    /** The names of the tools the session has. */
    List<String> tools() throws IOException, InterruptedException {
      List<String> names = new ArrayList<>();
      JSON.readTree(post("tools/list", null).body()).at("/result/tools").forEach(t -> names.add(t.get("name")
          .asString()));
      return names;
    }

    /** What a tool gives; the call must succeed. */
    JsonNode tool(String name, String args) throws IOException, InterruptedException {
      JsonNode answer = call(name, args);
      assertThat(answer.at("/result/isError").asBoolean()).as(answer.toString()).isFalse();
      return answer.at("/result/structuredContent");
    }

    /** What a tool said when it refused the call. */
    String refusal(String name, String args) throws IOException, InterruptedException {
      JsonNode answer = call(name, args);
      assertThat(answer.at("/result/isError").asBoolean()).as(answer.toString()).isTrue();
      return answer.at("/result/content/0/text").asString();
    }

    /** The protocol's error for a call the server doesn't take. */
    String error(String name, String args) throws IOException, InterruptedException {
      return call(name, args).at("/error/message").asString();
    }
  }

  @Test
  void theChecksStartOnceTheWorkIsReportedAndItsTestPlanWrittenAndAllThreePassingMakeItReadyToHandOff()
      throws Exception {
    stageFile("test-plan.hold", "");
    stageFile("test-plan.json", TEST_PLAN);
    checksPass();
    stageFile("tests.write", "added-by-the-check.txt");
    String id = startWorking(WORK);
    JsonNode reported = awaitRun(id, r -> "checks".equals(r.at("/pipeline/stage").asString()) && idle(r),
        "the reported work");
    // The tests check tests by the test plan, so the checks wait while a session writes it.
    assertThat(states(reported.get("pipeline"))).contains("test-plan:current", "implementation:done",
        "checks:current", "findings:pending");
    assertThat(stage(reported.get("pipeline"), "checks").get("parts")).isEmpty();
    assertThat(runDir(id + "-tests")).doesNotExist();
    JsonNode work = stage(reported.get("pipeline"), "implementation");
    assertThat(work.get("summary").asString()).isEqualTo("1 own check passed");
    assertThat(work.at("/report/summary").asString()).isEqualTo("Refunds of half a cent round up");
    assertThat(parts(reported, "implementation")).containsExactly("1 main done 1 own check passed");
    assertThat(said(id)).contains("report report_work: GateRook has your report, and separate sessions check the "
        + "work next.");

    stageFile("test-plan.hold", null);
    JsonNode ready = awaitStage(id, "hand-off");
    assertThat(ready.at("/pipeline/waiting").isNull()).isTrue();
    assertThat(states(ready.get("pipeline"))).contains("test-plan:done", "implementation:done", "checks:done",
        "findings:done", "hand-off:current");
    JsonNode checks = stage(ready.get("pipeline"), "checks");
    assertThat(checks.get("summary").asString()).isEqualTo("All 3 passed");
    assertThat(checks.get("outcome").asString()).isEqualTo("done");
    assertThat(checks.get("rounds").asInt()).isOne();
    assertThat(parts(ready, "checks")).containsExactlyInAnyOrder("1 tests done Passed", "1 code-review done Passed",
        "1 security done Passed");
    assertThat(stageItems(id)).containsSubsequence("Work reported", "Test plan written",
        "Separate sessions of Claude Code check the work", "All 3 checks passed")
        .contains("Tests passed", "Code review passed", "Security review passed");

    // Each check ran apart, with the run's agent: the tests in Edit in the worktree, the reviews in Plan only. What
    // they did stays out of the run's conversation.
    Map<String, String> modes = Map.of("tests", "acceptEdits", "code-review", "plan", "security", "plan");
    for (Map.Entry<String, String> check : modes.entrySet()) {
      List<JsonNode> launches = lines(runDir(id + "-" + check.getKey()).resolve("launches.jsonl"));
      assertThat(launches).hasSize(1);
      assertThat(launches.getFirst().get("argv")).extracting(JsonNode::asString)
          .containsSequence("--permission-mode", check.getValue());
    }
    assertThat(sent(runDir(id + "-tests")).getFirst()).startsWith("You check the work on PAY-311 in a separate "
        + "session, round 1 of its checks").contains("You test the work by its test plan.", "/ecc:verification-loop",
        "/ecc:tdd-workflow", "list_changes", "get_diff", "report_check", "A refund of 0.005 refunds 0.01",
        "What changed: Refunds of half a cent round up");
    assertThat(sent(runDir(id + "-code-review")).getFirst()).contains("You review the code.",
        "/ecc:coding-standards", "Refunds of half a cent round up").doesNotContain("The test plan:");
    assertThat(sent(runDir(id + "-security")).getFirst()).contains("You review the security of the changes.",
        "/ecc:security-review");
    assertThat(said(id)).doesNotContain("tests GateRook", "code-review GateRook", "security GateRook");
    // The tests check runs the project's tests, and changes no file.
    assertThat(Path.of(ready.get("worktree").asString()).resolve("added-by-the-check.txt")).doesNotExist();
    assertThat(Files.readString(runDir(id + "-tests").resolve("stdin.jsonl")))
        .contains("The tests check changes no file: report what fails with report_check.");
    assertThat(retry(id, 409).get("detail").asString()).contains("No stage of this run waits");
  }

  @Test
  void inARunThatAsksBeforeACommandTheTestsCheckReadsInPlanOnly() throws Exception {
    checksPass();
    String id = start(WORK, "ask", ",\"stagesOff\":[\"brief\",\"plan\",\"test-plan\"]").at("/run/id").asString();
    awaitStage(id, "hand-off");
    // It can't ask the person, so it runs no command the run's mode would have them approve.
    assertThat(lines(runDir(id + "-tests").resolve("launches.jsonl")).getFirst().get("argv"))
        .extracting(JsonNode::asString).containsSequence("--permission-mode", "plan");
    assertThat(sent(runDir(id + "-tests")).getFirst()).contains("You test the work by its test plan, by reading only",
        "say in your evidence that you ran nothing").doesNotContain("Run the project's own tests");
  }

  @Test
  void skippingChecksKeepsTheVerdictsAndRevokesOutstandingChecksForOnlyThatRound() throws Exception {
    checksPass();
    stageFile("security.json", finding("Refunds can be submitted twice", "implementation"));
    stageFile("tests.hold", "");
    String id = startWorking(WORK, "test-plan");
    String skip = "/api/development/runs/" + id + "/stages/skip-verification";
    Map<String, Object> displayed = Map.of("stage", "checks", "round", 1);
    awaitRun(id, r -> idle(r) && "done".equals(outcome(r, "checks", 1, "security"))
        && "done".equals(outcome(r, "checks", 1, "code-review")), "two check reports");
    Path tests = runDir(id + "-tests");
    sentAtLeast(tests, 1);
    Tickets old = Tickets.of(tests);
    assertThat(old.tools()).contains("report_check").doesNotContain("skip_verification");
    assertThat(api.sendUnsigned(HttpMethod.POST, skip, displayed).status()).isEqualTo(401);
    api.expect(422, HttpMethod.POST, skip, Map.of("stage", "implementation", "round", 1));
    api.expect(422, HttpMethod.POST, skip, Map.of("stage", "checks"));
    api.expect(409, HttpMethod.POST, skip, Map.of("stage", "findings", "round", 1));
    api.expect(409, HttpMethod.POST, skip, Map.of("stage", "checks", "round", 2));
    String changeState = "update development_run_stage set state = ? where run_id = ? and stage = 'checks'"
        + " and part = 'tests'";
    core.jdbc().update(changeState, "done", id);
    assertThat(api.expect(409, HttpMethod.POST, skip, displayed).path("title").asString())
        .isEqualTo("Changed outside GateRook");
    core.jdbc().update(changeState, "working", id);
    JsonNode handoff = api.expect(200, HttpMethod.POST, skip, displayed);
    assertThat(handoff.at("/pipeline/stage").asString()).isEqualTo("hand-off");
    assertThat(outcome(handoff, "checks", 1, "tests")).isEqualTo("skipped");
    assertThat(outcome(handoff, "checks", 1, "security")).isEqualTo("done");
    assertThat(stage(handoff.path("pipeline"), "checks").path("summary").asString())
        .isEqualTo("Skipped by you · 2 of 3 reported");
    JsonNode findings = stage(handoff.path("pipeline"), "findings");
    assertThat(findings.path("outcome").asString()).isEqualTo("skipped");
    assertThat(findings.at("/report/findings/0/finding").asString()).isEqualTo("Refunds can be submitted twice");
    assertThat(findings.at("/report/findings/0/from").asString()).isEqualTo("security");
    assertThat(old.post("tools/call", "{\"name\":\"report_check\",\"arguments\":" + PASSED + "}").statusCode())
        .isEqualTo(401);
    api.expect(409, HttpMethod.POST, skip, displayed);
    assertThat(stageItems(id)).containsOnlyOnce("You skipped the remaining checks")
        .doesNotContain("All 3 checks passed", "Findings went back to Implementation");
    assertThat(items(id, "stage").stream().filter(i -> "Security review found 1 finding".equals(
        i.at("/payload/text").asString()))).singleElement().satisfies(i -> {
          assertThat(i.at("/payload/checkRound").asInt()).isOne();
          assertThat(i.at("/payload/checkPart").asString()).isEqualTo("security");
        });

    checksPass();
    say(id, WORK);
    awaitRun(id, r -> r.at("/pipeline/round").asInt() == 2 && "working".equals(outcome(r, "checks", 2, "tests")),
        "the next round of checks");
    api.expect(409, HttpMethod.POST, skip, displayed);
    stageFile("tests.hold", null);
    JsonNode next = awaitStage(id, "hand-off");
    assertThat(stage(next.path("pipeline"), "checks").path("outcome").asString()).isEqualTo("done");
    assertThat(stage(next.path("pipeline"), "findings").path("outcome").isNull()).isTrue();
    assertThat(outcome(next, "findings", 1, "main")).isEqualTo("skipped");
  }

  @Test
  void skippingFindingsAtTheRoundLimitKeepsTheirEvidenceOpenAtHandOff() throws Exception {
    checksPass();
    stageFile("security.json", finding("Refunds can be submitted twice", "implementation"));
    String id = startWorking(WORK, "test-plan");
    for (int round = 2; round <= 3; round++) {
      int now = round;
      awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == now, "work in round " + now);
      say(id, WORK);
    }
    JsonNode stuck = awaitRun(id, r -> waits(r, "rounds"), "the decision on findings");
    String skip = "/api/development/runs/" + id + "/stages/skip-verification";
    api.expect(409, HttpMethod.POST, skip, Map.of("stage", "checks", "round", 3));
    JsonNode ready = api.expect(200, HttpMethod.POST, skip, Map.of("stage", "findings", "round", 3));
    assertThat(ready.at("/pipeline/stage").asString()).isEqualTo("hand-off");
    assertThat(stage(ready.path("pipeline"), "checks").path("outcome").asString()).isEqualTo("done");
    JsonNode findings = stage(ready.path("pipeline"), "findings");
    assertThat(findings.path("summary").asString()).isEqualTo("1 finding left open");
    assertThat(findings.at("/report/findings")).isEqualTo(stage(stuck.path("pipeline"), "findings").at("/report/findings"));
    assertThat(stageItems(id)).containsOnlyOnce("You skipped the findings");
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/stages/allow-round", null);
  }

  @Test
  void skippingChecksBeforeTheyStartStillTakesTheIndependentTestPlanForClose() throws Exception {
    stageFile("test-plan.hold", "");
    stageFile("test-plan.json", TEST_PLAN);
    String id = startWorking(WORK);
    awaitStage(id, "checks");
    JsonNode ready = api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stages/skip-verification",
        Map.of("stage", "checks", "round", 1));
    assertThat(states(ready.path("pipeline"))).contains("test-plan:current", "hand-off:current");
    assertThat(parts(ready, "checks")).containsExactlyInAnyOrder("1 tests skipped", "1 security skipped",
        "1 code-review skipped");
    stageFile("test-plan.hold", null);
    assertThat(awaitTestPlan(id, "done").at("/report/cases").isEmpty()).isFalse();
    assertThat(run(id).at("/pipeline/stage").asString()).isEqualTo("hand-off");
  }

  @Test
  void findingsGoBackToTheWorkAndAllThreeChecksRunAgainOnItsNextReport() throws Exception {
    stageFile("tests.json", finding("A refund of 0.005 still refunds 0.00", "implementation"));
    stageFile("code-review.json", PASSED);
    stageFile("security.json", PASSED);
    String id = startWorking(WORK, "test-plan");
    JsonNode back = awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == 2,
        "the findings at work");
    assertThat(back.at("/pipeline/stage").asString()).isEqualTo("implementation");
    assertThat(back.at("/pipeline/limit").asInt()).isEqualTo(3);
    assertThat(states(back.get("pipeline"))).contains("implementation:current", "checks:pending", "findings:pending");
    assertThat(stage(back.get("pipeline"), "checks").get("summary").asString())
        .isEqualTo("Tests: 1 finding · round 1 of 3");
    JsonNode findings = stage(back.get("pipeline"), "findings");
    assertThat(findings.get("summary").asString()).isEqualTo("1 finding went back to Implementation");
    assertThat(findings.at("/report/back").asString()).isEqualTo("implementation");
    assertThat(findings.at("/report/findings/0/from").asString()).isEqualTo("tests");
    assertThat(findings.at("/report/findings/0/cause").asString()).isEqualTo("implementation");
    assertThat(parts(back, "implementation")).containsExactly("1 main done 1 own check passed", "2 main working");
    assertThat(stageItems(id)).containsSubsequence("Work reported", "Separate sessions of Claude Code check the work",
        "Tests found 1 finding", "Findings went back to Implementation");
    List<String> told = toldAgent(id, "The checks of round 1 found what must change before the hand-off:");
    assertThat(told).hasSize(1);
    assertThat(told.getFirst()).contains("1. A refund of 0.005 still refunds 0.00 (found by Tests, caused by: "
        + "Implementation)", "   What shows it: RefundTest fails", "Fix them in the code. Then run the tests",
        "report_work");

    checksPass();
    say(id, WORK);
    JsonNode ready = awaitStage(id, "hand-off");
    JsonNode checks = stage(ready.get("pipeline"), "checks");
    assertThat(checks.get("summary").asString()).isEqualTo("All 3 passed in round 2");
    assertThat(checks.get("rounds").asInt()).isEqualTo(2);
    assertThat(parts(ready, "checks")).hasSize(6).contains("1 tests done 1 finding", "2 tests done Passed");
    assertThat(stage(ready.get("pipeline"), "implementation").get("rounds").asInt()).isEqualTo(2);
    assertThat(stageItems(id)).containsSubsequence("Findings went back to Implementation", "Work reported for round 2",
        "Separate sessions of Claude Code check the work, round 2", "All 3 checks passed in round 2");
    List<String> tests = sent(runDir(id + "-tests"));
    assertThat(tests).hasSize(2);
    assertThat(tests.getLast()).startsWith("You check the work on PAY-311 in a separate session, round 2 of its "
        + "checks");
  }

  @Test
  void findingsTheTestPlanAloneCausedGoToItAndTheChecksRunAgainOnTheCorrectedOne() throws Exception {
    stageFile("test-plan.json", TEST_PLAN);
    stageFile("tests.hold", "");
    stageFile("tests.json", finding("No case covers a refund of a negative amount", "test-plan"));
    stageFile("code-review.json", PASSED);
    stageFile("security.json", PASSED);
    String id = startWorking(WORK);
    awaitRun(id, r -> "working".equals(outcome(r, "checks", 1, "tests")), "the tests check");
    // The corrected test plan waits for the test, so that the next round's verdicts are set first.
    stageFile("test-plan.hold", "");
    stageFile("tests.hold", null);
    JsonNode correcting = awaitRun(id, r -> r.at("/pipeline/round").asInt() == 2
        && "working".equals(text(stage(r.get("pipeline"), "test-plan").get("outcome"))), "the correction");
    assertThat(correcting.at("/pipeline/stage").asString()).as("the work stays as it was").isEqualTo("checks");
    assertThat(correcting.at("/pipeline/waiting").isNull()).isTrue();
    assertThat(states(correcting.get("pipeline"))).contains("test-plan:current", "implementation:done",
        "checks:current");
    assertThat(stage(correcting.get("pipeline"), "findings").get("summary").asString())
        .isEqualTo("1 finding went back to Test plan");
    assertThat(stageItems(id)).containsSubsequence("Tests found 1 finding", "Findings went back to Test plan",
        "A separate session of Claude Code corrects the test plan");
    assertThat(sentAtLeast(runDir(id + "-test-plan"), 2).getLast()).startsWith("You write the test plan for PAY-311")
        .contains("with the whole corrected test plan", "1. No case covers a refund of a negative amount (found by "
            + "Tests, caused by: Test plan)", "The test plan written before:", "A refund of 0.005 refunds 0.01");
    assertThat(toldAgent(id, "The checks of round")).as("the agent's work stays as it is").isEmpty();

    stageFile("tests.json", PASSED);
    stageFile("test-plan.hold", null);
    JsonNode ready = awaitStage(id, "hand-off");
    assertThat(stage(ready.get("pipeline"), "test-plan").get("rounds").asInt()).isEqualTo(2);
    assertThat(stage(ready.get("pipeline"), "checks").get("summary").asString()).isEqualTo("All 3 passed in round 2");
    assertThat(stage(ready.get("pipeline"), "implementation").get("rounds").asInt()).as("the work, reported once")
        .isOne();
    assertThat(stageItems(id)).containsSubsequence("Findings went back to Test plan", "Test plan corrected",
        "Separate sessions of Claude Code check the work, round 2", "All 3 checks passed in round 2");
  }

  @Test
  void aFindingThePlanCausedTakesTheRunBackToPlanInPlanOnly() throws Exception {
    stageFile("tests.json", PASSED);
    stageFile("code-review.json", finding("Rounding in the view leaves the stored refunds as they were", "plan"));
    stageFile("security.json", PASSED);
    String id = start(PLAN, ",\"stagesOff\":[\"brief\",\"plan-review\",\"test-plan\"]").at("/run/id").asString();
    awaitRun(id, r -> waits(r, "work"), "the work's first turn");
    say(id, WORK);
    JsonNode back = awaitRun(id, r -> waits(r, "plan") && r.at("/pipeline/round").asInt() == 2,
        "the plan owed again");
    assertThat(back.at("/pipeline/stage").asString()).isEqualTo("plan");
    assertThat(back.get("mode").asString()).isEqualTo("plan");
    assertThat(back.at("/pipeline/workMode").asString()).isEqualTo("edit");
    assertThat(stage(back.get("pipeline"), "findings").get("summary").asString())
        .isEqualTo("1 finding went back to Plan");
    assertThat(toldAgent(id, "The checks of round 1 found").getFirst()).contains("(found by Code review, caused by: "
        + "Plan)", "The plan causes at least one of them, so the run is back on Plan and in Plan only",
        "report it again with report_plan");

    // The revised plan starts the work again, in the mode it had, for the next round of checks.
    say(id, PLAN);
    JsonNode working = awaitStage(id, "implementation");
    assertThat(working.get("mode").asString()).isEqualTo("edit");
    assertThat(working.at("/pipeline/round").asInt()).isEqualTo(2);
    assertThat(working.at("/pipeline/workMode").isNull()).isTrue();
    assertThat(stage(working.get("pipeline"), "plan").get("rounds").asInt()).isEqualTo(2);
  }

  @Test
  void afterThreeRoundsWithFindingsTheRunStopsForThePersonWhoAllowsOneMoreOrSendsItBackToPlan() throws Exception {
    stageFile("tests.json", finding("A refund of 0.005 still refunds 0.00", "implementation"));
    stageFile("code-review.json", PASSED);
    stageFile("security.json", PASSED);
    String id = start(PLAN, ",\"stagesOff\":[\"brief\",\"plan-review\",\"test-plan\"]").at("/run/id").asString();
    String route = "/api/development/runs/" + id + "/stages/";
    for (int round = 1; round <= 3; round++) {
      int now = round;
      awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == now, "the work of round " + round);
      say(id, WORK);
    }
    JsonNode stuck = awaitRun(id, r -> waits(r, "rounds"), "the person's decision");
    assertThat(stuck.at("/pipeline/stage").asString()).isEqualTo("findings");
    assertThat(stuck.at("/pipeline/round").asInt()).isEqualTo(3);
    JsonNode findings = stage(stuck.get("pipeline"), "findings");
    assertThat(findings.get("state").asString()).isEqualTo("current");
    assertThat(findings.get("outcome").asString()).isEqualTo("waiting");
    assertThat(findings.get("summary").asString()).isEqualTo("Stopped after 3 rounds · 1 finding left");
    assertThat(stage(stuck.get("pipeline"), "checks").get("summary").asString())
        .isEqualTo("Tests: 1 finding · round 3 of 3");
    assertThat(stageItems(id)).contains("Stopped after 3 rounds of checks");
    assertThat(toldAgent(id, "The checks of round")).as("rounds 1 and 2 went back to the agent").hasSize(2);
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/stages/ask", null);

    // One more round: the agent fixes the findings, and the run stops again after it.
    JsonNode allowed = api.expect(200, HttpMethod.POST, route + "allow-round", null);
    assertThat(allowed.at("/pipeline/stage").asString()).isEqualTo("implementation");
    assertThat(allowed.at("/pipeline/round").asInt()).isEqualTo(4);
    assertThat(allowed.at("/pipeline/limit").asInt()).isEqualTo(4);
    assertThat(stageItems(id)).contains("You allowed one more round");
    assertThat(toldAgent(id, "The person allowed one more round of checks after 3 rounds. The checks of round 3 "
        + "found")).hasSize(1);
    assertThat(api.expect(409, HttpMethod.POST, route + "allow-round", null).get("detail").asString())
        .contains("doesn't wait for a decision");
    awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == 4, "the work of round 4");
    say(id, WORK);
    stuck = awaitRun(id, r -> waits(r, "rounds") && r.at("/pipeline/round").asInt() == 4, "the decision again");
    assertThat(stage(stuck.get("pipeline"), "findings").get("summary").asString())
        .isEqualTo("Stopped after 4 rounds · 1 finding left");

    // Back to Plan: every later stage runs again, with three rounds of checks counted from there.
    JsonNode sent = api.expect(200, HttpMethod.POST, route + "send-back", null);
    assertThat(sent.at("/pipeline/stage").asString()).isEqualTo("plan");
    assertThat(sent.get("mode").asString()).isEqualTo("plan");
    assertThat(sent.at("/pipeline/workMode").asString()).isEqualTo("edit");
    assertThat(sent.at("/pipeline/round").asInt()).isEqualTo(5);
    assertThat(sent.at("/pipeline/limit").asInt()).isEqualTo(7);
    assertThat(stageItems(id)).contains("You sent the run back to Plan");
    List<String> told = toldAgent(id, "The person sent the run back to Plan after 4 rounds of checks.");
    assertThat(told).hasSize(1);
    assertThat(told.getFirst()).contains("The checks of round 4 found", "The run is back on Plan and in Plan only")
        .doesNotContain("The plan causes");
    assertThat(api.expect(409, HttpMethod.POST, route + "send-back", null).get("detail").asString())
        .contains("doesn't wait for a decision");
    api.expect(404, HttpMethod.POST, "/api/development/runs/dr_unknown/stages/send-back", null);
  }

  @Test
  void withThePlanOffARunStoppedAfterItsRoundsCanOnlyHaveOneMore() throws Exception {
    stageFile("tests.json", finding("A refund of 0.005 still refunds 0.00", "plan"));
    stageFile("code-review.json", PASSED);
    stageFile("security.json", PASSED);
    String id = startWorking(WORK, "test-plan");
    for (int round = 2; round <= 3; round++) {
      int now = round;
      awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == now, "the work of round " + round);
      say(id, WORK);
    }
    awaitRun(id, r -> waits(r, "rounds"), "the person's decision");
    // A finding of the plan goes to the work when there is no plan to go back to.
    assertThat(toldAgent(id, "The checks of round 1 found").getFirst()).contains("Fix them in the code");
    assertThat(api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/stages/send-back", null)
        .get("detail").asString()).contains("The plan is off for this run");
    assertThat(api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stages/allow-round", null)
        .at("/pipeline/stage").asString()).isEqualTo("implementation");
  }

  @Test
  void thePersonsMessageWhileTheChecksRunOrAfterThemTakesTheWorkBackToImplementation() throws Exception {
    stageFile("tests.hold", "");
    checksPass();
    String id = startWorking(WORK, "test-plan");
    JsonNode checking = awaitRun(id, r -> "working".equals(outcome(r, "checks", 1, "tests"))
        && "done".equals(outcome(r, "checks", 1, "code-review")) && "done".equals(outcome(r, "checks", 1, "security"))
        && idle(r), "two checks in");
    assertThat(stage(checking.get("pipeline"), "checks").get("summary").asString()).isEqualTo("2 of 3 in");
    // Between turns, the run waits for its checks, not for the person; its task stays in the sidebar.
    assertThat(attention()).isZero();
    assertThat(sidebarTasks()).containsExactly("PAY-311");

    say(id, "say Keep the old rounding for refunds made before 2026");
    JsonNode back = awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == 2, "the work again");
    assertThat(back.at("/pipeline/stage").asString()).isEqualTo("implementation");
    assertThat(back.at("/pipeline/limit").asInt()).as("three rounds from the person's message").isEqualTo(4);
    assertThat(outcome(back, "checks", 1, "tests")).isEqualTo("stopped");
    assertThat(stage(back.get("pipeline"), "checks").get("summary").asString())
        .isEqualTo("Stopped for your message · round 1 of 4");
    assertThat(stageItems(id)).contains("Back to Implementation with your message");
    JsonNode during = lines(runDir(id).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type")
        .asString()) && content(f).contains("Keep the old rounding")).findFirst().orElseThrow();
    assertThat(content(during)).startsWith("The person wrote this while separate sessions checked your work.")
        .contains("report_work").endsWith("say Keep the old rounding for refunds made before 2026");

    // After the checks, before the hand-off, the same.
    stageFile("tests.hold", null);
    say(id, WORK);
    awaitRun(id, r -> "hand-off".equals(r.at("/pipeline/stage").asString()) && idle(r), "the hand-off");
    assertThat(attention()).as("the hand-off is the person's").isOne();
    say(id, "say Name the rounding mode in the test");
    JsonNode again = awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == 3, "the work after");
    assertThat(again.at("/pipeline/limit").asInt()).isEqualTo(5);
    JsonNode after = lines(runDir(id).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type")
        .asString()) && content(f).contains("Name the rounding mode")).findFirst().orElseThrow();
    assertThat(content(after)).startsWith("The person wrote this after the checks of your work.");
  }

  @Test
  void workTheAgentDidntReportWaitsForOneClickThatAsksForIt() throws Exception {
    checksPass();
    String id = startWorking("say Working on it.", "test-plan");
    JsonNode owed = awaitRun(id, r -> waits(r, "work"), "the report the agent owes");
    assertThat(owed.at("/pipeline/stage").asString()).isEqualTo("implementation");
    assertThat(outcome(owed, "implementation", 1, "main")).isEqualTo("working");

    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stages/ask", null);
    gateRooks(id, "If the work is done, report it with report_work");
    assertThat(stageItems(id)).contains("You asked for the report of the work");
    awaitRun(id, r -> waits(r, "work"), "the report owed again");
    say(id, WORK);
    assertThat(stage(awaitStage(id, "hand-off").get("pipeline"), "checks").get("summary").asString())
        .isEqualTo("All 3 passed");
  }

  @Test
  void aCheckThatEndsWithoutAVerdictWaitsForTheRetryOfThatCheckAlone() throws Exception {
    stageFile("tests.json", PASSED);
    stageFile("code-review.json", PASSED);
    String id = startWorking(WORK, "test-plan");
    JsonNode waits = awaitRun(id, r -> waits(r, "check"), "the retry");
    assertThat(waits.at("/pipeline/stage").asString()).isEqualTo("checks");
    assertThat(outcome(waits, "checks", 1, "security")).isEqualTo("ended");
    JsonNode checks = stage(waits.get("pipeline"), "checks");
    assertThat(checks.get("outcome").asString()).isEqualTo("ended");
    assertThat(checks.get("summary").asString()).isEqualTo("A check ended without a verdict · round 1 of 3");
    assertThat(stageItems(id)).contains("Security review ended without a verdict");

    stageFile("security.json", PASSED);
    assertThat(retry(id, 200).at("/pipeline/waiting").isNull()).isTrue();
    JsonNode ready = awaitStage(id, "hand-off");
    assertThat(stage(ready.get("pipeline"), "checks").get("summary").asString()).isEqualTo("All 3 passed");
    assertThat(stageItems(id)).containsSubsequence("You asked to run the checks again",
        "Security review started again", "Security review passed", "All 3 checks passed");
    assertThat(lines(runDir(id + "-security").resolve("launches.jsonl"))).hasSize(2);
    assertThat(lines(runDir(id + "-tests").resolve("launches.jsonl"))).as("a verdict stays").hasSize(1);
  }

  @Test
  void aCheckStoppedByTheUsageLimitWaitsForTheRetryOrTheSwitchOfTheAgent() throws Exception {
    checksPass();
    stageFile("security.limit", "");
    String id = startWorking(WORK, "test-plan");
    JsonNode waits = awaitRun(id, r -> waits(r, "limit") && "done".equals(outcome(r, "checks", 1, "tests"))
        && "done".equals(outcome(r, "checks", 1, "code-review")), "the usage limit");
    JsonNode checks = stage(waits.get("pipeline"), "checks");
    assertThat(checks.get("outcome").asString()).isEqualTo("limited");
    assertThat(checks.get("summary").asString()).isEqualTo("Usage limit · 2 of 3 in · round 1 of 3");
    assertThat(part(waits, "checks", 1, "security").get("endedAt").asString()).as("it waits until the limit resets")
        .isEqualTo("2030-03-17T17:46:40Z");
    assertThat(stageItems(id)).contains("Security review waits: Claude Code reached its usage limit");

    // Tried again, only the stopped check runs.
    stageFile("security.limit", null);
    retry(id, 200);
    awaitStage(id, "hand-off");
    assertThat(lines(runDir(id + "-security").resolve("launches.jsonl"))).hasSize(2);
    assertThat(lines(runDir(id + "-tests").resolve("launches.jsonl"))).hasSize(1);

    // Switching the agent instead runs it again with the account chosen, in one step.
    stageFile("security.limit", "");
    String other = startWorking(WORK, "test-plan");
    awaitRun(other, r -> waits(r, "limit") && "done".equals(outcome(r, "checks", 1, "tests"))
        && "done".equals(outcome(r, "checks", 1, "code-review")), "the second usage limit");
    stageFile("security.limit", null);
    String account = api.expect(201, HttpMethod.POST, "/api/development/agents/claude-code/accounts",
        "{\"name\":\"Checks account\"}").get("id").asString();
    JsonNode limited = run(other);
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + other + "/switch-agent", JSON.createObjectNode()
        .put("agent", "claude-code").put("accountId", account).put("fromAgent", "claude-code")
        .put("fromAccountId", limited.get("accountId").asString()).put("version", limited.get("version").asLong())
        .toString());
    JsonNode switched = awaitStage(other, "hand-off");
    assertThat(switched.get("accountId").asString()).isEqualTo(account);
    assertThat(lines(runDir(other + "-security").resolve("launches.jsonl"))).hasSize(2);
  }

  @Test
  void filesThatChangeWhileTheChecksRunAreAFindingOfGateRooksOwn() throws Exception {
    stageFile("tests.hold", "");
    checksPass();
    String id = startWorking(WORK, "test-plan");
    JsonNode checking = awaitRun(id, r -> "working".equals(outcome(r, "checks", 1, "tests")), "the tests check");
    // A command the check ran left a file that the hand-off would commit.
    Files.writeString(Path.of(checking.get("worktree").asString()).resolve("refunds.log"), "left by a command\n");
    stageFile("tests.hold", null);
    JsonNode back = awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == 2, "the work again");
    assertThat(stage(back.get("pipeline"), "checks").get("summary").asString()).as("each check passed")
        .isEqualTo("All 3 passed");
    JsonNode findings = stage(back.get("pipeline"), "findings");
    assertThat(findings.get("summary").asString()).isEqualTo("1 finding went back to Implementation");
    assertThat(findings.at("/report/findings/0/from").asString()).isEqualTo("gaterook");
    assertThat(findings.at("/report/findings/0/cause").asString()).isEqualTo("implementation");
    assertThat(toldAgent(id, "The checks of round 1 found").getFirst()).contains("Files changed while the checks ran",
        "(found by GateRook, caused by: Implementation)");
  }

  @Test
  void changesGateRookCantReadWhenTheChecksEndAreAFindingToo() throws Exception {
    stageFile("tests.hold", "");
    checksPass();
    String id = startWorking(WORK, "test-plan");
    JsonNode checking = awaitRun(id, r -> "working".equals(outcome(r, "checks", 1, "tests")), "the tests check");
    // git can't read the worktree when the last check reports, so nothing shows that the changes stayed as checked.
    Path git = Path.of(checking.get("worktree").asString()).resolve(".git");
    Path away = git.resolveSibling(".git-away");
    Files.move(git, away);
    try {
      stageFile("tests.hold", null);
      // The finding goes back to Implementation. GateRook's message to the agent can't go while git can't read the
      // worktree either, so the test reads the findings rather than the agent's next turn.
      JsonNode back = awaitRun(id, r -> "implementation".equals(r.at("/pipeline/stage").asString())
          && r.at("/pipeline/round").asInt() == 2, "the findings back on Implementation");
      JsonNode findings = stage(back.get("pipeline"), "findings");
      assertThat(findings.at("/report/findings/0/finding").asString())
          .startsWith("GateRook couldn't read the changes once they ended");
      assertThat(findings.at("/report/findings/0/from").asString()).isEqualTo("gaterook");
      assertThat(stage(back.get("pipeline"), "checks").get("summary").asString()).as("each check passed")
          .isEqualTo("All 3 passed");
    } finally {
      Files.move(away, git);
    }
  }

  @Test
  void aCheckReadsTheChangesInPartsThroughToolsNoOtherSessionHas() throws Exception {
    stageFile("code-review.hold", "");
    checksPass();
    String id = startWorking("say Working on it.", "test-plan");
    Path worktree = Path.of(awaitRun(id, r -> waits(r, "work"), "the work's first turn").get("worktree").asString());
    StringBuilder big = new StringBuilder();
    for (int i = 1; i <= 3000; i++) {
      big.append("refund line ").append("%04d".formatted(i)).append(" rounds half up\n");
    }
    Files.writeString(worktree.resolve("refunds.txt"), big);
    Files.writeString(worktree.resolve("config.txt"), "token=" + LEAKED + "\n");
    say(id, WORK);
    Path folder = runDir(id + "-code-review");
    awaitRun(id, r -> "working".equals(outcome(r, "checks", 1, "code-review"))
        && Files.exists(folder.resolve("launches.jsonl")), "the code review");
    Tickets review = Tickets.of(folder);
    assertThat(review.tools()).contains("list_changes", "get_diff", "report_check", "get_ticket", "get_skill")
        .doesNotContain("report_work", "merge_branch", "add_comment");

    JsonNode changes = review.tool("list_changes", "{}");
    assertThat(changes.get("files")).extracting(f -> f.get("path").asString() + " " + f.get("insertions").asInt())
        .containsExactlyInAnyOrder("config.txt 1", "refunds.txt 3000");
    assertThat(changes.get("read").asString()).contains("in parts of at most 40000 characters");
    assertThat(changes.toString()).doesNotContain(LEAKED);

    StringBuilder whole = new StringBuilder();
    int parts = 0;
    int total = -1;
    Integer next = 0;
    while (next != null) {
      JsonNode part = review.tool("get_diff", "{\"path\":\"refunds.txt\",\"offset\":" + next + "}");
      String diff = part.get("diff").asString();
      assertThat(part.get("offset").asInt()).isEqualTo(next);
      assertThat(diff.length()).isPositive().isLessThanOrEqualTo(40_000);
      assertThat(part.get("truncated").asBoolean()).isFalse();
      whole.append(diff);
      total = part.get("total").asInt();
      next = part.get("next").isNull() ? null : part.get("next").asInt();
      if (next != null) {
        assertThat(diff).as("a part ends at a line's end").endsWith("\n");
        assertThat(next).isEqualTo(whole.length());
      }
      parts++;
    }
    assertThat(parts).isEqualTo(3);
    assertThat(whole.length()).isEqualTo(total);
    assertThat(whole.toString()).contains("+refund line 0001 rounds half up\n", "+refund line 3000 rounds half up");
    JsonNode config = review.tool("get_diff", "{\"path\":\"config.txt\"}");
    assertThat(config.get("masked").asInt()).isEqualTo(1);
    assertThat(config.get("next").isNull()).isTrue();
    assertThat(config.get("diff").asString()).contains("+token=").doesNotContain(LEAKED);
    // Only a changed file, read from within its diff.
    assertThat(review.refusal("get_diff", "{\"path\":\"README.md\"}")).contains("absent from the reviewed changes");
    assertThat(review.refusal("get_diff", "{\"path\":\"refunds.txt\",\"offset\":" + (total + 1) + "}"))
        .contains("The diff of this file has " + total + " characters");
    assertThat(review.error("get_diff", "{\"path\":\"refunds.txt\",\"offset\":-1}")).contains("input schema");
    // The run's own agent reads its changes in its worktree; these tools are the checks' alone.
    assertThat(Tickets.of(runDir(id)).error("list_changes", "{}")).contains("Choose one of the listed tools");

    stageFile("code-review.hold", null);
    awaitStage(id, "hand-off");
    assertThat(review.post("tools/list", null).statusCode()).as("its access ended with the check").isEqualTo(401);
  }

  @Test
  void withFindingsOffWhatTheChecksFindGoesToTheHandOffAsStillOpen() throws Exception {
    stageFile("tests.json", finding("A refund of 0.005 still refunds 0.00", "implementation"));
    stageFile("code-review.json", PASSED);
    stageFile("security.json", PASSED);
    String id = startWorking(WORK, "test-plan", "findings");
    JsonNode ready = awaitStage(id, "hand-off");
    assertThat(ready.at("/pipeline/round").asInt()).isOne();
    assertThat(states(ready.get("pipeline"))).contains("checks:done", "findings:skipped", "hand-off:current");
    assertThat(stage(ready.get("pipeline"), "checks").get("summary").asString()).isEqualTo("Tests: 1 finding");
    assertThat(items(id, "stage").stream().filter(i -> "The checks found 1 finding".equals(i.at("/payload/text")
        .asString())).map(i -> i.at("/payload/summary").asString()).toList())
        .containsExactly("Findings is off, so they go to the hand-off as still open");
    assertThat(toldAgent(id, "The checks of round")).isEmpty();
    assertThat(sent(runDir(id)).getFirst()).contains("The person turned Findings off, so what they find goes to the "
        + "hand-off as still open.");
  }

  @Test
  void withTheChecksOffTheReportedWorkGoesStraightToTheHandOff() throws Exception {
    String id = startWorking(WORK, "checks");
    JsonNode ready = awaitRun(id, r -> "hand-off".equals(r.at("/pipeline/stage").asString()) && idle(r),
        "the hand-off");
    assertThat(states(ready.get("pipeline"))).contains("implementation:done", "checks:skipped", "findings:skipped",
        "hand-off:current");
    assertThat(said(id)).contains("report report_work: GateRook has your report. The checks are off for this run, so "
        + "the work goes to the person to hand off.");
    assertThat(runDir(id + "-tests")).doesNotExist();
    assertThat(sent(runDir(id)).getFirst()).doesNotContain("\n\nChecks:");
  }

  // ── Hand off and Close ────────────────────────────────────────────────────────────────────────────────────────

  /** Work that changes a file and reports itself. */
  private static final String CHANGE = "write fix.txt round half up\n" + WORK;

  /** A run whose change passed its checks, on Hand off with the agent's turn over, with {@code off} off too; its id. */
  private static String readyToHandOff(String... off) throws IOException {
    checksPass();
    List<String> stages = new ArrayList<>(List.of("test-plan"));
    stages.addAll(List.of(off));
    String id = startWorking(CHANGE, stages.toArray(String[]::new));
    awaitRun(id, r -> "hand-off".equals(r.at("/pipeline/stage").asString()) && idle(r), "the work on Hand off");
    return id;
  }

  /** The hand-off as the review shows it now: its body, with {@code extra} fields. */
  private static String handOffBody(String id, String extra) {
    JsonNode plan = api.ok("/api/development/runs/" + id + "/handoff/plan");
    return "{\"headSha\":\"" + plan.get("headSha").asString() + "\",\"treeSha\":\"" + plan.get("treeSha").asString()
        + "\",\"commitMessage\":\"PAY-311: Round refunds half up\",\"worklog\":false" + extra + "}";
  }

  /** GateRook's hand-off of what the review shows now; its answer. */
  private static JsonNode handOff(String id, String extra) {
    return api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/handoff", handOffBody(id, extra));
  }

  @Test
  void aFileChangedAfterTheChecksReadTheWorkIsAWarningInTheHandOff() throws Exception {
    String id = readyToHandOff();
    String plan = "/api/development/runs/" + id + "/handoff/plan";
    String warning = "Files changed after the checks read them, so their verdicts don't cover the changes as they are "
        + "now. Look through the changes before you hand them off.";
    assertThat(api.ok(plan).get("warnings").valueStream().map(JsonNode::asString)).doesNotContain(warning);
    // The person edits the checked file on Hand off: the hand-off doesn't stop, and it says what the checks didn't see.
    Files.writeString(Path.of(run(id).get("worktree").asString()).resolve("fix.txt"), "round half down\n");
    assertThat(api.ok(plan).get("warnings").valueStream().map(JsonNode::asString)).contains(warning);
  }

  @Test
  void gateRooksHandOffMovesTheRunOnToCloseAndAMessageAfterItTakesTheWorkBack() throws Exception {
    String id = readyToHandOff();
    Path bare = origin("https://github.com/acme/shop.git");
    try {
      JsonNode done = handOff(id, "");
      assertThat(done.at("/run/state").asString()).isEqualTo("handed-off");
      assertThat(done.at("/run/prUrl").asString()).isEqualTo("https://github.com/acme/shop/pull/42");
      JsonNode pipeline = done.at("/run/pipeline");
      assertThat(pipeline.get("stage").asString()).isEqualTo("close");
      assertThat(pipeline.get("waiting").isNull()).isTrue();
      assertThat(states(pipeline)).contains("implementation:done", "checks:done", "findings:done", "hand-off:done",
          "close:current");
      assertThat(pipeline.get("done").asInt()).as("Brief, Plan, its review and the test plan are off").isEqualTo(4);
      assertThat(pipeline.get("total").asInt()).isEqualTo(5);
      JsonNode handedOff = stage(pipeline, "hand-off");
      assertThat(handedOff.get("summary").asString()).isEqualTo("By you · pull request #42");
      assertThat(handedOff.get("outcome").asString()).isEqualTo("done");
      assertThat(handedOff.get("endedAt").isNull()).isFalse();
      assertThat(handedOff.at("/report/pullRequestUrl").asString()).isEqualTo("https://github.com/acme/shop/pull/42");
      assertThat(handedOff.at("/report/via").asString()).isEqualTo("cli");
      String branch = handedOff.at("/report/branch").asString();
      assertThat(TestRepos.git(bare, "rev-parse", "refs/heads/" + branch)).isEqualTo(done.at("/handoff/commitSha")
          .asString());
      // From Close nothing leaves: a change goes back through the work and its checks first.
      assertThat(api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/handoff", "{\"headSha\":\"0\","
          + "\"treeSha\":\"0\",\"commitMessage\":\"Again\"}").get("detail").asString())
          .contains("The work was handed off.", "the checks run again before the next hand-off");

      api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages",
          "{\"text\":\"say Name the rounding mode in the test\",\"resumeIfNeeded\":true}");
      JsonNode back = awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == 2, "the work again");
      assertThat(back.at("/pipeline/stage").asString()).isEqualTo("implementation");
      assertThat(states(back.get("pipeline"))).contains("implementation:current", "checks:pending", "hand-off:pending",
          "close:pending");
      assertThat(stageItems(id)).contains("Back to Implementation with your message");
      JsonNode after = lines(runDir(id).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type")
          .asString()) && content(f).contains("Name the rounding mode")).findFirst().orElseThrow();
      // The session that handed off was closed, so the message resumes it after GateRook's own instructions.
      assertThat(content(after)).contains("\n\nThe person wrote this after your work was handed off. ", "report_work",
          "all three checks run again.\n\nsay Name the rounding mode in the test");
    } finally {
      noOrigin();
    }
  }

  @Test
  void aHandOffThatLeftThePullRequestOutStaysOnHandOffUntilOneIsOpen() throws Exception {
    String id = readyToHandOff();
    Path bare = origin("https://github.com/acme/shop.git");
    try {
      JsonNode pushed = handOff(id, ",\"pullRequest\":false");
      assertThat(pushed.at("/run/state").asString()).isEqualTo("handed-off");
      JsonNode pipeline = pushed.at("/run/pipeline");
      assertThat(pipeline.get("stage").asString()).isEqualTo("hand-off");
      assertThat(states(pipeline)).contains("hand-off:current", "close:pending");
      JsonNode handOff = stage(pipeline, "hand-off");
      assertThat(handOff.get("summary").asString()).isEqualTo("Pushed by you · no pull request yet");
      assertThat(handOff.get("outcome").asString()).isEqualTo("waiting");
      assertThat(TestRepos.git(bare, "rev-parse", "refs/heads/" + handOff.at("/report/branch").asString()))
          .isEqualTo(pushed.at("/handoff/commitSha").asString());
      assertThat(stage(pipeline, "close").get("changeable").asBoolean()).as("Close hasn't started").isTrue();

      // GateRook opens it from the branch it pushed, and the run moves on to Close.
      JsonNode opened = handOff(id, "").at("/run/pipeline");
      assertThat(opened.get("stage").asString()).isEqualTo("close");
      assertThat(stage(opened, "hand-off").get("summary").asString()).isEqualTo("By you · pull request #42");
      assertThat(stage(opened, "hand-off").get("rounds").asInt()).as("one hand-off, finished").isOne();
      assertThat(Files.readAllLines(base.resolve("bin/gh-args.txt"))).startsWith("pr", "create");
    } finally {
      noOrigin();
    }
  }

  @Test
  void readsThatKeepFailingOnHandOffSayWhyAndLetThePersonMarkTheMerge() throws Exception {
    String id = readyToHandOff();
    origin("https://github.com/acme/shop.git");
    String route = "/api/development/runs/" + id;
    try {
      handOff(id, ",\"pullRequest\":false");
      stageFile("gh-read.fail", "");
      // One read may fail for a moment: Hand off keeps why, and reads on.
      follow();
      JsonNode once = stage(run(id).get("pipeline"), "hand-off");
      assertThat(once.at("/report/problem").asString()).contains("gh auth login");
      assertThat(once.at("/report/failures").asInt()).isOne();
      assertThat(once.at("/report/unreadable").isMissingNode()).isTrue();
      assertThat(api.expect(409, HttpMethod.POST, route + "/close/merged", null).get("title").asString())
          .isEqualTo("Nothing to mark");

      follow();
      follow();
      JsonNode stuck = stage(run(id).get("pipeline"), "hand-off");
      assertThat(stuck.at("/report/unreadable").asBoolean()).isTrue();
      assertThat(stuck.at("/report/failures").asInt()).isEqualTo(3);
      follow();
      assertThat(stage(run(id).get("pipeline"), "hand-off").at("/report/failures").asInt()).as("it stops at the limit")
          .isEqualTo(3);

      // gh reads again and finds no pull request yet: Hand off follows it on its own.
      stageFile("gh-read.fail", null);
      follow();
      JsonNode reading = stage(run(id).get("pipeline"), "hand-off");
      assertThat(reading.at("/report/unreadable").isMissingNode()).isTrue();
      assertThat(reading.at("/report/problem").isMissingNode()).isTrue();
      assertThat(reading.at("/report/failures").isMissingNode()).isTrue();

      // Failing for good, the person marks the merge, and nothing of the failed reads stays.
      stageFile("gh-read.fail", "");
      follow();
      follow();
      follow();
      stageFile("retro.json", NO_RULE);
      JsonNode marked = stage(api.expect(200, HttpMethod.POST, route + "/close/merged", null).get("pipeline"),
          "hand-off");
      assertThat(marked.get("summary").asString()).isEqualTo("Marked merged by you");
      assertThat(marked.at("/report/problem").isMissingNode()).isTrue();
      assertThat(marked.at("/report/failures").isMissingNode()).isTrue();
      assertThat(parts(closed(id), "close")).contains("1 merge done Marked merged by you");
    } finally {
      noOrigin();
    }
  }

  @Test
  void withCloseOffTheRunEndsWithTheHandOff() throws Exception {
    String id = readyToHandOff("close");
    origin("https://github.com/acme/shop.git");
    try {
      JsonNode pipeline = handOff(id, "").at("/run/pipeline");
      assertThat(states(pipeline)).contains("hand-off:done", "close:skipped");
      assertThat(pipeline.get("done").asInt()).isEqualTo(pipeline.get("total").asInt());
    } finally {
      noOrigin();
    }
  }

  @Test
  void aHandOffThatStoppedPartwayIsFinishedOnHandOffOnly() throws Exception {
    String id = readyToHandOff();
    Path bare = origin("https://github.com/acme/shop.git");
    String route = "/api/development/runs/" + id;
    try {
      // The push fails: the commit is made, and the hand-off stops there.
      TestRepos.git(repo, "config", "remote.origin.pushurl", base.resolve("missing.git").toString());
      assertThat(api.expect(409, HttpMethod.POST, route + "/handoff", handOffBody(id, "")).get("title").asString())
          .isEqualTo("Hand-off");
      JsonNode stopped = run(id);
      String branch = stopped.get("branch").asString();
      assertThat(stopped.at("/handoff/partial").asBoolean()).isTrue();
      assertThat(stopped.at("/pipeline/stage").asString()).isEqualTo("hand-off");

      // A message takes the work back, and what stopped waits until the work is on Hand off again: finishing it
      // now would push changes that nothing checked.
      api.expect(200, HttpMethod.POST, route + "/messages",
          "{\"text\":\"say Keep the old rounding for refunds made before 2026\",\"resumeIfNeeded\":true}");
      awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == 2, "the work again");
      TestRepos.git(repo, "config", "remote.origin.pushurl", bare.toString());
      assertThat(api.expect(409, HttpMethod.POST, route + "/handoff", handOffBody(id, "")).get("title").asString())
          .isEqualTo("Not on Hand off");
      assertThat(TestRepos.GIT.run(bare, "rev-parse", "--verify", "--quiet", "refs/heads/" + branch).ok())
          .as("nothing was pushed").isFalse();

      say(id, WORK);
      awaitRun(id, r -> "hand-off".equals(r.at("/pipeline/stage").asString()) && idle(r), "the work on Hand off");
      JsonNode done = handOff(id, "");
      assertThat(done.at("/handoff/partial").asBoolean()).isFalse();
      assertThat(done.at("/run/pipeline/stage").asString()).isEqualTo("close");
      assertThat(TestRepos.git(bare, "rev-parse", "refs/heads/" + branch)).isEqualTo(done.at("/handoff/commitSha")
          .asString());
    } finally {
      noOrigin();
    }
  }

  @Test
  void theWorkLeavesOnlyFromHandOffAndTheAgentsPullRequestLeavesItThere() throws Exception {
    checksPass();
    String id = startWorking("write fix.txt round half up", "test-plan");
    awaitRun(id, r -> waits(r, "work"), "the report the agent owes");
    Path bare = origin("https://github.com/acme/shop.git");
    String base = TestRepos.git(repo, "rev-parse", "HEAD");
    TestRepos.git(repo, "update-ref", "refs/remotes/origin/main", base);
    try {
      String route = "/api/development/runs/" + id;
      // Before the work is reported and checked, none of the ways out is open.
      assertThat(api.expect(409, HttpMethod.POST, route + "/handoff", handOffBody(id, "")).get("detail").asString())
          .isEqualTo("The run is on Implementation. Its work is handed off on Hand off, once it is reported and "
              + "checked.");
      JsonNode plan = api.ok(route + "/handoff/plan");
      String repoId = plan.at("/repositories/0/id").asString();
      var merge = JSON.createObjectNode().put("headSha", plan.get("localMergeHeadSha").asString())
          .put("treeSha", plan.get("treeSha").asString());
      merge.putObject("targets").putObject(repoId).put("branch", "main").put("sha", base);
      assertThat(api.expect(409, HttpMethod.POST, route + "/merge", merge).get("title").asString())
          .isEqualTo("Not on Hand off");
      var publish = JSON.createObjectNode().put("action", "pr").put("agentGeneration", run(id).get("agentGeneration")
          .asLong()).put("headSha", plan.get("headSha").asString()).put("treeSha", plan.get("treeSha").asString());
      publish.putObject("targets").putObject(repoId).put("branch", "main").put("sha", base);
      assertThat(api.expect(409, HttpMethod.POST, route + "/agent-publication", publish).get("title").asString())
          .isEqualTo("Not on Hand off");
      assertThat(TestRepos.GIT.run(bare, "rev-parse", "--verify", "--quiet", "refs/heads/" + run(id).get("branch")
          .asString()).ok()).as("nothing was pushed").isFalse();

      say(id, WORK);
      awaitRun(id, r -> "hand-off".equals(r.at("/pipeline/stage").asString()) && idle(r), "the work on Hand off");
      // The agent opens the pull request from Hand off; its turn leaves the work where it is.
      JsonNode review = api.ok(route + "/handoff/plan");
      publish.put("agentGeneration", run(id).get("agentGeneration").asLong())
          .put("headSha", review.get("headSha").asString()).put("treeSha", review.get("treeSha").asString());
      api.expect(200, HttpMethod.POST, route + "/agent-publication", publish);
      JsonNode after = awaitRun(id, r -> idle(r) && said(id).contains("unknown Create a pull request"),
          "the agent's turn");
      assertThat(after.at("/pipeline/stage").asString()).isEqualTo("hand-off");
      assertThat(after.at("/pipeline/round").asInt()).isOne();
      assertThat(after.at("/pipeline/waiting").isNull()).isTrue();
      assertThat(stageItems(id)).doesNotContain("Back to Implementation with your message");
      // Another message of the person's still takes the work back.
      say(id, "say Keep the old rounding for refunds made before 2026");
      assertThat(awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == 2, "the work again")
          .at("/pipeline/stage").asString()).isEqualTo("implementation");
    } finally {
      noOrigin();
    }
  }

  // ── Close ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Close reads the pull requests now, as its watch does every minute. */
  private static void follow() {
    core.bean(RunService.class).followClose();
  }

  /**
   * The pull request gh shows: #42 of acme/shop from {@code branch}, {@code state} OPEN, MERGED or CLOSED, with CI on
   * its head {@code passed}, {@code failed} or still running.
   */
  private static void pullRequest(String branch, String state, String ci) throws IOException {
    pullRequest(branch, state, ci, "2026-01-02T03:04:05Z");
  }

  /** The pull request, merged at {@code mergedAt} when its state is MERGED. */
  private static void pullRequest(String branch, String state, String ci, String mergedAt) throws IOException {
    String rollup = switch (ci) {
      case "passed" -> "[{\"__typename\":\"CheckRun\",\"status\":\"COMPLETED\",\"conclusion\":\"SUCCESS\"}]";
      case "failed" -> "[{\"__typename\":\"CheckRun\",\"status\":\"COMPLETED\",\"conclusion\":\"FAILURE\"}]";
      default -> "[{\"__typename\":\"CheckRun\",\"status\":\"IN_PROGRESS\",\"conclusion\":\"\"}]";
    };
    boolean merged = "MERGED".equals(state);
    stageFile("gh-pr.json", "{\"number\":42,\"url\":\"https://github.com/acme/shop/pull/42\",\"state\":\"" + state
        + "\",\"baseRefName\":\"main\",\"headRefName\":\"" + branch + "\",\"isCrossRepository\":false,"
        + "\"headRefOid\":\"" + "a".repeat(40) + "\",\"mergedAt\":" + (merged ? "\"" + mergedAt + "\"" : "null")
        + ",\"mergeCommit\":" + (merged ? "{\"oid\":\"" + "b".repeat(40) + "\"}" : "null")
        + ",\"statusCheckRollup\":" + rollup + "}");
  }

  /** CI on the merge, as gh's check runs of a commit show it. */
  private static void mainCi(String conclusion) throws IOException {
    stageFile("gh-checks.json", "{\"check_runs\":[{\"status\":\"completed\",\"conclusion\":\"" + conclusion + "\"}]}");
  }

  /** The run as the list of runs shows it. */
  private static JsonNode listed(String id) {
    for (JsonNode r : api.ok("/api/development/runs")) {
      if (id.equals(r.get("id").asString())) {
        return r;
      }
    }
    throw new AssertionError("Run " + id + " isn't in the list");
  }

  private static JsonNode close(JsonNode run) {
    return stage(run.get("pipeline"), "close");
  }

  /** What Close last read of the pull requests: the report of its merge part. */
  private static JsonNode mergeRead(JsonNode run) {
    for (JsonNode part : close(run).get("parts")) {
      if ("merge".equals(part.get("part").asString())) {
        return part.get("report");
      }
    }
    throw new AssertionError("No merge part in " + close(run));
  }

  private static JsonNode closed(String id) {
    try {
      return awaitRun(id, r -> "done".equals(close(r).get("state").asString()) && !UNFINISHED.contains(r.get("state")
          .asString()), "the task closed");
    } catch (AssertionError e) {
      // What the agent said tells a turn that didn't report from one that never came.
      throw new AssertionError(e.getMessage() + "\nThe agent said:\n" + said(id), e);
    }
  }

  private static final String NO_RULE = "{\"why\":\"The task fixed one rounding call and taught nothing general\"}";

  @Test
  void aMergedPullRequestGoesOnToTheTestEnvironmentAndARetrospectiveWithoutARuleClosesTheTask() throws Exception {
    stageFile("test-plan.json", TEST_PLAN);
    checksPass();
    String id = startWorking(CHANGE);
    awaitRun(id, r -> "hand-off".equals(r.at("/pipeline/stage").asString()) && idle(r), "the work on Hand off");
    origin("https://github.com/acme/shop.git");
    String route = "/api/development/runs/" + id;
    try {
      JsonNode done = handOff(id, "");
      String branch = stage(done.at("/run/pipeline"), "hand-off").at("/report/branch").asString();
      assertThat(api.expect(409, HttpMethod.POST, route + "/close/merged", null).get("detail").asString())
          .isEqualTo("GateRook reads this pull request itself.");

      // Open, with CI running: Close follows it.
      pullRequest(branch, "OPEN", "running");
      follow();
      JsonNode open = run(id);
      assertThat(close(open).get("summary").asString()).isEqualTo("Waits for the merge");
      assertThat(open.at("/pipeline/waiting").isNull()).isTrue();
      assertThat(parts(open, "close")).containsExactly("1 merge waiting Waits for the merge");
      assertThat(Files.readAllLines(base.resolve("bin/gh-args.txt"))).startsWith("pr", "view", "42");
      assertThat(close(listed(id)).get("state").asString()).as("a list tells a task that waits from a closed one")
          .isEqualTo("current");
      assertThat(open.get("watchingPullRequest").asBoolean()).isTrue();
      int agents = lines(runDir(id).resolve("launches.jsonl")).size();
      JsonNode paused = api.expect(200, HttpMethod.POST, route + "/stop", null);
      assertThat(paused.get("state").asString()).isEqualTo("stopped");
      assertThat(paused.get("watchingPullRequest").asBoolean()).isFalse();
      core.jdbc().update("update development_run set waiting = null where id = ?", id);
      api.expect(409, HttpMethod.POST, route + "/resume?continueStage=true", null);
      core.jdbc().update("update development_run set waiting = ? where id = ?", open.get("state").asString(), id);
      Files.delete(base.resolve("bin/gh-args.txt"));
      follow();
      assertThat(base.resolve("bin/gh-args.txt")).doesNotExist();
      JsonNode resumed = api.expect(200, HttpMethod.POST, route + "/resume?continueStage=true", null);
      assertThat(resumed.get("state").asString()).isEqualTo(open.get("state").asString());
      assertThat(resumed.get("watchingPullRequest").asBoolean()).isTrue();
      assertThat(lines(runDir(id).resolve("launches.jsonl"))).hasSize(agents);

      // Merged a minute ago, CI on main still running beside a run a newer push cancelled: Close waits for CI.
      pullRequest(branch, "MERGED", "passed", java.time.Instant.now().minusSeconds(60).toString());
      stageFile("gh-checks.json", "{\"check_runs\":[{\"status\":\"in_progress\",\"conclusion\":null},"
          + "{\"status\":\"completed\",\"conclusion\":\"cancelled\"}]}");
      follow();
      JsonNode running = run(id);
      assertThat(running.at("/pipeline/waiting").isNull()).as("nothing for the person yet").isTrue();
      assertThat(parts(running, "close")).containsExactly(
          "1 merge waiting Pull request #42 merged · waits for CI on main");
      assertThat(mergeRead(running).at("/pulls/0/mainCi").asString()).isEqualTo("pending");

      // Still running two hours after the merge: Close stops waiting for it and says so, and the test plan's case for
      // the test environment waits for one click.
      pullRequest(branch, "MERGED", "passed");
      follow();
      JsonNode merged = run(id);
      assertThat(merged.at("/pipeline/waiting").asString()).isEqualTo("environment");
      assertThat(mergeRead(merged).at("/pulls/0/mainCi").asString()).isEqualTo("unfinished");
      assertThat(close(merged).get("summary").asString()).isEqualTo("Pull request #42 merged");
      assertThat(stageItems(id)).contains("Pull request #42 merged");
      assertThat(merged.get("state").asString()).as("nothing runs until the person asks").isEqualTo("handed-off");

      stageFile("environment.json", "{\"cases\":[{\"case\":\"Refunds round the same on the test environment\","
          + "\"result\":\"passed\",\"evidence\":\"Refund 17 shows 0.01 on the test environment\"}]}");
      stageFile("retro.json", NO_RULE);
      api.expect(200, HttpMethod.POST, route + "/close/environment", null);
      JsonNode over = closed(id);
      assertThat(over.get("state").asString()).isEqualTo("handed-off");
      assertThat(states(over.get("pipeline"))).contains("hand-off:done", "close:done");
      assertThat(over.at("/pipeline/done").asInt()).isEqualTo(over.at("/pipeline/total").asInt());
      assertThat(close(over).get("summary").asString()).isEqualTo("Closed");
      assertThat(parts(over, "close")).contains("1 merge done Pull request #42 merged",
          "1 environment done 1 case passed on the test environment", "1 retro done No rule suggested",
          "1 main done Closed");
      JsonNode inList = close(listed(id));
      assertThat(inList.get("state").asString()).isEqualTo("done");
      assertThat(inList.get("summary").asString()).isEqualTo("Closed");
      assertThat(inList.get("report").isNull()).isTrue();
      assertThat(inList.get("parts")).isEmpty();
      assertThat(stageItems(id)).containsSubsequence("Pull request #42 merged",
          "You started the check on the test environment", "1 case passed on the test environment",
          "Retrospective: no rule suggested", "Task closed");
      // GateRook's own turns of the run's session asked for both, with the skills they use.
      assertThat(toldAgent(id, "The work is merged, and the person asked you to check it")).singleElement()
          .asString().contains("1. Refunds round the same on the test environment", "/ecc:browser-qa",
              "report_environment");
      assertThat(toldAgent(id, "The work on PAY-311 is merged and checked")).singleElement().asString()
          .contains("/ecc:rules-distill", "report_retro");

      // A closed task takes nothing more: another run works on it again.
      assertThat(api.expect(409, HttpMethod.POST, route + "/resume", null).get("title").asString())
          .isEqualTo("Task closed");
      assertThat(api.expect(409, HttpMethod.POST, route + "/messages",
          "{\"text\":\"say One more thing\",\"resumeIfNeeded\":true}").get("title").asString()).isEqualTo("Task closed");
      follow();
      assertThat(run(id).at("/pipeline/stage").asString()).isEqualTo("close");
    } finally {
      noOrigin();
    }
  }

  @Test
  void ciThatFailsOnThePullRequestWaitsForThePersonWhoClosesTheTaskAnyway() throws Exception {
    String id = readyToHandOff();
    origin("https://github.com/acme/shop.git");
    String route = "/api/development/runs/" + id;
    try {
      String branch = stage(handOff(id, "").at("/run/pipeline"), "hand-off").at("/report/branch").asString();
      pullRequest(branch, "OPEN", "failed");
      follow();
      follow();
      JsonNode failed = run(id);
      assertThat(failed.at("/pipeline/waiting").asString()).isEqualTo("failed");
      assertThat(close(failed).get("summary").asString()).isEqualTo("CI failed on pull request #42.");
      assertThat(stageItems(id)).as("said once").containsOnlyOnce("CI failed on pull request #42.");
      assertThat(api.expect(409, HttpMethod.POST, route + "/close/environment", null).get("title").asString())
          .isEqualTo("Nothing to do");

      JsonNode over = api.expect(200, HttpMethod.POST, route + "/close/anyway", null);
      assertThat(close(over).get("state").asString()).isEqualTo("done");
      assertThat(close(over).get("summary").asString()).isEqualTo("Closed by you after a failure");
      assertThat(close(over).at("/report/failure").asString()).isEqualTo("CI failed on pull request #42.");
      assertThat(over.get("state").asString()).isEqualTo("handed-off");
      assertThat(stageItems(id)).contains("You closed the task after the failure");
      api.expect(409, HttpMethod.POST, route + "/close/anyway", null);
    } finally {
      noOrigin();
    }
  }

  @Test
  void aFailureThatClearsOnGitHubLetsCloseGoOnByItselfAndSaysSo() throws Exception {
    String id = readyToHandOff();
    origin("https://github.com/acme/shop.git");
    try {
      String branch = stage(handOff(id, "").at("/run/pipeline"), "hand-off").at("/report/branch").asString();
      assertThat(attention()).as("handed off, Close follows the pull request").isZero();
      assertThat(sidebarTasks()).isEmpty();
      pullRequest(branch, "OPEN", "failed");
      follow();
      assertThat(run(id).at("/pipeline/waiting").asString()).isEqualTo("failed");
      // The failure is the person's to decide, after the hand-off too: it counts, and the sidebar lists its task.
      assertThat(attention()).isOne();
      assertThat(sidebarTasks()).containsExactly("PAY-311");

      // CI passes when it runs again: the decision is no longer the person's, and the conversation says why.
      pullRequest(branch, "OPEN", "passed");
      follow();
      JsonNode again = run(id);
      assertThat(again.at("/pipeline/waiting").isNull()).isTrue();
      assertThat(close(again).get("summary").asString()).isEqualTo("Waits for the merge");
      assertThat(attention()).isZero();
      assertThat(sidebarTasks()).isEmpty();
      assertThat(stageItems(id)).containsSubsequence("CI failed on pull request #42.",
          "CI passed when it ran again, and Close goes on");

      // Closed without a merge, then reopened: the same.
      pullRequest(branch, "CLOSED", "passed");
      follow();
      assertThat(run(id).at("/pipeline/waiting").asString()).isEqualTo("failed");
      pullRequest(branch, "OPEN", "passed");
      follow();
      assertThat(run(id).at("/pipeline/waiting").isNull()).isTrue();
      assertThat(stageItems(id)).containsSubsequence("Pull request #42 was closed without a merge.",
          "The pull request was reopened, and Close goes on");
    } finally {
      noOrigin();
    }
  }

  @Test
  void readsThatKeepFailingOnCloseAskForTheMarkAndStopCountingAtTheLimit() throws Exception {
    String id = readyToHandOff();
    origin("https://github.com/acme/shop.git");
    try {
      String branch = stage(handOff(id, "").at("/run/pipeline"), "hand-off").at("/report/branch").asString();
      pullRequest(branch, "OPEN", "passed");
      follow();
      assertThat(close(run(id)).get("summary").asString()).isEqualTo("Waits for the merge");

      // gh signs out: Close keeps the pull request it last read and why the reads fail, and asks for the mark at the limit.
      stageFile("gh-read.fail", "");
      follow();
      assertThat(run(id).at("/pipeline/waiting").isNull()).as("one read may fail for a moment").isTrue();
      follow();
      follow();
      JsonNode stuck = run(id);
      assertThat(stuck.at("/pipeline/waiting").asString()).isEqualTo("merge");
      assertThat(close(stuck).at("/report/problem").asString()).contains("gh auth login");
      assertThat(close(stuck).at("/report/failures").asInt()).isEqualTo(3);
      assertThat(close(stuck).at("/report/pulls/0/number").asInt()).isEqualTo(42);
      follow();
      assertThat(close(run(id)).at("/report/failures").asInt()).as("it stops at the limit").isEqualTo(3);

      // gh reads again: the ask goes, and Close follows the pull request on its own.
      stageFile("gh-read.fail", null);
      follow();
      JsonNode reading = run(id);
      assertThat(reading.at("/pipeline/waiting").isNull()).isTrue();
      assertThat(close(reading).at("/report/problem").isMissingNode()).isTrue();
      assertThat(close(reading).at("/report/failures").isMissingNode()).isTrue();
    } finally {
      noOrigin();
    }
  }

  @Test
  void aPullRequestClosedWithoutAMergeSendsTheRunBackToImplementationInOneClick() throws Exception {
    String id = readyToHandOff();
    origin("https://github.com/acme/shop.git");
    String route = "/api/development/runs/" + id;
    try {
      String branch = stage(handOff(id, "").at("/run/pipeline"), "hand-off").at("/report/branch").asString();
      pullRequest(branch, "CLOSED", "passed");
      follow();
      assertThat(close(run(id)).get("summary").asString()).isEqualTo("Pull request #42 was closed without a merge.");

      api.expect(200, HttpMethod.POST, route + "/close/back", null);
      JsonNode back = awaitRun(id, r -> waits(r, "work") && r.at("/pipeline/round").asInt() == 2, "the work again");
      assertThat(back.at("/pipeline/stage").asString()).isEqualTo("implementation");
      assertThat(states(back.get("pipeline"))).contains("implementation:current", "hand-off:pending", "close:pending");
      assertThat(parts(back, "close")).containsExactly("1 merge ended Pull request #42 was closed without a merge.");
      assertThat(stageItems(id)).contains("You sent the run back to Implementation");
      assertThat(toldAgent(id, "Close failed for the work you handed off: Pull request #42 was closed without a "
          + "merge.")).singleElement().asString().contains("/ecc:verification-loop", "report_work");
      // Nothing follows the old round any more.
      follow();
      assertThat(run(id).at("/pipeline/stage").asString()).isEqualTo("implementation");
    } finally {
      noOrigin();
    }
  }

  @Test
  void aPullRequestOpenedFromTheComparePageIsFoundByItsBranchAndTheRetrospectiveStartsOnItsOwn() throws Exception {
    stageFile("gh-create.fail", "");
    String id = readyToHandOff();
    origin("https://github.com/acme/shop.git");
    String route = "/api/development/runs/" + id;
    try {
      JsonNode done = handOff(id, "");
      assertThat(done.at("/handoff/compareUrl").asString()).startsWith("https://github.com/acme/shop/compare/");
      assertThat(done.at("/run/pipeline/stage").asString()).isEqualTo("close");
      String branch = stage(done.at("/run/pipeline"), "hand-off").at("/report/branch").asString();
      follow();
      assertThat(close(run(id)).get("summary").asString()).isEqualTo("Waits for the pull request to be opened");
      assertThat(Files.readAllLines(base.resolve("bin/gh-args.txt"))).startsWith("pr", "list")
          .contains("--head=" + branch);
      String links = "/internal/development-runs/" + id + "/pull-request-url";
      api.expect(404, HttpMethod.GET, links, null);

      // The person opens it from the compare page: Close follows it, and the desktop app opens it as the hand-off's.
      pullRequest(branch, "OPEN", "passed");
      follow();
      assertThat(close(run(id)).get("summary").asString()).isEqualTo("Waits for the merge");
      String folder = done.at("/handoff/repositories/0/id").asString();
      assertThat(api.ok(links + "?folderId=" + folder).get("url").asString())
          .isEqualTo("https://github.com/acme/shop/pull/42");
      assertThat(api.ok(links).get("url").asString()).isEqualTo("https://github.com/acme/shop/pull/42");
      api.expect(404, HttpMethod.GET, links + "?folderId=unknown", null);

      // Merged without a case for the test environment: the retrospective starts, and suggests a rule.
      stageFile("retro.json", "{\"rule\":\"Round money half up in the one helper for it\",\"why\":\"The checks "
          + "sent a rounding bug back\"}");
      pullRequest(branch, "MERGED", "passed");
      mainCi("success");
      follow();
      JsonNode rule = awaitRun(id, r -> waits(r, "rule"), "the rule");
      assertThat(close(rule).get("summary").asString()).isEqualTo("1 rule suggested");
      assertThat(close(rule).at("/report/rule").asString()).isEqualTo("Round money half up in the one helper for it");
      assertThat(stageItems(id)).containsSubsequence("Pull request #42 merged", "Retrospective: 1 rule suggested");

      JsonNode over = api.expect(200, HttpMethod.POST, route + "/close/rule/skip", null);
      assertThat(close(over).get("summary").asString()).isEqualTo("Closed · the rule was skipped");
      assertThat(closed(id).get("state").asString()).isEqualTo("handed-off");
    } finally {
      noOrigin();
    }
  }

  @Test
  void aRuleTheRetrospectiveSuggestsJoinsTheProjectsRulesAndTheNextRunsFirstMessage() throws Exception {
    String id = readyToHandOff();
    origin("https://github.com/acme/shop.git");
    String route = "/api/development/runs/" + id;
    String scopes = "/api/development/connections/" + connection + "/scopes";
    try {
      JsonNode done = handOff(id, "");
      String branch = stage(done.at("/run/pipeline"), "hand-off").at("/report/branch").asString();
      api.expect(409, HttpMethod.POST, route + "/close/rule/add", null);
      stageFile("retro.json", "{\"rule\":\"Round money half up in the one helper for it\",\"why\":\"The checks "
          + "sent a rounding bug back\"}");
      pullRequest(branch, "MERGED", "passed");
      mainCi("success");
      follow();
      awaitRun(id, r -> waits(r, "rule"), "the rule");
      // The alert knows what adding it does: PAY has no rule yet and keeps up to 30. A list doesn't read them.
      JsonNode room = run(id).get("projectRules");
      assertThat(room.get("count").asInt()).isZero();
      assertThat(room.get("max").asInt()).isEqualTo(30);
      assertThat(room.get("has").asBoolean()).isFalse();
      assertThat(listed(id).path("projectRules").isNull() || listed(id).path("projectRules").isMissingNode()).isTrue();

      JsonNode over = api.expect(200, HttpMethod.POST, route + "/close/rule/add", null);
      assertThat(over.path("projectRules").isNull() || over.path("projectRules").isMissingNode()).isTrue();
      assertThat(close(over).get("summary").asString()).isEqualTo("Closed · 1 rule added to the project");
      assertThat(closed(id).get("state").asString()).isEqualTo("handed-off");
      assertThat(stageItems(id)).contains("Task closed · the rule was added to the project");
      assertThat(api.expect(409, HttpMethod.POST, route + "/close/rule/add", null).get("detail").asString())
          .isEqualTo("No rule waits for your decision.");
      JsonNode pay = api.ok(scopes).get(0);
      assertThat(pay.get("rules")).singleElement().satisfies(rule -> {
        assertThat(rule.get("text").asString()).isEqualTo("Round money half up in the one helper for it");
        assertThat(rule.get("from").asString()).isEqualTo("PAY-311");
      });

      // The next run on PAY gets it at the end of its first message, which the person sees before it starts.
      JsonNode next = api.expect(200, HttpMethod.POST, "/api/development/runs/preview", "{\"connection\":\""
          + connection + "\",\"key\":\"PAY-311\",\"agent\":\"claude-code\"}");
      assertThat(next.get("rules").asInt()).isEqualTo(1);
      assertThat(next.get("message").asString()).endsWith("""

          Rules for PAY that the person added from earlier tasks. Follow them in this task:
          - Round money half up in the one helper for it""");

      // A later run on PAY: its retrospective hears the rule PAY has, and when it suggests the same words again, in
      // another case and spacing, the alert knows and adding it keeps one copy.
      String again = readyToHandOff();
      String second = stage(handOff(again, "").at("/run/pipeline"), "hand-off").at("/report/branch").asString();
      stageFile("retro.json", "{\"rule\":\"round money  half up in the one helper for it\",\"why\":\"Again\"}");
      pullRequest(second, "MERGED", "passed");
      follow();
      awaitRun(again, r -> waits(r, "rule"), "the same rule");
      assertThat(toldAgent(again, "The work on PAY-311 is merged and checked")).singleElement().asString()
          .endsWith("PAY has these rules for agents already. Don't suggest one of them again:\n"
              + "- Round money half up in the one helper for it");
      JsonNode has = run(again).get("projectRules");
      assertThat(has.get("count").asInt()).isEqualTo(1);
      assertThat(has.get("has").asBoolean()).isTrue();
      JsonNode kept = api.expect(200, HttpMethod.POST, "/api/development/runs/" + again + "/close/rule/add", null);
      assertThat(close(kept).get("summary").asString()).isEqualTo("Closed · the project already had the rule");
      assertThat(stageItems(again)).contains("Task closed · the project already had the rule");
      assertThat(api.ok(scopes).get(0).get("rules")).hasSize(1);
    } finally {
      noOrigin();
      JsonNode pay = api.ok(scopes).get(0);
      api.expect(200, HttpMethod.PUT, scopes, "{\"scope\":\"PAY\",\"baseBranch\":\"main\",\"version\":"
          + pay.get("version").asLong() + ",\"rules\":[]}");
    }
  }

  @Test
  void aPullRequestGateRookCantReadIsMarkedMergedByThePersonOnHandOff() throws Exception {
    String id = readyToHandOff();
    origin("https://git.example.test/acme/shop.git");
    String route = "/api/development/runs/" + id;
    try {
      JsonNode pushed = handOff(id, "").at("/run/pipeline");
      assertThat(pushed.get("stage").asString()).as("no way to open one here").isEqualTo("hand-off");
      assertThat(api.expect(409, HttpMethod.POST, route + "/close/merged", null).get("title").asString())
          .isEqualTo("Nothing to mark");
      follow();
      JsonNode waiting = stage(run(id).get("pipeline"), "hand-off");
      assertThat(waiting.at("/report/unreadable").asBoolean()).isTrue();

      stageFile("retro.json", NO_RULE);
      JsonNode marked = api.expect(200, HttpMethod.POST, route + "/close/merged", null);
      assertThat(stage(marked.get("pipeline"), "hand-off").get("summary").asString()).isEqualTo("Marked merged by you");
      JsonNode over = closed(id);
      assertThat(parts(over, "close")).contains("1 merge done Marked merged by you", "1 retro done No rule suggested");
      assertThat(stageItems(id)).contains("You marked the work merged", "Task closed");
    } finally {
      noOrigin();
    }
  }

  @Test
  void aGitHubConnectionOnTheOriginsHostReadsThePullRequestAndItsCiAndGhIsNeverAsked() throws Exception {
    String token = "github_pat_11RUNSTAGES0abcdefghij123456789zz";
    try (TrackerServer gitHub = new TrackerServer()) {
      String web = gitHub.address();
      String head = "c".repeat(40);
      String merge = "d".repeat(40);
      gitHub.on("GET", "/api/v3/user", r -> ("Bearer " + token).equals(r.getHeaders().get("Authorization"))
          ? TrackerServer.json(200, "{\"login\":\"ada\",\"name\":\"Ada\"}") : TrackerServer.json(401, "{}"));
      String gitHubConnection = api.expect(201, HttpMethod.POST, "/api/development/connections", "{\"kind\":"
          + "\"github\",\"name\":\"work-github\",\"baseUrl\":\"" + web + "\",\"fields\":{\"token\":\"" + token + "\"}}")
          .get("id").asString();
      gitHub.json("POST", "/api/v3/repos/acme/shop/pulls", 201, "{\"number\":42,\"html_url\":\"" + web
          + "/acme/shop/pull/42\"}");
      // The pull request as GitHub has it now: by its number, or in the list of its branch.
      String[] pull = {null};
      gitHub.on("GET", "/api/v3/repos/acme/shop/pulls", r -> TrackerServer.json(200, r.getUrl().encodedPath()
          .endsWith("/pulls") ? "[" + (pull[0] == null ? "" : pull[0]) + "]" : pull[0]));
      // CI on the head passed; on the merge, the token may not read it, as a token without access to checks.
      gitHub.on("GET", "/api/v3/repos/acme/shop/commits/", r -> r.getUrl().encodedPath().contains(merge)
          ? TrackerServer.json(403, "{\"message\":\"Resource not accessible by personal access token\"}")
          : TrackerServer.json(200, r.getUrl().encodedPath().endsWith("/status") ? "{\"statuses\":[]}"
              : "{\"check_runs\":[{\"status\":\"completed\",\"conclusion\":\"success\"}]}"));
      String id = readyToHandOff();
      origin("https://" + URI.create(web).getHost() + "/acme/shop.git");
      try {
        JsonNode done = handOff(id, "");
        assertThat(done.at("/run/prUrl").asString()).as("opened through the connection")
            .isEqualTo(web + "/acme/shop/pull/42");
        String branch = stage(done.at("/run/pipeline"), "hand-off").at("/report/branch").asString();
        Files.deleteIfExists(base.resolve("bin/gh-args.txt"));
        String open = "{\"number\":42,\"html_url\":\"" + web + "/acme/shop/pull/42\",\"state\":\"open\",\"merged_at\":"
            + "null,\"head\":{\"ref\":\"" + branch + "\",\"sha\":\"" + head + "\",\"repo\":{\"full_name\":"
            + "\"acme/shop\"}},\"base\":{\"ref\":\"main\"}}";
        pull[0] = open;
        follow();
        JsonNode waiting = close(run(id));
        assertThat(waiting.get("summary").asString()).isEqualTo("Waits for the merge");
        assertThat(waiting.at("/report/via").asString()).isEqualTo("connection");
        assertThat(waiting.at("/report/pulls/0/ci").asString()).isEqualTo("passed");

        // Merged, with CI on the merge the token may not read: the merge counts, as CI GateRook can't read lets it
        // through. No test plan, so the retrospective follows.
        stageFile("retro.json", NO_RULE);
        pull[0] = open.replace("\"state\":\"open\",\"merged_at\":null", "\"state\":\"closed\",\"merged_at\":"
            + "\"2026-01-02T03:04:05Z\",\"merge_commit_sha\":\"" + merge + "\"");
        follow();
        JsonNode over = closed(id);
        assertThat(parts(over, "close")).contains("1 merge done Pull request #42 merged",
            "1 retro done No rule suggested");
        assertThat(mergeRead(over).at("/pulls/0/mainCi").asString()).isEqualTo("unknown");
        assertThat(mergeRead(over).has("problem")).as("not a failed read").isFalse();
        assertThat(gitHub.to("GET", "/api/v3/repos/acme/shop/commits/" + merge + "/check-runs")).isNotEmpty();
        assertThat(base.resolve("bin/gh-args.txt")).as("gh was never asked").doesNotExist();
      } finally {
        noOrigin();
        api.send(HttpMethod.DELETE, "/api/development/connections/" + gitHubConnection, null);
      }
    }
  }

  @Test
  void theWorkMergedOnThisComputerFromHandOffCountsAsMerged() throws Exception {
    String id = readyToHandOff();
    String route = "/api/development/runs/" + id;
    String head = TestRepos.git(repo, "rev-parse", "HEAD");
    String target = "close-target-" + id.substring(id.length() - 6);
    TestRepos.git(repo, "branch", target, head);
    try {
      stageFile("retro.json", NO_RULE);
      JsonNode plan = api.ok(route + "/handoff/plan");
      var merge = JSON.createObjectNode().put("headSha", plan.get("localMergeHeadSha").asString())
          .put("treeSha", plan.get("treeSha").asString());
      merge.putObject("targets").putObject(plan.at("/repositories/0/id").asString()).put("branch", target)
          .put("sha", head);
      api.expect(200, HttpMethod.POST, route + "/merge", merge);
      JsonNode over = closed(id);
      assertThat(stage(over.get("pipeline"), "hand-off").get("summary").asString())
          .isEqualTo("Merged by you on this computer");
      assertThat(parts(over, "close")).contains("1 merge done Merged on this computer");
      assertThat(stageItems(id)).contains("You merged the work on this computer", "Task closed");
    } finally {
      TestRepos.git(repo, "branch", "-D", target);
    }
  }

  @Test
  void withCloseOffAMergeOnThisComputerEndsTheRunHandedOff() throws Exception {
    // The person's merge from Hand off: nothing follows it, so the run ends handed off at once.
    String id = readyToHandOff("close");
    String route = "/api/development/runs/" + id;
    String head = TestRepos.git(repo, "rev-parse", "HEAD");
    String target = "off-target-" + id.substring(id.length() - 6);
    TestRepos.git(repo, "branch", target, head);
    String agents = "off-agent-" + id.substring(id.length() - 6);
    TestRepos.git(repo, "branch", agents, head);
    try {
      JsonNode plan = api.ok(route + "/handoff/plan");
      var merge = JSON.createObjectNode().put("headSha", plan.get("localMergeHeadSha").asString())
          .put("treeSha", plan.get("treeSha").asString());
      merge.putObject("targets").putObject(plan.at("/repositories/0/id").asString()).put("branch", target)
          .put("sha", head);
      api.expect(200, HttpMethod.POST, route + "/merge", merge);
      JsonNode over = run(id);
      assertThat(over.get("state").asString()).isEqualTo("handed-off");
      assertThat(over.get("endedAt").isNull()).isFalse();
      assertThat(stage(over.get("pipeline"), "hand-off").get("summary").asString())
          .isEqualTo("Merged by you on this computer");
      assertThat(close(over).get("state").asString()).isEqualTo("skipped");
      assertThat(stageItems(id)).contains("You merged the work on this computer");

      // The agent's merge in the turn that reports the work, with the checks off too: the run ends with that turn.
      checksPass();
      String agentId = startWorking(CHANGE + "\nreport merge_branch {\"target\":\"" + agents + "\"}", "test-plan",
          "checks", "close");
      JsonNode ask = awaitItem(agentId, "permission", i -> "waiting".equals(i.at("/payload/state").asString()));
      api.expect(200, HttpMethod.POST, "/api/development/runs/" + agentId + "/permissions/"
          + ask.get("itemId").asString(), "{\"optionId\":\"allow\"}");
      JsonNode ended = awaitRun(agentId, r -> "handed-off".equals(r.get("state").asString()),
          "the run handed off after the agent's turn");
      assertThat(stage(ended.get("pipeline"), "hand-off").get("summary").asString())
          .isEqualTo("Merged by the agent on this computer");
      assertThat(TestRepos.git(repo, "rev-parse", agents)).isNotEqualTo(head);
      assertThat(said(agentId)).contains("The work is handed off, and nothing follows it: the run ends with your turn.");
      assertThat(stageItems(agentId)).contains("Claude Code merged the work on this computer");
    } finally {
      TestRepos.git(repo, "branch", "-D", target);
      TestRepos.git(repo, "branch", "-D", agents);
    }
  }

  @Test
  void theAgentBringsABranchInOnlyWhileItWorksAndMergesOnlyOnHandOffWhereItsMergeHandsTheWorkOff() throws Exception {
    checksPass();
    // The agent's turn ends without its report: the work is still being made.
    String id = startWorking("write fix.txt round half up", "test-plan");
    awaitRun(id, r -> "implementation".equals(r.at("/pipeline/stage").asString()) && idle(r), "the work made");
    String route = "/api/development/runs/" + id;
    String head = TestRepos.git(repo, "rev-parse", "HEAD");
    String target = "agent-target-" + id.substring(id.length() - 6);
    TestRepos.git(repo, "branch", target, head);
    String branch = "{\"target\":\"" + target + "\"}";
    Tickets tickets = Tickets.of(runDir(id));
    try {
      // While the work is made a branch comes in, but nothing goes out: what is merged waits for Hand off.
      assertThat(tickets.tool("update_from_branch", branch).path("next").asString())
          .isEqualTo("The task branch already held " + target + ".");
      assertThat(tickets.refusal("merge_branch", branch)).isEqualTo("Nothing was merged: the run is on "
          + "Implementation. The work is merged on Hand off, once it is reported and checked, and the person chooses "
          + "there how it is handed off: report it with report_work when it is done.");
      assertThat(TestRepos.git(repo, "rev-parse", target)).isEqualTo(head);
      assertThat(items(id, "permission")).as("a merge the stages refuse asks the person nothing").isEmpty();

      // Reported and checked, the work stays on Hand off as it was checked: no branch comes into it.
      say(id, WORK);
      awaitRun(id, r -> "hand-off".equals(r.at("/pipeline/stage").asString()) && idle(r), "the work on Hand off");
      assertThat(tickets.refusal("update_from_branch", branch)).isEqualTo("Nothing was brought in: the work is "
          + "handed off as it was checked. Bring a branch in on Implementation, where the person's next message takes "
          + "the run back, and the checks run again after it.");

      // The agent's merge, which the person allows in Edit mode, hands the work off: Close counts it merged.
      stageFile("retro.json", "{\"rule\":\"Merge only on Hand off\",\"why\":\"The agent tried it early\"}");
      CompletableFuture<JsonNode> merging = CompletableFuture.supplyAsync(() -> {
        try {
          return tickets.tool("merge_branch", branch);
        } catch (IOException | InterruptedException e) {
          throw new CompletionException(e);
        }
      });
      JsonNode ask = awaitItem(id, "permission", i -> "waiting".equals(i.at("/payload/state").asString()));
      api.expect(200, HttpMethod.POST, route + "/permissions/" + ask.get("itemId").asString(),
          "{\"optionId\":\"allow\"}");
      assertThat(merging.get(30, TimeUnit.SECONDS).path("message").asString()).startsWith("Merged ")
          .endsWith(" The work is handed off: GateRook tells you if Close needs you.");
      assertThat(TestRepos.git(repo, "rev-parse", target)).isNotEqualTo(head);
      JsonNode onClose = awaitRun(id, r -> waits(r, "rule") && idle(r), "the rule");
      assertThat(stage(onClose.get("pipeline"), "hand-off").get("summary").asString())
          .isEqualTo("Merged by the agent on this computer");
      assertThat(parts(onClose, "close")).contains("1 merge done Merged on this computer");
      assertThat(stageItems(id)).contains("Claude Code merged the work on this computer");

      // Handed off, the run's work takes nothing more in and gives nothing more out, from the agent or the person.
      assertThat(tickets.refusal("merge_branch", branch)).isEqualTo("Nothing was merged: the work was handed off. "
          + "A change goes back to Implementation with the person's next message, and the checks run again before "
          + "the next hand-off.");
      assertThat(tickets.refusal("update_from_branch", branch)).isEqualTo("Nothing was brought in: the work was "
          + "handed off. Bring a branch in on Implementation, where the person's next message takes the run back, "
          + "and the checks run again after it.");
      String repoId = api.ok(route + "/handoff/plan").at("/repositories/0/id").asString();
      JsonNode refused = api.expect(409, HttpMethod.POST, route + "/bring-in", Map.of("repository", repoId,
          "branch", target, "sha", TestRepos.git(repo, "rev-parse", target)));
      assertThat(refused.get("title").asString()).isEqualTo("Not on Close");
      assertThat(refused.get("detail").asString()).isEqualTo("Nothing was brought in: the work was handed off. "
          + "Write to the agent to bring it in: the run goes back to Implementation, and the checks run again.");
      api.expect(200, HttpMethod.POST, route + "/close/rule/skip", null);
      assertThat(close(closed(id)).get("summary").asString()).isEqualTo("Closed · the rule was skipped");
    } finally {
      TestRepos.git(repo, "branch", "-D", target);
    }
  }

  @Test
  void aPullRequestTheAgentWasAskedToOpenIsFoundByItsBranchAndCloseFollowsIt() throws Exception {
    String id = readyToHandOff();
    origin("https://github.com/acme/shop.git");
    String baseSha = TestRepos.git(repo, "rev-parse", "HEAD");
    TestRepos.git(repo, "update-ref", "refs/remotes/origin/main", baseSha);
    String route = "/api/development/runs/" + id;
    try {
      JsonNode plan = api.ok(route + "/handoff/plan");
      var publish = JSON.createObjectNode().put("action", "pr").put("agentGeneration", run(id).get("agentGeneration")
          .asLong()).put("headSha", plan.get("headSha").asString()).put("treeSha", plan.get("treeSha").asString());
      publish.putObject("targets").putObject(plan.at("/repositories/0/id").asString()).put("branch", "main")
          .put("sha", baseSha);
      api.expect(200, HttpMethod.POST, route + "/agent-publication", publish);
      JsonNode asked = awaitRun(id, r -> idle(r) && said(id).contains("unknown Create a pull request"),
          "the agent's turn");
      JsonNode handOff = stage(asked.get("pipeline"), "hand-off");
      assertThat(handOff.get("summary").asString()).isEqualTo("The agent was asked to open the pull request");
      assertThat(handOff.get("outcome").asString()).isEqualTo("waiting");

      pullRequest(asked.get("branch").asString(), "OPEN", "running");
      follow();
      JsonNode opened = run(id);
      assertThat(opened.at("/pipeline/stage").asString()).isEqualTo("close");
      assertThat(stage(opened.get("pipeline"), "hand-off").get("summary").asString())
          .isEqualTo("By the agent · pull request #42");
      assertThat(opened.get("prUrl").asString()).isEqualTo("https://github.com/acme/shop/pull/42");
      assertThat(close(opened).get("summary").asString()).isEqualTo("Waits for the merge");
      assertThat(stageItems(id)).contains("Pull request #42 was opened");
    } finally {
      noOrigin();
    }
  }
}
