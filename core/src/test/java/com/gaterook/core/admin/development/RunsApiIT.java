package com.gaterook.core.admin.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.development.RunService;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.development.internal.agents.AgentAccounts;
import com.gaterook.core.development.internal.git.TestRepos;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.session.FakeAgent;
import com.gaterook.core.development.internal.session.FakeClaude;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.FileGrants;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.LaunchSecret;
import com.gaterook.core.platform.SettingStore;
import com.gaterook.core.platform.TestGateway;
import com.gaterook.core.platform.TestHttp;
import com.gaterook.testfixtures.TestCore;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalLong;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;
import java.util.stream.Stream;
import mockwebserver3.MockResponse;
import mockwebserver3.RecordedRequest;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.springframework.http.HttpMethod;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Runs end to end through the admin API: a mock Jira and GitHub, a real git repository and a fake Claude Code and
 * GitHub CLI. Preview, start, the worktree, items in order, permissions and questions with the person, stale answers,
 * modes, interrupt, stop, restart, tampering and masking; endpoint tokens and approvals, attachments, how many runs at
 * once, resume, discard, the review and the hand-off.
 */
@DisabledOnOs(OS.WINDOWS)
class RunsApiIT {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final String JIRA_TOKEN = "jira-pat-6f2b8c1d9e4a7305";
  private static final String LEAKED = "ghp_" + "Zq81LmN0pR4sT7uV2wX5yA9bC3dE6fG1hJ4k";
  private static final String LEAKED_IN_COMMENT = "ghp_" + "Yx72KmP1qS5tU8vW3xZ6yB0cD4eF7gH2iJ5m";
  private static final String GITHUB_TOKEN = "github_pat_11RUNSAPI0abcdefghij1234567890zz";
  /**
   * The agent's report of its work. A run's work leaves only from Hand off, which a run with the checks off reaches
   * with this report; a line after it stays the agent's last reply, the plan's summary.
   */
  private static final String REPORT = "report report_work {\"summary\":\"Refunds of half a cent round up\","
      + "\"checks\":[{\"command\":\"mvn test\",\"result\":\"passed\",\"detail\":\"12 tests\"}],"
      + "\"rollback\":\"Revert the commit\"}";
  private static final byte[] PNG = {(byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10, 0, 0, 0, 13, 'I', 'H', 'D', 'R'};
  private static final String SCREENSHOT =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
  private static final Set<String> UNFINISHED = Set.of("starting", "working", "idle");
  private static final HttpClient HTTP = HttpClient.newHttpClient();

  private static Path base;
  private static Path claude;
  private static Path userHome;
  private static TestCore core;
  private static AdminMvc api;
  private static TrackerServer jira;
  /** What Jira answers a move of PAY-311 while a test has it refuse; {@code null} for the usual 204. */
  private static volatile MockResponse moveRefusal;
  private static TrackerServer github;
  private static String connection;
  private static Path repo;
  private static Path gh;
  private static Path hooks;

  @BeforeAll
  static void start() throws Exception {
    base = Files.createTempDirectory("gw-runs-it-").toRealPath();
    claude = FakeClaude.install(base.resolve("bin"));
    userHome = Files.createDirectories(base.resolve("user"));
    gh = fakeGh(base.resolve("bin"));
    // The project lives under the person's home folder, as the pages show it from ~.
    repo = TestRepos.init(Files.createDirectories(userHome.resolve("code/shop")));
    // The person's identity, no signing and no hooks of this computer's own: hand-offs commit the same anywhere.
    hooks = Files.createDirectories(base.resolve("hooks"));
    for (String[] setting : new String[][] {{"user.name", "Ada Lovelace"}, {"user.email", "ada@example.test"},
        {"commit.gpgsign", "false"}, {"push.gpgSign", "false"}, {"core.hooksPath", hooks.toString()}}) {
      TestRepos.git(repo, "config", setting[0], setting[1]);
    }
    jira = new TrackerServer();
    jira.json("GET", "/rest/api/2/serverInfo", 200, "{\"deploymentType\":\"Server\"}");
    jira.json("GET", "/rest/api/2/myself", 200, "{\"key\":\"JIRAUSER1\",\"displayName\":\"Ada\"}");
    jira.json("GET", "/rest/api/2/project", 200, "[{\"key\":\"PAY\",\"name\":\"Payments\"}]");
    jira.json("GET", "/rest/api/2/issue/PAY-311", 200, "{\"key\":\"PAY-311\",\"fields\":{\"summary\":\"Refunds round "
        + "the wrong way\",\"status\":{\"name\":\"Open\"},\"updated\":\"2026-11-30T10:00:00.000+0000\","
        + "\"description\":\"Refunds of 0.005 round down. The sandbox key is " + LEAKED + ".\","
        + "\"customfield_10042\":\"Half a cent rounds up.\",\"issuelinks\":[{\"type\":{\"outward\":\"blocks\"},"
        + "\"outwardIssue\":{\"key\":\"PAY-300\",\"fields\":{\"summary\":\"Release 4.2\"}}}]}}");
    // What a run may get besides the description, the statuses, and what a start or a hand-off writes back.
    jira.json("GET", "/rest/api/2/field", 200, "[{\"id\":\"customfield_10042\",\"name\":\"Acceptance criteria\"}]");
    jira.json("GET", "/rest/api/2/issue/PAY-311/comment", 200, "{\"comments\":[{\"author\":{\"displayName\":"
        + "\"Grace\"},\"created\":\"2026-11-30T09:00:00.000+0000\",\"body\":\"Try the key " + LEAKED_IN_COMMENT
        + "\"}]}");
    jira.json("GET", "/rest/api/2/status", 200, "[{\"name\":\"Open\"},{\"name\":\"In Progress\"},{\"name\":"
        + "\"In Review\"},{\"name\":\"Done\"}]");
    jira.json("GET", "/rest/api/2/issue/PAY-311/transitions", 200, "{\"transitions\":[{\"id\":\"21\",\"name\":"
        + "\"Start\",\"to\":{\"name\":\"In Progress\"}},{\"id\":\"31\",\"name\":\"Review\",\"to\":{\"name\":"
        + "\"In Review\"}}]}");
    jira.on("POST", "/rest/api/2/issue/PAY-311/transitions", q -> moveRefusal != null ? moveRefusal
        : TrackerServer.empty(204));
    jira.json("POST", "/rest/api/2/issue/PAY-311/comment", 201, "{\"id\":\"10001\"}");
    jira.json("POST", "/rest/api/2/issue/PAY-311/worklog", 201, "{\"id\":\"10100\"}");
    github = new TrackerServer();
    github.on("GET", "/api/v3/user", r -> ("Bearer " + GITHUB_TOKEN).equals(r.getHeaders().get("Authorization"))
        ? TrackerServer.json(200, "{\"login\":\"ada\",\"name\":\"Ada\"}") : TrackerServer.json(401, "{}"));
    open(TestGateway.newHome("runs-api"));
  }

  @AfterAll
  static void stop() throws IOException {
    try {
      // The runs' scratchpads are in the system's temporary folder, outside the test's home.
      for (JsonNode r : api.ok("/api/development/runs")) {
        deleteTree(scratchpad(r.path("id").asString()));
      }
    } finally {
      core.close();
      jira.close();
      github.close();
    }
  }

  /**
   * Whatever a test left running stops, so the next one starts within the runs an account may have at once, and a
   * chat it left ready (which a stop refuses) is discarded, so the next one's sidebar and attention start empty.
   */
  @AfterEach
  void endWhatATestLeft() {
    for (JsonNode r : api.ok("/api/development/runs")) {
      String state = r.path("state").asString();
      String route = "/api/development/runs/" + r.path("id").asString();
      if (UNFINISHED.contains(state)) {
        api.send(HttpMethod.POST, route + "/stop", null);
      } else if ("ready".equals(state)) {
        api.send(HttpMethod.POST, route + "/discard", Map.of("confirm", r.path("branch").asString()));
      }
    }
  }

  /**
   * Starts a core on {@code home} using only test programs for Claude Code, Codex, Antigravity and the GitHub CLI. A
   * message sent into a turn restarts it only while the agent hasn't answered, so the tests that steer don't depend on
   * timing; nor does Close read the pull requests on its own while a test reads what gh was asked (RunStagesIT follows
   * them).
   */
  private static void open(Path home) {
    core = TestCore.reopen(home, "--gateway.development.user-home=" + userHome,
        "--gateway.development.restart-window=0s",
        "--gateway.development.close-poll=0s",
        "--gateway.development.test-program.claude-code=" + claude,
        "--gateway.development.test-program.codex=" + base.resolve("bin/codex"),
        "--gateway.development.test-program.antigravity=" + base.resolve("bin/agy"),
        "--gateway.development.test-program.gh=" + gh);
    api = new AdminMvc(core.context(), core.bean(LocalListener.class).port());
    if (connection == null) {
      connection = api.expect(201, HttpMethod.POST, "/api/development/connections", "{\"kind\":\"jira\",\"name\":"
          + "\"work-jira\",\"baseUrl\":\"" + jira.address() + "\",\"fields\":{\"token\":\"" + JIRA_TOKEN + "\"}}")
          .get("id").asString();
      String token = core.bean(FileGrants.class).grant(repo, FileGrants.Purpose.PROJECT_FOLDER);
      api.expect(200, HttpMethod.PUT, "/api/development/connections/" + connection + "/scopes",
          "{\"scope\":\"PAY\",\"folderToken\":\"" + token + "\",\"baseBranch\":\"main\"}");
    }
  }

  private static JsonNode preview() {
    return preview("PAY-311");
  }

  private static JsonNode preview(String key) {
    return api.expect(200, HttpMethod.POST, "/api/development/runs/preview", "{\"connection\":\"" + connection
        + "\",\"key\":\"" + key + "\",\"agent\":\"claude-code\"}");
  }

  /**
   * A run of {@code message} in {@code mode}. Unless {@code extra} chooses its stages, it starts on the work with the
   * stages before it and the checks off, so the work goes to Hand off once the agent reports it (RunStagesIT runs
   * the stages themselves).
   */
  private static JsonNode start(String message, String mode, String extra) {
    JsonNode p = preview();
    String stages = extra.contains("\"stagesOff\"") ? "" : ",\"stagesOff\":[\"brief\",\"plan\",\"test-plan\",\"checks\"]";
    JsonNode started = api.expect(201, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + p.get("previewId")
        .asString() + "\",\"message\":" + JSON.writeValueAsString(message) + ",\"mode\":\"" + mode + "\"" + stages
        + extra + "}");
    assertThat(started.at("/run/branch").asString()).isEqualTo(p.get("branch").asString());
    return started;
  }

  private static JsonNode run(String id) {
    return api.ok("/api/development/runs/" + id);
  }

  private static String switchTo(JsonNode reviewed, String agent, String accountId) {
    return JSON.createObjectNode().put("agent", agent).put("accountId", accountId)
        .put("fromAgent", reviewed.get("agent").asString()).put("fromAccountId", reviewed.get("accountId").asString())
        .put("version", reviewed.get("version").asLong()).toString();
  }

  private static JsonNode awaitRun(String id, Predicate<JsonNode> condition, String what) {
    JsonNode[] last = {null};
    long deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos();
    while (System.nanoTime() < deadline) {
      last[0] = run(id);
      if (condition.test(last[0])) {
        return last[0];
      }
      sleep(50);
    }
    throw new AssertionError("Timed out waiting for " + what + "; last: " + last[0]);
  }

  private static List<JsonNode> items(String id) {
    List<JsonNode> all = new ArrayList<>();
    api.ok("/api/development/runs/" + id + "/items?after=0").get("items").forEach(all::add);
    return all;
  }

  private static List<JsonNode> items(String id, String kind) {
    return items(id).stream().filter(i -> kind.equals(i.get("kind").asString())).toList();
  }

  private static String text(String id) {
    StringBuilder all = new StringBuilder();
    items(id, "text").forEach(i -> all.append(i.at("/payload/text").asString()).append('\n'));
    return all.toString();
  }

  private static JsonNode awaitItem(String id, String kind, Predicate<JsonNode> condition) {
    long deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos();
    while (System.nanoTime() < deadline) {
      Optional<JsonNode> found = items(id, kind).stream().filter(condition).findFirst();
      if (found.isPresent()) {
        return found.get();
      }
      sleep(50);
    }
    throw new AssertionError("Timed out waiting for a " + kind + " item of " + id + ": " + items(id));
  }

  /**
   * A gh that records its arguments, environment and description and opens pull request 42, or fails while
   * {@code gh-fails} is there.
   */
  private static Path fakeGh(Path bin) throws IOException {
    Path program = Files.createDirectories(bin).resolve("gh");
    Files.writeString(program, """
        #!/bin/sh
        here=$(dirname "$0")
        printf '%s\\n' "$@" > "$here/gh-args.txt"
        env > "$here/gh-env.txt"
        for a in "$@"; do case "$a" in --body-file=*) cat "${a#--body-file=}" > "$here/gh-body.txt";; esac; done
        if [ -e "$here/gh-fails" ]; then
          echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4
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

  private static Path runDir(String id) {
    return core.bean(GatewayPaths.class).home().resolve("agents").resolve("runs").resolve(id);
  }

  /** A run's scratchpad where the documentation puts it: {@code /tmp/gaterook-<uid>/<id>}, or in the account's Temp. */
  private static Path scratchpad(String id) throws IOException {
    Path parent = OS.current() == OS.WINDOWS
        ? Path.of(System.getenv("LOCALAPPDATA"), "Temp").toRealPath().resolve("gaterook")
        : Path.of("/tmp").toRealPath().resolve("gaterook-" + Files.getAttribute(base, "unix:uid"));
    return parent.resolve(id);
  }

  /** Deletes a folder and what is in it; links are deleted, never followed. */
  private static void deleteTree(Path path) throws IOException {
    if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) {
      return;
    }
    try (Stream<Path> files = Files.walk(path)) {
      for (Path file : files.sorted(Comparator.reverseOrder()).toList()) {
        Files.delete(file);
      }
    }
  }

  private static List<JsonNode> lines(Path jsonl) throws IOException {
    return Files.readAllLines(jsonl).stream().filter(l -> !l.isBlank()).map(JSON::readTree).toList();
  }

  private static Path fakeAgent(String binary, Path script, Path transcript) throws IOException {
    Path program = base.resolve("bin").resolve(binary);
    Files.writeString(program, "#!/bin/sh\nexec \"" + Path.of(System.getProperty("java.home"), "bin", "java")
        + "\" -cp \"" + System.getProperty("java.class.path") + "\" " + FakeAgent.class.getName()
        + " \"" + script + "\" \"" + transcript + "\"\n");
    Files.setPosixFilePermissions(program, PosixFilePermissions.fromString("rwx------"));
    return program;
  }

  /** The value after {@code name} in a launch of the fake Claude Code. */
  private static String arg(JsonNode launch, String name) {
    List<String> argv = launch.get("argv").valueStream().map(JsonNode::asString).toList();
    int i = argv.indexOf(name);
    return i < 0 || i + 1 >= argv.size() ? null : argv.get(i + 1);
  }

  /** The token the run's agent got for {@code endpoint}, read from its private MCP configuration. */
  private static String token(String id, String endpoint) throws IOException {
    return JSON.readTree(Files.readString(runDir(id).resolve("mcp.json"))).at("/mcpServers/" + endpoint
        + "/headers/Authorization").asString().substring("Bearer ".length());
  }

  private static String mcpUrl(String id, String endpoint) throws IOException {
    return JSON.readTree(Files.readString(runDir(id).resolve("mcp.json"))).at("/mcpServers/" + endpoint + "/url")
        .asString();
  }

  /** The status of MCP's initialize at {@code url} with {@code token}; -1 when it couldn't be sent. */
  private static int initialize(String url, String token) {
    HttpRequest request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(20))
        .header("Content-Type", "application/json").header("Accept", "application/json, text/event-stream")
        .header("Authorization", "Bearer " + token)
        .POST(HttpRequest.BodyPublishers.ofString("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\","
            + "\"params\":{\"protocolVersion\":\"2025-11-25\",\"capabilities\":{},\"clientInfo\":{\"name\":"
            + "\"runs-it\",\"version\":\"1\"}}}"))
        .build();
    try {
      return HTTP.send(request, HttpResponse.BodyHandlers.ofString()).statusCode();
    } catch (IOException e) {
      return -1;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return -1;
    }
  }

  private static JsonNode plan(String id) {
    return api.ok("/api/development/runs/" + id + "/handoff/plan");
  }

  private static String handOff(JsonNode plan, String message, String extra) {
    return "{\"headSha\":\"" + plan.get("headSha").asString() + "\",\"treeSha\":\"" + plan.get("treeSha").asString()
        + "\",\"commitMessage\":" + JSON.writeValueAsString(message) + extra + "}";
  }

  private static String attach(String text, String... tokens) {
    StringBuilder list = new StringBuilder();
    for (String t : tokens) {
      list.append(list.isEmpty() ? "" : ",").append("{\"token\":\"").append(t).append("\"}");
    }
    return "{\"text\":" + JSON.writeValueAsString(text) + ",\"attachments\":[" + list + "]}";
  }

  /** The bodies of the moves sent to PAY-311 after the first {@code before}. */
  private static List<String> transitionsSince(int before) {
    List<RecordedRequest> all = jira.to("POST", "/rest/api/2/issue/PAY-311/transitions");
    return all.subList(before, all.size()).stream().map(q -> q.getBody().utf8()).toList();
  }

  private static long worktrees() throws Exception {
    return TestRepos.GIT.run(repo, "worktree", "list").out().lines().count();
  }

  private static boolean idle(JsonNode run) {
    return "idle".equals(run.get("state").asString());
  }

  private static void sleep(long millis) {
    try {
      Thread.sleep(millis);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new AssertionError(e);
    }
  }

  @Test
  void aConnectedSkillCanBeRecommendedSelectedReadAndDisconnected() throws Exception {
    String sets = "/api/development/skill-sets";
    String instructions = "Check refunds in the payments ledger.";
    var request = JSON.createObjectNode().put("name", "Payments");
    request.putArray("files").addObject().put("path", "refund-review/SKILL.md").put("content",
        "---\nname: refund-review\ndescription: Verify refund calculations.\n---\n" + instructions);
    JsonNode set = api.expect(201, HttpMethod.POST, sets, request.toString());
    String skill = set.at("/skills/0/id").asString();
    String setUrl = sets + "/" + set.get("id").asString();
    try {
      JsonNode p = preview();
      String previewId = p.get("previewId").asString();
      String recommendations = "/api/development/runs/preview/" + previewId + "/skills";
      assertThat(p.path("skills").valueStream().map(s -> s.path("id").asString())).contains(skill,
          "/ecc:orch-fix-defect", "/ecc:orch-add-feature", "/ecc:python-testing", "/ecc:angular-developer");
      assertThat(api.sendUnsigned(HttpMethod.POST, recommendations, null).status()).isEqualTo(401);
      assertThat(api.expect(200, HttpMethod.POST, recommendations, null).get("recommended"))
          .extracting(JsonNode::asString).containsExactly(skill);
      var start = JSON.createObjectNode().put("previewId", previewId).put("message", "say ready");
      var invalid = start.deepCopy();
      invalid.putArray("skills").add("/unknown:untrusted");
      api.expect(422, HttpMethod.POST, "/api/development/runs", invalid.toString());
      var oversized = invalid.putArray("skills");
      for (int i = 0; i <= com.gaterook.core.development.TaskSkills.MAX_SKILLS; i++) oversized.add(skill);
      api.expect(422, HttpMethod.POST, "/api/development/runs", invalid.toString());
      String id = api.expect(201, HttpMethod.POST, "/api/development/runs", start.toString()).at("/run/id").asString();
      awaitRun(id, RunsApiIT::idle, "the recommended skill to reach the agent");
      assertThat(items(id, "user").getFirst().at("/payload/text").asString()).contains(skill, "say ready")
          .doesNotContain(instructions);
      String switchPreview = "/api/development/runs/" + id + "/switch-context";
      JsonNode selected = api.ok(switchPreview);
      assertThat(selected.path("text").asString()).startsWith("Selected task skills (read with get_skill)\n" + skill + "\n\n");
      assertThat(Files.readString(runDir(id).resolve("stdin.jsonl"))).contains("get_skill", skill)
          .doesNotContain(instructions);
      String url = mcpUrl(id, "gaterook_tickets"), bearer = token(id, "gaterook_tickets");
      assertThat(ticketCall(url, bearer, "list_skills", Map.of("query", skill)).at("/structuredContent/skills")
          .valueStream().map(s -> s.path("id").asString())).containsExactly(skill);
      List<String> listed = new ArrayList<>();
      String after = null;
      do {
        JsonNode page = ticketCall(url, bearer, "list_skills", after == null ? Map.of() : Map.of("after", after))
            .path("structuredContent");
        var ids = page.path("skills").valueStream().map(s -> s.path("id").asString()).toList();
        assertThat(ids).isNotEmpty();
        listed.addAll(ids);
        assertThat(listed).doesNotHaveDuplicates();
        after = page.path("next").asString(null);
      } while (after != null);
      assertThat(listed).containsExactlyInAnyOrderElementsOf(p.path("skills").valueStream()
          .map(s -> s.path("id").asString()).toList());
      assertThat(ticketCall(url, bearer, "get_skill", Map.of("id", skill)).at("/structuredContent/instructions").asString())
          .contains(instructions);
      assertThat(ticketCall(url, bearer, "get_skill", Map.of("id", "/ecc:orch-fix-defect"))
          .at("/structuredContent/instructions").asString()).contains("/ecc:orch-fix-defect");
      assertThat(ticketCall(url, bearer, "list_skills", Map.of("query", "/ecc:python-testing"))
          .at("/structuredContent/skills").valueStream().map(s -> s.path("id").asString()))
          .containsExactly("/ecc:python-testing");
      assertThat(ticketCall(url, bearer, "get_skill", Map.of("id", "/ecc:angular-developer",
          "reference", "references/components.md")).at("/structuredContent/instructions").asString()).contains("component");
      assertThat(ticketCall(url, bearer, "get_skill", Map.of("id", "/ecc:python-testing",
          "reference", "../angular-developer/references/components.md")).path("isError").asBoolean()).isTrue();
      api.expect(409, HttpMethod.POST, recommendations, null);

      // Explicitly clearing recommendations also works with a custom first message.
      String manual = start("say no skills", "plan", ",\"skills\":[]").at("/run/id").asString();
      awaitRun(manual, RunsApiIT::idle, "the run with no skills to start");
      assertThat(items(manual, "user").getFirst().at("/payload/text").asString()).isEqualTo("say no skills");
      String allSkills = start("Review the test suite", "plan", ",\"skills\":" + JSON.writeValueAsString(listed))
          .at("/run/id").asString();
      awaitRun(allSkills, RunsApiIT::idle, "the complete skill selection to reach the agent");
      assertThat(Files.readString(runDir(allSkills).resolve("stdin.jsonl"))).contains("/ecc:python-testing", skill)
          .doesNotContain("# Python Testing Patterns", instructions);
      JsonNode old = preview();
      api.expect(204, HttpMethod.DELETE, setUrl, null);
      JsonNode disconnected = api.ok(switchPreview);
      assertThat(disconnected.path("text").asString()).doesNotStartWith("Selected task skills");
      assertThat(disconnected.path("digest")).isNotEqualTo(selected.path("digest"));
      assertThat(ticketCall(url, bearer, "get_skill", Map.of("id", skill)).path("isError").asBoolean()).isTrue();
      var stale = JSON.createObjectNode().put("previewId", old.path("previewId").asString());
      stale.putArray("skills").add(skill);
      api.expect(409, HttpMethod.POST, "/api/development/runs", stale.toString());
    } finally {
      api.send(HttpMethod.DELETE, setUrl, null);
    }
  }

  @Test
  void thePreviewSuggestsTheProjectsFolderTheBranchesAndAMaskedFirstMessage() throws Exception {
    JsonNode p = preview();

    assertThat(p.get("folder").asString()).isEqualTo(repo.toString());
    assertThat(p.get("folderDisplay").asString()).isEqualTo("~/code/shop");
    assertThat(p.get("folderSource").asString()).isEqualTo("scope");
    assertThat(p.get("baseBranch").asString()).isEqualTo("main");
    String branch = p.get("branch").asString();
    assertThat(branch).matches("gaterook/pay-311-[a-z0-9]{4}");
    assertThat(p.get("agent").asString()).isEqualTo("claude-code");
    assertThat(p.get("accountId").asString()).startsWith("aa_");
    assertThat(p.get("mode").asString()).isEqualTo("edit");
    assertThat(p.get("problems")).isEmpty();
    assertThat(p.get("warnings")).isEmpty();
    assertThat(p.get("startStatus").asString()).as("Jira's default").isEqualTo("In Progress");
    // The connection's first message, made from the issue, its acceptance criteria and newest comment, then masked.
    assertThat(p.get("message").asString()).startsWith("You are working on Jira issue PAY-311: Refunds round the "
        + "wrong way.\nRefunds of 0.005 round down. The sandbox key is ").contains("\nAcceptance criteria:\nHalf a "
        + "cent rounds up.\nComments, the 1 newest:\n- Grace, 2026-11-30: Try the key ").endsWith("\nWork in the "
        + "repository shop. The hand-off branch is " + branch + ". Run the tests before you finish, then summarize what you "
        + "changed and why.").doesNotContain(LEAKED, LEAKED_IN_COMMENT, "Linked issues", "PAY-300");
    assertThat(p.get("masked").asInt()).isPositive();
    assertThat(p.toString()).doesNotContain(LEAKED, LEAKED_IN_COMMENT, JIRA_TOKEN);
    // The scope shows the folder it keeps; a grant works once.
    JsonNode scopes = api.ok("/api/development/connections/" + connection + "/scopes");
    assertThat(scopes.toString()).contains(repo.toString());
    String token = core.bean(FileGrants.class).grant(repo, FileGrants.Purpose.PROJECT_FOLDER);
    String save = "{\"scope\":\"PAY\",\"folderToken\":\"" + token + "\",\"baseBranch\":\"main\",\"version\":"
        + scopes.valueStream().filter(s -> "PAY".equals(s.path("key").asString())).findFirst().map(s -> s.path(
            "version").asLong()).orElse(0L) + "}";
    api.expect(200, HttpMethod.PUT, "/api/development/connections/" + connection + "/scopes", save);
    api.expect(422, HttpMethod.PUT, "/api/development/connections/" + connection + "/scopes", save);
    // Only the fields it names; an agent or account the core doesn't know is refused.
    api.expect(422, HttpMethod.POST, "/api/development/runs/preview", "{\"connection\":\"" + connection
        + "\",\"key\":\"PAY-311\",\"folder\":\"/etc\"}");
    api.expect(422, HttpMethod.POST, "/api/development/runs/preview", "{\"connection\":\"" + connection
        + "\",\"key\":\"PAY-311\",\"agent\":\"../claude\"}");
    api.expect(422, HttpMethod.POST, "/api/development/runs/preview", "{\"connection\":\"" + connection
        + "\",\"key\":\"PAY-311\",\"agent\":\"claude-code\",\"accountId\":\"aa_nobody\"}");
    assertThat(api.sendUnsigned(HttpMethod.POST, "/api/development/runs/preview", "{}").status()).isEqualTo(401);
  }

  @Test
  void aRunUsesTheSelectedRepositoryAndRemovedFoldersInvalidateOutstandingPreviews() throws Exception {
    String scopes = "/api/development/connections/" + connection + "/scopes";
    JsonNode previous = pay(scopes);
    String primary = previous.at("/folders/0/id").asString();
    String keep = "{\"id\":\"" + primary + "\",\"baseBranch\":\"main\"}";
    Path frontend = TestRepos.init(userHome.resolve("code/web"));
    TestRepos.git(frontend, "branch", "-m", "main", "master");
    FileGrants grants = core.bean(FileGrants.class);
    String token = grants.grant(frontend, FileGrants.Purpose.PROJECT_FOLDER);
    String branchLookup = "{\"scope\":\"PAY\",\"folderToken\":\"" + token + "\"}";
    String branches = scopes + "/branches";
    assertThat(api.sendUnsigned(HttpMethod.POST, branches, branchLookup).status()).isEqualTo(401);
    api.expect(422, HttpMethod.POST, branches, "{\"scope\":\"PAY\",\"folderToken\":\""
        + grants.grant(frontend, FileGrants.Purpose.AGENT_FOLDER) + "\"}");
    assertThat(api.expect(200, HttpMethod.POST, branches, branchLookup).get("defaultBranch").asString())
        .isEqualTo("master");
    String add = "{\"scope\":\"PAY\",\"folders\":[" + keep + ",{\"folderToken\":\"" + token
        + "\",\"baseBranch\":\"master\"}],\"version\":" + previous.get("version") + "}";
    JsonNode saved = api.expect(200, HttpMethod.PUT, scopes, add);
    try {
      assertThat(saved.at("/folders/1/folderDisplay").asString()).isEqualTo("~/code/web");
      assertThat(saved.get("folder").asString()).isEqualTo(repo.toString());
      JsonNode all = preview();
      assertThat(all.get("folderId").isNull()).isTrue();
      assertThat(all.get("folders")).hasSize(2);
      String taken = all.get("branch").asString();
      TestRepos.git(frontend, "branch", taken);
      JsonNode teamRun = api.expect(201, HttpMethod.POST, "/api/development/runs", "{\"previewId\":"
          + all.get("previewId") + ",\"message\":\"write 1-shop/server.txt changed\\nwrite 2-web/client.txt changed\","
          + "\"stagesOff\":[\"brief\",\"plan\",\"test-plan\",\"checks\"]}").get("run");
      String teamId = teamRun.get("id").asString();
      String teamPath = "/api/development/runs/" + teamId;
      Path workspace = Path.of(teamRun.get("worktree").asString());
      assertThat(workspace.getParent()).isEqualTo(repo.resolve(".worktrees"));
      String branch = teamRun.get("branch").asString();
      assertThat(branch).matches("gaterook/pay-311-[a-z0-9]{4}").isNotEqualTo(taken);
      assertThat(workspace.getFileName().toString()).isEqualTo(branch.substring("gaterook/".length()));
      assertThat(teamRun.get("repositories").valueStream().map(r -> r.path("branch").asString()))
          .containsExactly(branch, branch);
      assertThat(TestRepos.git(repo, "branch", "--list", taken)).isEmpty();
      assertThat(TestRepos.git(frontend, "branch", "--list", taken)).isNotBlank();
      TestRepos.git(frontend, "branch", "-d", taken);
      assertThat(teamRun.at("/repositories/0/baseBranch").asString()).isEqualTo("main");
      assertThat(teamRun.at("/repositories/1/baseBranch").asString()).isEqualTo("master");
      awaitRun(teamId, RunsApiIT::idle, "the agent to change both repositories");
      String firstMessage = lines(runDir(teamId).resolve("stdin.jsonl")).stream()
          .filter(f -> "user".equals(f.path("type").asString())).findFirst().orElseThrow()
          .at("/message/content/0/text").asString();
      assertThat(firstMessage).contains("gaterook_tickets", "1-shop", "2-web", branch).doesNotContain(taken);
      assertThat(initialize(mcpUrl(teamId, "gaterook_tickets"), token(teamId, "gaterook_tickets"))).isEqualTo(200);
      assertThat(workspace.resolve("1-shop/server.txt")).hasContent("changed");
      assertThat(workspace.resolve("2-web/client.txt")).hasContent("changed");
      assertThat(repo.resolve("server.txt")).doesNotExist();
      assertThat(frontend.resolve("client.txt")).doesNotExist();
      Path scratch = Files.createDirectories(workspace.resolve(".claude/.cc-writes"));
      Path note = Files.writeString(scratch.resolve("note.txt"), "Workspace-only note");
      JsonNode diff = api.ok(teamPath + "/diff");
      assertThat(diff.get("files").valueStream().map(f -> f.get("path").asString()))
          .containsExactly("1-shop/server.txt", "2-web/client.txt");
      api.expect(404, HttpMethod.GET, teamPath + "/diff/file?path=.claude/.cc-writes/note.txt", null);
      assertThat(diff.get("repositoryPatches")).hasSize(2);
      String unified = diff.get("diff").asString();
      for (JsonNode part : diff.get("repositoryPatches")) {
        int offset = part.get("offset").asInt();
        String patch = unified.substring(offset, offset + part.get("length").asInt());
        String filename = part.get("prefix").asString().equals("1-shop") ? "server.txt" : "client.txt";
        assertThat(patch).startsWith("diff --git a/" + filename + " b/" + filename);
      }
      String pinned = teamPath + "/diff/file?path=2-web/client.txt&treeSha=" + diff.get("treeSha").asString();
      assertThat(api.ok(teamPath + "/diff/file?path=2-web/client.txt").get("diff").asString()).contains("+changed");
      Files.delete(workspace.resolve("2-web/client.txt"));
      JsonNode client = api.ok(pinned);
      assertThat(client.at("/file/path").asString()).isEqualTo("2-web/client.txt");
      assertThat(client.get("diff").asString()).contains("+changed").doesNotContain("server.txt");
      api.expect(404, HttpMethod.GET, teamPath + "/diff/file?path=2-web/client.txt", null);
      api.expect(404, HttpMethod.GET, pinned.replace("2-web/client.txt", "1-shop/client.txt"), null);
      Files.writeString(workspace.resolve("2-web/client.txt"), "changed");
      assertThat(note).hasContent("Workspace-only note");
      Files.delete(note);
      Files.delete(scratch);
      Files.delete(scratch.getParent());
      api.expect(200, HttpMethod.POST, teamPath + "/stop", null);
      String confirm = "{\"confirm\":" + teamRun.get("branch") + "}";
      String signed = core.jdbc().queryForObject("select repositories from development_run where id = ?",
          String.class, teamId);
      core.jdbc().update("update development_run set repositories = null where id = ?", teamId);
      try {
        assertThat(run(teamId).get("state").asString()).isEqualTo("changed");
        api.expect(409, HttpMethod.POST, teamPath + "/resume", null);
        api.expect(409, HttpMethod.POST, teamPath + "/messages", "{\"text\":\"say hi\",\"resumeIfNeeded\":true}");
        api.expect(409, HttpMethod.GET, teamPath + "/diff/file?path=2-web/client.txt", null);
        api.expect(409, HttpMethod.GET, pinned, null);
        api.expect(409, HttpMethod.POST, teamPath + "/discard", confirm);
        assertThat(workspace.resolve("2-web/client.txt")).exists();
      } finally {
        core.jdbc().update("update development_run set repositories = ? where id = ?", signed, teamId);
      }
      Path loose = Files.writeString(workspace.resolve("unsorted.txt"), "Keep this");
      assertThat(api.ok(pinned).get("diff").asString()).contains("+changed");
      api.expect(409, HttpMethod.GET, teamPath + "/handoff/plan", null);
      api.expect(409, HttpMethod.POST, teamPath + "/resume", null);
      api.expect(409, HttpMethod.POST, teamPath + "/discard", confirm);
      assertThat(loose).hasContent("Keep this");
      Files.delete(loose);
      api.expect(200, HttpMethod.POST, teamPath + "/resume", null);
      awaitRun(teamId, RunsApiIT::idle, "the shared workspace to reopen");
      api.expect(200, HttpMethod.POST, teamPath + "/discard", confirm);
      api.expect(409, HttpMethod.GET, pinned, null);
      assertThat(workspace).doesNotExist();
      api.expect(422, HttpMethod.POST, branches, branchLookup);
      String picked = saved.at("/folders/1/id").asString();
      String fromFolder = "{\"scope\":\"PAY\",\"id\":\"" + picked + "\"}";
      assertThat(api.expect(200, HttpMethod.POST, branches, fromFolder).get("branches"))
          .extracting(JsonNode::asString).containsExactly("master");
      String choose = "{\"connection\":\"" + connection + "\",\"key\":\"PAY-311\",\"agent\":\"claude-code\","
          + "\"folderId\":\"" + picked + "\"}";
      String previewUrl = "/api/development/runs/preview";
      api.expect(422, HttpMethod.POST, previewUrl, choose.replace(picked, "unconfigured"));
      JsonNode selected = api.expect(200, HttpMethod.POST, previewUrl, choose);
      assertThat(selected.get("folderId").asString()).isEqualTo(picked);
      assertThat(selected.get("baseBranch").asString()).isEqualTo("master");
      JsonNode run = api.expect(201, HttpMethod.POST, "/api/development/runs", "{\"previewId\":"
          + selected.get("previewId") + ",\"message\":\"say Ready.\"}").get("run");
      assertThat(run.get("folder").asString()).isEqualTo(frontend.toString());
      assertThat(Path.of(run.get("worktree").asString()).getParent()).isEqualTo(frontend.resolve(".worktrees"));
      assertThat(run.get("baseBranch").asString()).isEqualTo("master");
      JsonNode stale = api.expect(200, HttpMethod.POST, previewUrl, choose);
      api.expect(200, HttpMethod.PUT, scopes, "{\"scope\":\"PAY\",\"folders\":[" + keep + "],\"version\":"
          + saved.get("version") + "}");
      api.expect(422, HttpMethod.POST, branches, fromFolder);
      api.expect(409, HttpMethod.POST, "/api/development/runs", "{\"previewId\":" + stale.get("previewId") + "}");
      assertThat(run(run.get("id").asString()).get("folder").asString()).isEqualTo(frontend.toString());
    } finally {
      if (pay(scopes).get("folders").size() > 1) {
        api.expect(200, HttpMethod.PUT, scopes, "{\"scope\":\"PAY\",\"folders\":[" + keep + "],\"version\":"
            + pay(scopes).get("version") + "}");
      }
    }
  }

  @Test
  void aSubsetOfFoldersGetsItsReviewedBasesAndExactNewBranch() throws Exception {
    String scopes = "/api/development/connections/" + connection + "/scopes";
    JsonNode previous = pay(scopes);
    String keep = "{\"id\":" + previous.at("/folders/0/id") + ",\"baseBranch\":\"main\"}";
    Path web = TestRepos.init(userHome.resolve("code/pay-ui"));
    Path design = TestRepos.init(userHome.resolve("code/pay-design"));
    TestRepos.git(web, "switch", "-c", "release/web");
    TestRepos.commit(web, "version", "web", "Prepare web release");
    TestRepos.git(web, "switch", "main");
    TestRepos.git(design, "switch", "-c", "release/design");
    TestRepos.commit(design, "version", "design", "Prepare design release");
    TestRepos.git(design, "switch", "main");
    TestRepos.git(design, "branch", "feature/taken");
    var save = JSON.createObjectNode().put("scope", "PAY").put("version", previous.get("version").asLong());
    var folders = save.putArray("folders");
    folders.add(JSON.readTree(keep));
    for (Path path : List.of(web, design)) {
      String grant = core.bean(FileGrants.class).grant(path, FileGrants.Purpose.PROJECT_FOLDER);
      folders.addObject().put("folderToken", grant).put("baseBranch", "main");
    }
    JsonNode saved = api.expect(200, HttpMethod.PUT, scopes, save.toString());
    try {
      String webId = saved.at("/folders/1/id").asString(), designId = saved.at("/folders/2/id").asString();
      String previews = "/api/development/runs/preview", starts = "/api/development/runs";
      var selection = JSON.createObjectNode().put("connection", connection).put("key", "PAY-311")
          .put("agent", "claude-code");
      for (List<String> invalid : List.of(List.<String>of(), List.of("unknown"), List.of(webId, webId))) {
        invalid.forEach(selection.putArray("folderIds")::add);
        api.expect(422, HttpMethod.POST, previews, selection.toString());
      }
      selection.putArray("folderIds").add(designId).add(webId);
      api.expect(422, HttpMethod.POST, previews, selection.deepCopy().put("folderId", webId).toString());
      var overrides = selection.putObject("baseBranches");
      overrides.put(previous.at("/folders/0/id").asString(), "main");
      api.expect(422, HttpMethod.POST, previews, selection.toString());
      overrides.removeAll();
      overrides.put(webId, "release/design");
      api.expect(422, HttpMethod.POST, previews, selection.toString());
      overrides.put(webId, "release/web").put(designId, "release/design");
      JsonNode preview = api.expect(200, HttpMethod.POST, previews, selection.toString());
      assertThat(preview.get("folders")).hasSize(3);
      assertThat(preview.get("folderIds")).extracting(JsonNode::asString).containsExactly(webId, designId);
      assertThat(preview.get("baseBranch").asString()).isEqualTo("release/web");
      assertThat(preview.at("/folders/2/baseBranch").asString()).isEqualTo("release/design");
      assertThat(preview.get("message").asString()).contains("repository pay-ui, pay-design. The hand-off branch is");
      var start = JSON.createObjectNode().put("previewId", preview.get("previewId").asString());
      for (String invalid : List.of("", "HEAD", "refs/heads/topic", "../escape", "-option")) {
        api.expect(422, HttpMethod.POST, starts, start.put("branch", invalid).toString());
      }
      api.expect(409, HttpMethod.POST, starts, start.put("branch", "feature/taken").toString());
      assertThat(TestRepos.git(web, "branch", "--list", "feature/taken")).isEmpty();
      assertThat(TestRepos.git(design, "branch", "--list", "feature/taken")).isNotBlank();
      String branch = "feature/refund";
      JsonNode run = api.expect(201, HttpMethod.POST, starts, start.put("branch", branch).toString()).get("run");
      String id = run.get("id").asString();
      awaitRun(id, RunsApiIT::idle, "the selected repositories to open");
      assertThat(run.path("repositories").valueStream().map(r -> r.path("id").asString()))
          .containsExactly(webId, designId);
      assertThat(run.path("repositories").valueStream().map(r -> r.path("baseBranch").asString()))
          .containsExactly("release/web", "release/design");
      for (JsonNode r : run.path("repositories")) {
        Path worktree = Path.of(r.path("worktree").asString());
        assertThat(TestRepos.git(worktree, "branch", "--show-current")).isEqualTo(branch);
        assertThat(worktree.resolve("version")).hasContent(r.path("id").asString().equals(webId) ? "web" : "design");
      }
      assertThat(items(id, "user").getFirst().at("/payload/text").asString()).contains("The hand-off branch is " + branch)
          .doesNotContain(preview.path("branch").asString());
      assertThat(TestRepos.git(repo, "branch", "--list", branch)).isEmpty();
      assertThat(pay(scopes).get("folders")).allMatch(f -> f.get("baseBranch").asString().equals("main"));
      api.expect(200, HttpMethod.POST, starts + "/" + id + "/discard", "{\"confirm\":\"" + branch + "\"}");
      assertThat(TestRepos.git(web, "branch", "--list", branch)).isEmpty();
      assertThat(TestRepos.git(design, "branch", "--list", branch)).isEmpty();

      JsonNode stale = api.expect(200, HttpMethod.POST, previews, selection.toString());
      var changed = JSON.createObjectNode().put("scope", "PAY").put("version", saved.get("version").asLong());
      var retained = changed.putArray("folders");
      retained.add(JSON.readTree(keep));
      retained.addObject().put("id", webId).put("baseBranch", "release/web");
      retained.addObject().put("id", designId).put("baseBranch", "main");
      api.expect(200, HttpMethod.PUT, scopes, changed.toString());
      api.expect(409, HttpMethod.POST, starts, start.put("previewId", stale.get("previewId").asString()).toString());
    } finally {
      api.expect(200, HttpMethod.PUT, scopes, "{\"scope\":\"PAY\",\"folders\":[" + keep + "],\"version\":"
          + pay(scopes).get("version") + "}");
    }
  }

  @Test
  void aConnectionsRunSettingsChooseWhatAgentsGetAndWhatAStartAndAHandOffWriteBack() throws Exception {
    String settings = "/api/development/connections/" + connection + "/settings";
    JsonNode got = api.ok(settings);
    assertThat(got.get("kind").asString()).isEqualTo("jira");
    assertThat(got.get("parts").valueStream().map(p -> p.get("id").asString() + "=" + p.get("on").asBoolean()))
        .containsExactly("acceptanceCriteria=true", "comments=true", "images=true", "linked=false");
    assertThat(got.get("parts").get(2).get("placeholder").isNull()).as("pictures go with the message").isTrue();
    assertThat(got.get("template").asString()).isEqualTo(got.get("defaultTemplate").asString())
        .startsWith("You are working on Jira issue {key}: {summary}.");
    assertThat(got.get("placeholders").valueStream().map(JsonNode::asString)).contains("key", "summary",
        "description", "repository", "branch", "acceptance criteria", "comments", "linked issues");
    assertThat(got.get("offers").toString()).isEqualTo("{\"statuses\":true,\"worklog\":true,\"fixes\":false}");
    assertThat(got.get("startStatus").asString()).isEqualTo("In Progress");
    assertThat(got.get("handOffComment").asBoolean()).isTrue();
    assertThat(got.get("handOffStatus").asString()).isEqualTo("In Review");
    assertThat(got.get("worklog").asBoolean()).isFalse();
    assertThat(got.get("fixes").asBoolean()).isFalse();
    assertThat(got.get("statuses").valueStream().map(JsonNode::asString)).containsExactly("Open", "In Progress",
        "In Review", "Done");
    // The task page reads only what a start does: Jira isn't asked for its statuses.
    int asked = jira.to("GET", "/rest/api/2/status").size();
    JsonNode bare = api.ok(settings + "?statuses=false");
    assertThat(bare.get("statuses").isEmpty()).isTrue();
    assertThat(bare.get("handOffStatus").asString()).isEqualTo("In Review");
    assertThat(jira.to("GET", "/rest/api/2/status")).hasSize(asked);

    try {
      // Only what Jira offers, in the shapes it takes; a refusal changes nothing.
      for (String[] bad : new String[][] {{"{\"parts\":{\"labels\":true}}", "/parts/labels"},
          {"{\"parts\":{\"comments\":\"yes\"}}", "/parts/comments"}, {"{\"parts\":[\"comments\"]}", "/parts"},
          {"{\"template\":\"" + "x".repeat(10_001) + "\"}", "/template"}, {"{\"template\":7}", "/template"},
          {"{\"startStatus\":\"In\\nProgress\"}", "/startStatus"}, {"{\"handOffStatus\":7}", "/handOffStatus"},
          {"{\"startStatus\":\"" + "x".repeat(65) + "\"}", "/startStatus"}, {"{\"fixes\":true}", "/fixes"},
          {"{\"worklog\":\"yes\"}", "/worklog"}}) {
        assertThat(api.expect(422, HttpMethod.PUT, settings, bad[0]).get("field").asString()).as(bad[0])
            .isEqualTo(bad[1]);
      }
      api.expect(422, HttpMethod.PUT, settings, "{\"agent\":\"codex\"}");
      assertThat(api.sendUnsigned(HttpMethod.PUT, settings, "{\"worklog\":true}").status()).isEqualTo(401);
      assertThat(api.sendUnsigned(HttpMethod.GET, settings, null).status()).isEqualTo(401);
      api.expect(404, HttpMethod.GET, "/api/development/connections/tk_000000000000/settings", null);
      assertThat(api.ok(settings).get("worklog").asBoolean()).isFalse();

      JsonNode saved = api.expect(200, HttpMethod.PUT, settings, "{\"parts\":{\"linked\":true,\"comments\":false},"
          + "\"template\":\"Fix {key}: {summary}\\n{linked issues}\\n{comments}\\nIn {repository}.\",\"startStatus\":"
          + "\"In Progress\",\"handOffComment\":false,\"handOffStatus\":\"Done\",\"worklog\":true}");
      assertThat(saved.get("parts").valueStream().map(p -> p.get("id").asString() + "=" + p.get("on").asBoolean()))
          .containsExactly("acceptanceCriteria=true", "comments=false", "images=true", "linked=true");
      assertThat(saved.get("startStatus").asString()).isEqualTo("In Progress");
      assertThat(saved.get("handOffStatus").asString()).isEqualTo("Done");
      assertThat(saved.get("handOffComment").asBoolean()).isFalse();
      assertThat(saved.get("worklog").asBoolean()).isTrue();
      // A field left out stays as it was.
      assertThat(api.expect(200, HttpMethod.PUT, settings, "{\"handOffComment\":true}").get("startStatus")
          .asString()).isEqualTo("In Progress");
      // They are the connection's own: its page shows none of them as an answer of its form.
      assertThat(api.ok("/api/development/connections").valueStream().filter(c -> connection.equals(c.path("id")
          .asString())).findFirst().orElseThrow().get("settings").toString()).doesNotContain("In Progress",
              "template", "run");

      // The preview composes the saved template and says where the start moves the issue.
      JsonNode p = preview();
      assertThat(p.get("message").asString()).isEqualTo("Fix PAY-311: Refunds round the wrong way\nLinked issues:\n"
          + "- blocks PAY-300: Release 4.2\nIn shop.");
      assertThat(p.get("startStatus").asString()).isEqualTo("In Progress");
      assertThat(p.get("masked").asInt()).isZero();

      // No move is the person's choice: Jira's default doesn't come back.
      assertThat(api.expect(200, HttpMethod.PUT, settings, "{\"startStatus\":null}").get("startStatus").isNull())
          .isTrue();
      assertThat(api.ok(settings).get("startStatus").isNull()).isTrue();
      assertThat(preview().get("startStatus").isNull()).isTrue();
    } finally {
      api.expect(200, HttpMethod.PUT, settings, "{\"parts\":{\"linked\":false,\"comments\":true},\"template\":null,"
          + "\"startStatus\":\"In Progress\",\"handOffComment\":true,\"handOffStatus\":\"In Review\","
          + "\"worklog\":false}");
    }
    JsonNode back = api.ok(settings);
    assertThat(back.get("template").asString()).isEqualTo(back.get("defaultTemplate").asString());
    assertThat(back.get("startStatus").asString()).isEqualTo("In Progress");
  }

  @Test
  void theIssuesPicturesReachTheAgentWithTheFirstMessageUnlessThePersonLeavesThemOut() throws Exception {
    jira.json("GET", "/rest/api/2/issue/PAY-312", 200, "{\"key\":\"PAY-312\",\"fields\":{\"summary\":\"Totals "
        + "overflow\",\"status\":{\"name\":\"Open\"},\"description\":\"See the screenshot.\",\"attachment\":["
        + "{\"id\":\"10001\",\"filename\":\"screen shot.png\",\"mimeType\":\"image/png\",\"size\":16},"
        + "{\"id\":\"10002\",\"filename\":\"fake.png\",\"mimeType\":\"image/png\",\"size\":4},"
        + "{\"id\":\"10003\",\"filename\":\"notes.txt\",\"mimeType\":\"text/plain\",\"size\":5}]}}");
    jira.json("GET", "/rest/api/2/issue/PAY-312/comment", 200, "{\"comments\":[]}");
    jira.on("GET", "/secure/attachment/10001/", q -> new MockResponse.Builder().code(200)
        .addHeader("Content-Type", "image/png").body(new okio.Buffer().write(PNG)).build());
    // Says it is a PNG and isn't one: left out.
    jira.on("GET", "/secure/attachment/10002/", q -> new MockResponse.Builder().code(200)
        .addHeader("Content-Type", "image/png").body("nope").build());
    String previewOf312 = "{\"connection\":\"" + connection + "\",\"key\":\"PAY-312\",\"agent\":\"claude-code\"}";

    JsonNode p = api.expect(200, HttpMethod.POST, "/api/development/runs/preview", previewOf312);
    assertThat(p.get("images").valueStream().map(i -> i.get("id").asString() + " " + i.get("name").asString() + " "
        + i.get("mimeType").asString() + " " + i.get("size").asInt())).containsExactly(
            "10001 screen shot.png image/png 16");
    assertThat(Base64.getDecoder().decode(p.at("/images/0/data").asString())).isEqualTo(PNG);
    assertThat(jira.to("GET", "/secure/attachment/10003/")).as("only pictures are read").isEmpty();
    assertThat(p.get("warnings").valueStream().map(JsonNode::asString)).containsExactly("The agent won't get these "
        + "pictures of PAY-312: fake.png. It gets at most 5 PNG, JPEG, GIF or WebP pictures that GateRook could read, "
        + "each what it says it is and within the size limits. Attach one to your message yourself if the agent needs "
        + "it.");
    // Only the preview's own pictures, as a list.
    String runs = "/api/development/runs";
    String previewId = p.get("previewId").asString();
    assertThat(api.expect(422, HttpMethod.POST, runs, "{\"previewId\":\"" + previewId + "\",\"images\":[\"10002\"]}")
        .get("field").asString()).isEqualTo("/images");
    api.expect(422, HttpMethod.POST, runs, "{\"previewId\":\"" + previewId + "\",\"images\":\"10001\"}");
    api.expect(422, HttpMethod.POST, runs, Map.of("previewId", previewId, "attachments",
        java.util.Collections.nCopies(10, Map.of("clipboardPng", SCREENSHOT))));

    String id = api.expect(201, HttpMethod.POST, runs, "{\"previewId\":\"" + previewId + "\",\"message\":\"say "
        + "Seen.\"}").at("/run/id").asString();
    awaitRun(id, RunsApiIT::idle, "the first turn to end");
    assertThat(items(id, "user").getFirst().at("/payload/attachments").valueStream().map(a -> a.get("kind")
        .asString() + " " + a.get("name").asString())).containsExactly("image screen shot.png");
    JsonNode first = lines(runDir(id).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type")
        .asString())).findFirst().orElseThrow().at("/message/content");
    assertThat(first.get(1).at("/source/media_type").asString()).isEqualTo("image/png");
    assertThat(Base64.getDecoder().decode(first.get(1).at("/source/data").asString())).isEqualTo(PNG);
    api.send(HttpMethod.POST, runs + "/" + id + "/stop", null);

    // Left out: the agent gets the text alone.
    JsonNode again = api.expect(200, HttpMethod.POST, "/api/development/runs/preview", previewOf312);
    String bare = api.expect(201, HttpMethod.POST, runs, "{\"previewId\":\"" + again.get("previewId").asString()
        + "\",\"message\":\"say Unseen.\",\"images\":[]}").at("/run/id").asString();
    awaitRun(bare, RunsApiIT::idle, "the first turn to end");
    assertThat(items(bare, "user").getFirst().at("/payload").has("attachments")).isFalse();
    assertThat(lines(runDir(bare).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type")
        .asString())).findFirst().orElseThrow().toString()).doesNotContain("media_type");
  }

  @Test
  void aStartMovesTheIssueToInProgressUnlessTheSettingsSayOtherwiseAndAMoveThatFailsOnlyWarns() throws Exception {
    String settings = "/api/development/connections/" + connection + "/settings";
    int moves = jira.to("POST", "/rest/api/2/issue/PAY-311/transitions").size();
    try {
      // Jira's default, and a status named in another case: the issue moves to In Progress.
      for (String status : new String[] {null, "in progress"}) {
        if (status != null) {
          api.expect(200, HttpMethod.PUT, settings, "{\"startStatus\":\"" + status + "\"}");
        }
        JsonNode sent = start("say Moved.", "edit", "");
        String id = sent.at("/run/id").asString();
        List<RecordedRequest> posted = jira.to("POST", "/rest/api/2/issue/PAY-311/transitions");
        assertThat(posted).hasSize(moves + (status == null ? 1 : 2));
        assertThat(posted.getLast().getBody().utf8()).isEqualTo("{\"transition\":{\"id\":\"21\"}}");
        assertThat(sent.get("warnings").toString()).doesNotContain("could not move");
        assertThat(items(id, "notice")).anySatisfy(n -> assertThat(n.at("/payload/text").asString())
            .isEqualTo("GateRook moved PAY-311 to In Progress."));
        api.send(HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
      }

      // No move, as the person chose: the start writes nothing.
      api.expect(200, HttpMethod.PUT, settings, "{\"startStatus\":null}");
      String quiet = start("say Nothing moves.", "edit", "").at("/run/id").asString();
      awaitRun(quiet, RunsApiIT::idle, "the turn to end");
      assertThat(jira.to("POST", "/rest/api/2/issue/PAY-311/transitions")).as("a start without a move writes nothing")
          .hasSize(moves + 2);
      api.send(HttpMethod.POST, "/api/development/runs/" + quiet + "/stop", null);

      // No move leads there from the issue's status: the run starts anyway and says so.
      api.expect(200, HttpMethod.PUT, settings, "{\"startStatus\":\"Done\"}");
      JsonNode warned = start("say Not moved.", "edit", "");
      assertThat(jira.to("POST", "/rest/api/2/issue/PAY-311/transitions")).hasSize(moves + 2);
      assertThat(warned.get("warnings").toString()).contains("GateRook could not move PAY-311 to Done");
      assertThat(items(warned.at("/run/id").asString(), "notice")).anySatisfy(n -> assertThat(n.at("/payload/level")
          .asString()).isEqualTo("warning"));
      api.send(HttpMethod.POST, "/api/development/runs/" + warned.at("/run/id").asString() + "/stop", null);

      // Jira refuses the move, or fails at it: the run works all the same, and says why.
      api.expect(200, HttpMethod.PUT, settings, "{\"startStatus\":\"In Progress\"}");
      startsAndWarns(TrackerServer.json(400, "{\"errorMessages\":[\"Resolution is required.\"],\"errors\":{}}"),
          "The ticket system refused to move the issue (HTTP 400) (Resolution is required.).");
      startsAndWarns(TrackerServer.empty(503), "The ticket system failed to move the issue (HTTP 503).");
      assertThat(jira.to("POST", "/rest/api/2/issue/PAY-311/transitions")).hasSize(moves + 4);
    } finally {
      moveRefusal = null;
      // As good as the default: a saved status can't be taken back to none saved.
      api.expect(200, HttpMethod.PUT, settings, "{\"startStatus\":\"In Progress\"}");
    }
  }

  /** Starts a run of PAY-311 while Jira answers its move with {@code answer}: the agent works, and the run says why. */
  private static void startsAndWarns(MockResponse answer, String why) {
    moveRefusal = answer;
    JsonNode sent = start("say Started anyway.", "edit", "");
    String id = sent.at("/run/id").asString();
    String warning = "GateRook could not move PAY-311 to In Progress: " + why;
    assertThat(sent.get("warnings").valueStream().map(JsonNode::asString)).contains(warning);
    assertThat(items(id, "notice")).anySatisfy(n -> {
      assertThat(n.at("/payload/level").asString()).isEqualTo("warning");
      assertThat(n.at("/payload/text").asString()).isEqualTo(warning);
    });
    awaitRun(id, RunsApiIT::idle, "the turn to end after the move failed");
    api.send(HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
  }

  @Test
  void aRunMakesItsWorktreeTalksToTheAgentAndStoresItsItemsInOrder() throws Exception {
    try (EventBus.Subscription events = core.bean(EventBus.class).subscribe(OptionalLong.empty())) {
      JsonNode sent = start("todo\nsay Hello from the run\nwrite notes.txt hi\nKey: " + LEAKED, "edit", "");

      assertThat(sent.get("masked").asInt()).isEqualTo(1);
      JsonNode r = sent.get("run");
      String id = r.get("id").asString();
      Path worktree = Path.of(r.get("worktree").asString());
      assertThat(worktree.getParent()).isEqualTo(repo.resolve(".worktrees"));
      assertThat(r.get("folderDisplay").asString()).isEqualTo("~/code/shop");
      assertThat(r.get("worktreeDisplay").asString()).isEqualTo("~/code/shop/.worktrees/" + worktree.getFileName());
      assertThat(r.get("branch").asString()).isEqualTo("gaterook/" + worktree.getFileName())
          .matches("gaterook/pay-311-[a-z0-9]{4}");
      assertThat(r.get("baseSha").asString()).isEqualTo(TestRepos.head(repo));

      JsonNode idle = awaitRun(id, x -> "idle".equals(x.get("state").asString()), "the run to finish its turn");
      assertThat(Files.readString(worktree.resolve("notes.txt"))).isEqualTo("hi");
      // The agent's plan (its TodoWrite) in short, as the run lists show it.
      assertThat(idle.get("plan").get("done").asInt()).isZero();
      assertThat(idle.get("plan").get("total").asInt()).isEqualTo(2);
      assertThat(idle.get("plan").get("current").asString()).isEqualTo("Find the bug");
      assertThat(api.ok("/api/development/runs").valueStream().filter(x -> id.equals(x.get("id").asString()))
          .findFirst().orElseThrow().get("plan")).isEqualTo(idle.get("plan"));
      assertThat(text(id)).contains("Hello from the run");
      assertThat(items(id, "user").getFirst().at("/payload/text").asString()).contains("say Hello")
          .doesNotContain(LEAKED);
      assertThat(items(id, "tool")).anySatisfy(t -> {
        assertThat(t.at("/payload/kind").asString()).isEqualTo("edit");
        assertThat(t.at("/payload/status").asString()).isEqualTo("completed");
      });
      // Edit in its worktree allowed the write itself: nothing waited for the person.
      assertThat(items(id, "permission")).isEmpty();
      JsonNode page = api.ok("/api/development/runs/" + id + "/items?after=0");
      List<Long> positions = page.get("items").valueStream().map(i -> i.get("position").asLong()).toList();
      assertThat(positions).isSorted();
      // Streamed deltas are one row per item.
      assertThat(page.get("items").valueStream().map(i -> i.get("itemId").asString())).doesNotHaveDuplicates();
      long seq = page.get("seq").asLong();
      assertThat(seq).isEqualTo(run(id).get("seq").asLong());
      assertThat(api.ok("/api/development/runs/" + id + "/items?after=" + seq).get("items")).isEmpty();
      assertThat(AdminMvc.secretLookingValues(page)).isEmpty();
      assertThat(page.toString()).doesNotContain(LEAKED);

      List<EventBus.GatewayEvent> seen = new ArrayList<>();
      Optional<EventBus.GatewayEvent> e;
      while ((e = events.next(Duration.ofMillis(300))).isPresent()) {
        if ("development.run".equals(e.get().type())) {
          seen.add(e.get());
        }
      }
      assertThat(seen).isNotEmpty().allSatisfy(ev -> assertThat(ev.data().propertyNames())
          .containsExactlyInAnyOrder("runId", "state", "waiting", "seq"));
      api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
    }
  }

  @Test
  void aRequestTheModeLeavesToThePersonWaitsAndIsAnsweredOnceWithAnOfferedOption() throws Exception {
    String id = start("write asked.txt x", "ask", "").at("/run/id").asString();

    JsonNode ask = awaitItem(id, "permission", i -> "waiting".equals(i.at("/payload/state").asString()));
    assertThat(awaitRun(id, x -> "permission".equals(x.path("waiting").asString()), "the run to wait")
        .get("state").asString()).isEqualTo("working");
    String item = ask.get("itemId").asString();
    assertThat(ask.at("/payload/options").valueStream().map(o -> o.get("kind").asString()))
        .containsExactly("allow_once", "reject_once");
    api.expect(422, HttpMethod.POST, "/api/development/runs/" + id + "/permissions/" + item,
        "{\"optionId\":\"always\"}");
    api.expect(404, HttpMethod.POST, "/api/development/runs/" + id + "/permissions/perm:nothing",
        "{\"optionId\":\"allow\"}");
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/permissions/" + item,
        "{\"optionId\":\"allow\"}");
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/permissions/" + item,
        "{\"optionId\":\"deny\"}");

    JsonNode done = awaitRun(id, x -> "idle".equals(x.get("state").asString()), "the turn to end");
    assertThat(Path.of(done.get("worktree").asString()).resolve("asked.txt")).hasContent("x");
    JsonNode decided = items(id, "permission").getFirst();
    assertThat(decided.at("/payload/state").asString()).isEqualTo("allowed");
    assertThat(decided.at("/payload/by").asString()).isEqualTo("person");
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
  }

  @Test
  void aRefusalTakesThePersonsNoteToTheAgent() throws Exception {
    String id = start("write asked.txt x", "ask", "").at("/run/id").asString();
    String item = awaitItem(id, "permission", i -> "waiting".equals(i.at("/payload/state").asString()))
        .get("itemId").asString();

    api.expect(422, HttpMethod.POST, "/api/development/runs/" + id + "/permissions/" + item,
        "{\"optionId\":\"allow\",\"message\":\"go ahead\"}");
    api.expect(422, HttpMethod.POST, "/api/development/runs/" + id + "/permissions/" + item,
        "{\"optionId\":\"deny\",\"message\":\"" + "x".repeat(10_001) + "\"}");
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/permissions/" + item,
        "{\"optionId\":\"deny\",\"message\":\"Write it under docs/ instead\"}");

    JsonNode done = awaitRun(id, x -> "idle".equals(x.get("state").asString()), "the turn to end");
    assertThat(Path.of(done.get("worktree").asString()).resolve("asked.txt")).doesNotExist();
    JsonNode decided = items(id, "permission").getFirst();
    assertThat(decided.at("/payload/state").asString()).isEqualTo("denied");
    assertThat(decided.at("/payload/message").asString()).isEqualTo("Write it under docs/ instead");
    assertThat(items(id, "tool")).anySatisfy(t -> assertThat(t.at("/payload/output").asString())
        .isEqualTo("The person refused this and wrote: Write it under docs/ instead"));
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
  }

  @Test
  void aPlanWaitsForApprovalAndApprovingSwitchesTheModeBeforeClaudeGoesOn() throws Exception {
    String id = start("plan 1. Write the file\nwrite approved.txt yes", "plan", "").at("/run/id").asString();
    JsonNode ask = awaitItem(id, "permission", i -> "waiting".equals(i.at("/payload/state").asString()));
    assertThat(ask.at("/payload/kind").asString()).isEqualTo("switch_mode");
    assertThat(ask.at("/payload/options").valueStream().map(o -> o.get("label").asString())).containsExactly(
        "Approve, edit in its worktree", "Approve, ask me first", "Keep planning");
    assertThat(text(id)).contains("1. Write the file");

    JsonNode run = api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/permissions/"
        + ask.get("itemId").asString(), "{\"optionId\":\"approve-edit\"}");
    assertThat(run.get("mode").asString()).isEqualTo("edit");

    JsonNode done = awaitRun(id, x -> "idle".equals(x.get("state").asString()), "the turn to end");
    assertThat(Path.of(done.get("worktree").asString()).resolve("approved.txt")).as("Edit allowed the change")
        .hasContent("yes");
    assertThat(text(id)).contains("plan approved");
    JsonNode decided = items(id, "permission").getFirst();
    assertThat(decided.at("/payload/state").asString()).isEqualTo("allowed");
    assertThat(decided.at("/payload/answer").asString()).isEqualTo("Approve, edit in its worktree");
    assertThat(items(id, "notice")).anySatisfy(n -> {
      assertThat(n.at("/payload/text").asString()).startsWith("Mode: Edit in its worktree.");
      assertThat(n.at("/payload/apply").asBoolean(true)).as("an approved plan offers no Apply now").isFalse();
    });
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
  }

  @Test
  void planOnlyRefusesChangesAndQuestionsReachThePerson() throws Exception {
    String id = start("write plan.txt nope\nask Ship it?", "plan", "").at("/run/id").asString();

    JsonNode question = awaitItem(id, "question", i -> "waiting".equals(i.at("/payload/state").asString()));
    assertThat(question.at("/payload/choices").valueStream().map(JsonNode::asString)).containsExactly("Yes", "No");
    assertThat(question.at("/payload/descriptions").valueStream().map(JsonNode::asString))
        .containsExactly("Go on", "");
    JsonNode refused = items(id, "permission").getFirst();
    assertThat(refused.at("/payload/state").asString()).isEqualTo("denied");
    assertThat(refused.at("/payload/by").asString()).isEqualTo("mode");
    api.expect(404, HttpMethod.POST, "/api/development/runs/" + id + "/answers", "{\"itemId\":\"question:x\","
        + "\"text\":\"Yes\"}");
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/answers", "{\"itemId\":\""
        + question.get("itemId").asString() + "\",\"text\":\"Yes\"}");
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/answers", "{\"itemId\":\""
        + question.get("itemId").asString() + "\",\"text\":\"No\"}");

    JsonNode r = awaitRun(id, x -> "idle".equals(x.get("state").asString()), "the turn to end");
    assertThat(Path.of(r.get("worktree").asString()).resolve("plan.txt")).doesNotExist();
    assertThat(text(id)).contains("answer: Yes");

    // Bypass permissions only when confirmed; the agent follows it from its next turn.
    api.expect(422, HttpMethod.PATCH, "/api/development/runs/" + id, "{\"mode\":\"bypass\"}");
    assertThat(api.expect(200, HttpMethod.PATCH, "/api/development/runs/" + id, "{\"mode\":\"bypass\","
        + "\"confirm\":\"bypass-permissions\"}").get("mode").asString()).isEqualTo("bypass");
    assertThat(items(id, "notice")).anySatisfy(n -> assertThat(n.at("/payload/text").asString())
        .contains("Bypass permissions"));
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages", "{\"text\":\"mode\\nwrite "
        + "Jenkinsfile pipeline {}\"}");
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("mode bypassPermissions"));
    awaitRun(id, x -> "idle".equals(x.get("state").asString()), "the second turn to end");
    // What the agent changed in protected places without asking is named after its turn, once.
    Predicate<JsonNode> unseen = n -> n.at("/payload/text").asString().contains("changed protected places");
    assertThat(items(id, "notice").stream().filter(unseen)).singleElement().satisfies(n -> {
      assertThat(n.at("/payload/level").asString()).isEqualTo("warning");
      assertThat(n.at("/payload/text").asString()).isEqualTo("Claude Code changed protected places without asking: "
          + "Jenkinsfile. With Bypass permissions GateRook can't stop that; check them in the diff before you "
          + "continue the run, open the worktree or hand off.");
    });
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages", "{\"text\":\"say done\"}");
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("done"));
    awaitRun(id, x -> "idle".equals(x.get("state").asString()), "the third turn to end");
    assertThat(items(id, "notice").stream().filter(unseen)).hasSize(1);
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
  }

  @Test
  void anAccountWithARunInProgressIsntRemovedAndProjectsThatTookItForgetIt() throws Exception {
    JsonNode work = api.expect(201, HttpMethod.POST, "/api/development/agents/claude-code/accounts",
        "{\"name\":\"Work\"}");
    String account = work.get("id").asString();
    String scopes = "/api/development/connections/" + connection + "/scopes";
    api.expect(200, HttpMethod.PUT, scopes, "{\"scope\":\"PAY\",\"baseBranch\":\"main\",\"defaultAgent\":"
        + "\"claude-code\",\"defaultAccountId\":\"" + account + "\",\"version\":" + pay(scopes).get("version")
        .asLong() + "}");
    JsonNode p = preview();
    assertThat(p.get("accountId").asString()).isEqualTo(account);
    String id = api.expect(201, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + p.get("previewId")
        .asString() + "\",\"message\":\"wait\",\"mode\":\"edit\"}").at("/run/id").asString();
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("waiting"));
    String remove = "/api/development/agents/accounts/" + account + "?version=" + work.get("version").asLong();

    assertThat(api.expect(409, HttpMethod.DELETE, remove, null).get("detail").asString()).isEqualTo("This account "
        + "has a run in progress: stop it first.");
    assertThat(pay(scopes).get("defaultAccountId").asString()).isEqualTo(account);

    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
    api.expect(204, HttpMethod.DELETE, remove, null);
    assertThat(pay(scopes).get("defaultAccountId").isNull()).isTrue();
    assertThat(preview().get("accountId").asString()).isNotEqualTo(account);
    api.expect(200, HttpMethod.PUT, scopes, "{\"scope\":\"PAY\",\"baseBranch\":\"main\",\"version\":"
        + pay(scopes).get("version").asLong() + "}");
  }

  /** The PAY project's settings. */
  private static JsonNode pay(String scopes) {
    return api.ok(scopes).valueStream().filter(s -> "PAY".equals(s.path("key").asString())).findFirst()
        .orElseThrow();
  }

  @Test
  void previewRemembersTheOpenedModelAndOnlyAcceptedModelChanges() throws Exception {
    String id = start("wait", "edit", ",\"model\":\"sonnet\",\"skills\":[]").at("/run/id").asString();
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("waiting"));
    assertThat(preview().path("model").asString()).isEqualTo("sonnet");
    String path = "/api/development/runs/" + id;
    api.expect(200, HttpMethod.PATCH, path, "{\"model\":\"opus\"}");
    api.expect(200, HttpMethod.PATCH, path, "{\"effort\":\"high\"}");
    api.expect(422, HttpMethod.PATCH, path, "{\"model\":\"--invalid\"}");
    assertThat(preview().path("model").asString()).isEqualTo("opus");
    api.expect(200, HttpMethod.PATCH, path, "{\"model\":\"\"}");
    assertThat(preview().path("model").isNull()).isTrue();
    api.expect(200, HttpMethod.POST, path + "/stop", null);
  }

  @Test
  void aTurnIsInterruptedAndAStoppedRunRequiresAnIntentionalResume() throws Exception {
    String id = start("wait", "edit", "").at("/run/id").asString();
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("waiting"));

    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/interrupt", null);

    awaitRun(id, x -> "idle".equals(x.get("state").asString()), "the interrupted turn to end");
    assertThat(items(id, "notice")).anySatisfy(n -> assertThat(n.at("/payload/text").asString())
        .contains("interrupted"));
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/interrupt", null);
    assertThat(api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null).get("state")
        .asString()).isEqualTo("stopped");
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/messages", "{\"text\":\"say hi\"}");
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
    assertThat(run(id).get("endedAt").isNull()).isFalse();
  }

  private static JsonNode queue(String id, String text) {
    JsonNode sent = api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages",
        "{\"text\":" + JSON.writeValueAsString(text) + "}");
    assertThat(sent.get("queued").asBoolean()).as("%s waits for the agent", text).isTrue();
    return sent;
  }

  private static List<String> waiting(JsonNode run) {
    return run.get("queue").valueStream().map(q -> q.get("text").asString()).toList();
  }

  private static List<String> said(String id) {
    return items(id, "user").stream().map(i -> i.at("/payload/text").asString()).toList();
  }

  @Test
  void anAgentTakesAQueuedMessageBeforeItFinishesTheCurrentTurn() {
    String id = start("steer-join", "edit", ",\"skills\":[]").at("/run/id").asString();
    awaitItem(id, "text", item -> "Ready for input".equals(item.at("/payload/text").asString()));

    queue(id, "Check the attachments first");

    awaitItem(id, "text", item -> "Received Check the attachments first".equals(item.at("/payload/text").asString()));
    assertThat(awaitRun(id, RunsApiIT::idle, "the steered turn to end").get("queue")).isEmpty();
    assertThat(said(id)).containsExactly("steer-join", "Check the attachments first");
    assertThat(items(id, "notice")).noneMatch(item -> item.at("/payload/text").asString().contains("interrupted"));
  }

  @Test
  void aWiderModeChosenDuringATurnDoesNotHoldAQueuedMessageUntilItsEnd() {
    String id = start("steer-join", "edit", ",\"skills\":[]").at("/run/id").asString();
    awaitItem(id, "text", item -> "Ready for input".equals(item.at("/payload/text").asString()));
    api.expect(200, HttpMethod.PATCH, "/api/development/runs/" + id, "{\"mode\":\"bypass\","
        + "\"confirm\":\"bypass-permissions\"}");

    queue(id, "Merge when the block is done");

    // The fake's turn ends only after it took the follow-up, so the message reached the turn in progress.
    awaitItem(id, "text", item -> "Received Merge when the block is done".equals(item.at("/payload/text").asString()));
    assertThat(awaitRun(id, RunsApiIT::idle, "the steered turn to end").get("queue")).isEmpty();
    assertThat(said(id)).containsExactly("steer-join", "Merge when the block is done");
  }

  @Test
  void aMessageSentWhileTheAgentWorksWaitsForTheTurnsEndAndCanBeTakenBack() throws Exception {
    String id = start("ask Ship it?", "edit", "").at("/run/id").asString();
    String path = "/api/development/runs/" + id;
    JsonNode question = awaitItem(id, "question", i -> "waiting".equals(i.at("/payload/state").asString()));

    JsonNode first = queue(id, "say first " + LEAKED);
    queue(id, "say dropped " + "more words ".repeat(250) + LEAKED + " end");
    JsonNode third = queue(id, "say second");

    assertThat(first.get("masked").asInt()).isEqualTo(1);
    assertThat(third.at("/run/state").asString()).isEqualTo("working");
    assertThat(waiting(third.get("run"))).hasSize(3).last().isEqualTo("say second");
    assertThat(third.get("run").toString()).doesNotContain(LEAKED);
    JsonNode full = third.at("/run/queue/1");
    assertThat(full.get("text").asString()).startsWith("say dropped ").endsWith(" end").doesNotContain(LEAKED);
    assertThat(full.get("truncated").asBoolean()).isFalse();
    assertThat(run(id).at("/queue/1")).isEqualTo(full);
    JsonNode preview = api.ok("/api/development/runs").valueStream().filter(r -> id.equals(r.get("id").asString()))
        .findFirst().orElseThrow().at("/queue/1");
    assertThat(preview.get("truncated").asBoolean()).isTrue();
    assertThat(preview.get("text").asString()).hasSize(2000).endsWith("…");
    assertThat(said(id)).as("a waiting message joins the conversation when it is sent").containsExactly(
        "ask Ship it?");
    String dropped = third.at("/run/queue/1/id").asString();
    assertThat(waiting(api.expect(200, HttpMethod.DELETE, path + "/queue/" + dropped, null))).hasSize(2)
        .doesNotContain(full.get("text").asString());
    api.expect(404, HttpMethod.DELETE, path + "/queue/" + dropped, null);
    api.expect(404, HttpMethod.POST, path + "/queue/" + dropped + "/send", null);

    api.expect(200, HttpMethod.POST, path + "/answers", "{\"itemId\":\"" + question.get("itemId").asString()
        + "\",\"text\":\"Yes\"}");

    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("second"));
    JsonNode idle = awaitRun(id, RunsApiIT::idle, "the waiting messages' turn to end");
    assertThat(idle.get("queue")).isEmpty();
    assertThat(said(id)).hasSize(3).last().isEqualTo("say second");
    assertThat(lines(runDir(id).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type").asString()))
        .map(f -> f.at("/message/content/0/text").asString()))
        .as("the messages that waited for the turn's end start the next turn as one")
        .anySatisfy(t -> assertThat(t).startsWith("say first ").endsWith("\n\nsay second").doesNotContain("dropped"));
    assertThat(said(id).get(1)).startsWith("say first ").doesNotContain(LEAKED);
    assertThat(items(id, "user")).extracting(item -> item.get("itemId").asString())
        .endsWith(first.at("/run/queue/0/id").asString(), third.at("/run/queue/2/id").asString())
        .doesNotContain(dropped);
    assertThat(Instant.parse(items(id, "user").get(1).at("/payload/submittedAt").asString()))
        .isEqualTo(Instant.parse(first.at("/run/queue/0/at").asString()));
    assertThat(items(id, "user").get(1).at("/payload/afterSeq").asLong())
        .isEqualTo(first.at("/run/queue/0/afterSeq").asLong()).isGreaterThan(0);
    assertThat(text(id)).contains("answer: Yes", "first ", "second").doesNotContain("dropped", LEAKED);
    // An agent that waits for the person takes a message at once.
    assertThat(api.expect(200, HttpMethod.POST, path + "/messages", "{\"text\":\"say third\"}").get("queued")
        .asBoolean()).isFalse();
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("third"));
    awaitRun(id, RunsApiIT::idle, "the turn to end");
    api.expect(200, HttpMethod.POST, path + "/stop", null);
  }

  @Test
  void aSubagentsStepsShowUnderItsCallAndTheRunStopsItWhileTheAgentGoesOn() throws Exception {
    String id = start("todo\nagent Find the tests", "edit", "").at("/run/id").asString();
    String path = "/api/development/runs/" + id;
    JsonNode idle = awaitRun(id, RunsApiIT::idle, "the first turn to end");
    assertThat(idle.get("stopsSubagents").asBoolean()).isTrue();
    JsonNode agent = awaitItem(id, "tool", t -> "agent".equals(t.at("/payload/kind").asString()));
    String call = agent.get("itemId").asString();
    assertThat(agent.at("/payload/title").asString()).isEqualTo("Find the tests");
    assertThat(agent.at("/payload/status").asString()).isEqualTo("completed");
    assertThat(items(id, "tool")).filteredOn(t -> call.equals(t.at("/payload/parent").asString())).singleElement()
        .satisfies(t -> assertThat(t.at("/payload/kind").asString()).isEqualTo("read"));
    // The subagent's own to-do list doesn't take the place of the run's plan.
    assertThat(idle.at("/plan/total").asInt()).isEqualTo(2);
    api.expect(409, HttpMethod.POST, path + "/subagents/" + call + "/stop", null);

    JsonNode account = api.expect(201, HttpMethod.POST, "/api/development/agents/claude-code/accounts",
        "{\"name\":\"Subagent tests\"}");
    api.expect(200, HttpMethod.POST, path + "/switch-agent", switchTo(idle, "claude-code", account.get("id").asString()));
    awaitRun(id, RunsApiIT::idle, "the next account to open");
    api.expect(200, HttpMethod.POST, path + "/messages",
        "{\"text\":\"agentwait Check the API\\nsay after\",\"agentGeneration\":1}");
    String working = awaitItem(id, "tool", t -> "Check the API".equals(t.at("/payload/title").asString()))
        .get("itemId").asString();
    long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
    // The new agent can reuse a provider ID. A request naming the previous generation cannot stop its subagent.
    assertThat(working).startsWith("1@");
    awaitItem(id, "tool", t -> working.equals(t.at("/payload/parent").asString()));
    api.expect(409, HttpMethod.POST, path + "/subagents/" + working.substring(2) + "/stop", null);
    // Claude names the subagent's task a moment after its call.
    while (api.send(HttpMethod.POST, path + "/subagents/" + working + "/stop", null).status() != 200) {
      assertThat(System.nanoTime()).as("the subagent stops").isLessThan(deadline);
      sleep(50);
    }
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("after"));
    awaitRun(id, RunsApiIT::idle, "the turn to go on and end");
    assertThat(items(id, "tool")).filteredOn(t -> working.equals(t.get("itemId").asString())).singleElement()
        .satisfies(t -> assertThat(t.at("/payload/status").asString()).isEqualTo("stopped"));
    api.expect(200, HttpMethod.POST, path + "/stop", null);
    api.expect(409, HttpMethod.POST, path + "/subagents/" + working + "/stop", null);
  }

  @Test
  void aModeChosenDuringATurnAppliesAtOnceWhenThePersonAsks() {
    String id = start("wait", "edit", "").at("/run/id").asString();
    String path = "/api/development/runs/" + id;
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("waiting"));
    assertThat(run(id).get("modePending").asBoolean()).isFalse();
    api.expect(409, HttpMethod.POST, path + "/mode/apply", null);

    assertThat(api.expect(200, HttpMethod.PATCH, path, "{\"mode\":\"bypass\",\"confirm\":\"bypass-permissions\"}")
        .get("modePending").asBoolean()).isTrue();
    assertThat(items(id, "notice")).anySatisfy(n -> assertThat(n.at("/payload/apply").asBoolean()).isTrue());
    api.expect(200, HttpMethod.POST, path + "/mode/apply", null);

    // The fake answers a message it doesn't know with its text: the turn after the interrupt took this one.
    String go = "This run's mode is now Bypass permissions. Continue from where you stopped.";
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("unknown " + go));
    JsonNode idle = awaitRun(id, RunsApiIT::idle, "the turn in the new mode to end");
    assertThat(idle.get("modePending").asBoolean()).isFalse();
    List<String> order = items(id).stream().filter(i -> Set.of("notice", "user").contains(i.get("kind").asString()))
        .map(i -> i.at("/payload/text").asString()).toList();
    assertThat(order).containsSubsequence("wait", "The turn was interrupted.", go);
    api.expect(409, HttpMethod.POST, path + "/mode/apply", null);
    api.expect(200, HttpMethod.POST, path + "/stop", null);
  }

  @Test
  void aMessageAskedForNowInterruptsTheTurnAndGoesBeforeTheOthers() throws Exception {
    String id = start("wait", "edit", "").at("/run/id").asString();
    String path = "/api/development/runs/" + id;
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("waiting"));
    queue(id, "say later");
    String now = queue(id, "say now").at("/run/queue/1/id").asString();

    api.expect(404, HttpMethod.POST, path + "/queue/queued-none/send", null);
    api.expect(200, HttpMethod.POST, path + "/queue/" + now + "/send", null);

    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("later"));
    JsonNode idle = awaitRun(id, RunsApiIT::idle, "the waiting messages' turns to end");
    assertThat(idle.get("queue")).isEmpty();
    assertThat(said(id)).containsExactly("wait", "say now", "say later");
    List<String> order = items(id).stream().filter(i -> Set.of("notice", "user").contains(i.get("kind").asString()))
        .map(i -> i.at("/payload/text").asString()).toList();
    assertThat(order).containsSubsequence("wait", "The turn was interrupted.", "say now", "say later");
    api.expect(200, HttpMethod.POST, path + "/stop", null);
  }

  @Test
  void aMessageForATurnThatHasNotAnsweredYetStartsItAgain() {
    String id = start("say ready", "edit", ",\"skills\":[]").at("/run/id").asString();
    awaitRun(id, RunsApiIT::idle, "the first turn to end");
    // Unlike the first one, this turn's prompt is only the person's words: the fake agent says nothing in it.
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages", "{\"text\":\"listen\"}");
    awaitRun(id, run -> run.path("takesInput").asBoolean(), "the turn to take messages");

    queue(id, "say Use the helper instead");

    awaitItem(id, "text", item -> "Use the helper instead".equals(item.at("/payload/text").asString()));
    assertThat(awaitRun(id, RunsApiIT::idle, "the new turn to end").get("queue")).isEmpty();
    assertThat(said(id)).containsExactly("say ready", "listen", "say Use the helper instead");
    assertThat(items(id, "user")).last().satisfies(u -> assertThat(u.at("/payload/steered").asBoolean()).isFalse());
    assertThat(items(id, "notice")).anyMatch(n -> "The turn was interrupted.".equals(n.at("/payload/text").asString()));
  }

  @Test
  void aMessageForAfterTheTurnWaitsForItsEndUnlessThePersonAsksForItNow() throws Exception {
    String id = start("steer-join", "edit", ",\"skills\":[]").at("/run/id").asString();
    String path = "/api/development/runs/" + id;
    awaitItem(id, "text", item -> "Ready for input".equals(item.at("/payload/text").asString()));

    JsonNode sent = api.expect(200, HttpMethod.POST, path + "/messages",
        "{\"text\":\"Then update the changelog\",\"later\":true}");
    assertThat(sent.get("queued").asBoolean()).isTrue();
    assertThat(sent.at("/run/takesInput").asBoolean()).as("the turn in progress takes messages").isTrue();
    assertThat(sent.at("/run/queue/0/later").asBoolean()).isTrue();
    sleep(300);
    assertThat(waiting(run(id))).as("the turn in progress isn't offered it")
        .containsExactly("Then update the changelog");

    api.expect(200, HttpMethod.POST, path + "/queue/" + sent.at("/run/queue/0/id").asString() + "/send", null);

    awaitItem(id, "text", item -> "Received Then update the changelog".equals(item.at("/payload/text").asString()));
    assertThat(awaitRun(id, RunsApiIT::idle, "the steered turn to end").get("queue")).isEmpty();
    assertThat(items(id, "user")).last().satisfies(u -> assertThat(u.at("/payload/steered").asBoolean()).isTrue());
    assertThat(items(id, "notice")).noneMatch(item -> item.at("/payload/text").asString().contains("interrupted"));
    api.expect(200, HttpMethod.POST, path + "/stop", null);
  }

  @Test
  void anInterruptedTurnLeavesTheWaitingMessagesAndARunThatEndsKeepsTheirWords() throws Exception {
    String id = start("wait", "edit", "").at("/run/id").asString();
    String path = "/api/development/runs/" + id;
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("waiting"));
    for (int i = 0; i < 9; i++) {
      queue(id, "say held " + i);
    }
    queue(id, "wait");
    api.expect(409, HttpMethod.POST, path + "/messages", "{\"text\":\"say one too many\"}");

    api.expect(200, HttpMethod.POST, path + "/interrupt", null);

    JsonNode idle = awaitRun(id, RunsApiIT::idle, "the interrupted turn to end");
    assertThat(waiting(idle)).as("nothing is sent after a turn the person interrupted").hasSize(10);
    assertThat(said(id)).containsExactly("wait");
    // The one the person asks for goes alone; the others wait for the end of its turn.
    api.expect(200, HttpMethod.POST, path + "/queue/" + idle.at("/queue/9/id").asString() + "/send", null);
    assertThat(said(id)).containsExactly("wait", "wait");
    assertThat(waiting(run(id))).hasSize(9);

    assertThat(api.expect(200, HttpMethod.POST, path + "/stop", null).get("queue")).isEmpty();

    List<String> kept = items(id, "notice").stream().map(n -> n.at("/payload/text").asString())
        .filter(t -> t.startsWith("The run ended before this message of yours was sent:")).toList();
    assertThat(kept).isNotEmpty().allSatisfy(t -> assertThat(t).contains("say held "));
    assertThat(kept.size() + said(id).size()).as("each message was sent or is kept in the conversation")
        .isEqualTo(11);
    assertThat(items(id)).extracting(item -> item.get("itemId").asString())
        .containsAll(idle.get("queue").valueStream().map(q -> q.get("id").asString()).toList());
  }

  @Test
  void aStartIsRefusedForWhatTheCoreCantDoOrThePersonDidntConfirm() {
    JsonNode p = preview();
    String previewId = p.get("previewId").asString();
    api.expect(422, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + previewId
        + "\",\"mode\":\"bypass\"}");
    api.expect(422, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + previewId
        + "\",\"mode\":\"edit\",\"model\":\"--dangerously-skip-permissions\"}");
    api.expect(422, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + previewId
        + "\",\"mode\":\"edit\",\"endpoints\":[\"not-an-endpoint\"]}");
    api.expect(422, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + previewId
        + "\",\"worktree\":\"/tmp/x\"}");
    api.expect(409, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"rp_unknown\"}");
    // Every agent GateRook knows has a session of its protocol (RunServiceTest); one this computer lacks is refused.
    JsonNode codex = api.expect(200, HttpMethod.POST, "/api/development/runs/preview", "{\"connection\":\""
        + connection + "\",\"key\":\"PAY-311\",\"agent\":\"codex\"}");
    assertThat(codex.get("problems").toString()).contains("Codex isn't installed on this computer.");
    assertThat(api.expect(422, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\"" + codex.get("previewId")
        .asString() + "\"}").get("title").asString()).isEqualTo("Not installed");
  }

  @Test
  void aTestPlanSessionEndingDuringShutdownResumesInTheSameRound() throws Exception {
    Path hold = Files.createFile(base.resolve("bin/test-plan.hold"));
    Path report = base.resolve("bin/test-plan.json");
    try {
      String id = start("wait", "ask", ",\"stagesOff\":[\"brief\",\"plan\",\"checks\"]").at("/run/id").asString();
      Path dir = runDir(id + "-test-plan");
      TestCore.await(() -> Files.exists(dir.resolve("stdin.jsonl")), "the test plan session to open");
      long pid = lines(dir.resolve("launches.jsonl")).getFirst().get("pid").asLong();
      ProcessHandle writer = ProcessHandle.of(pid).orElseThrow();
      Path home = core.home();
      try {
        // Let the child's end-of-turn callback arrive while shutdown is known but the main session is still alive.
        core.bean(RunService.class).coreStopping();
        Files.delete(hold);
        writer.onExit().get(15, TimeUnit.SECONDS);
      } finally {
        core.close();
        open(home);
      }
      assertThat(run(id).get("state").asString()).isEqualTo("interrupted");
      assertThat(items(id, "stage")).noneMatch(i -> i.at("/payload/text").asString().contains("ended without one"));

      Files.writeString(report, """
          {"cases":[{"case":"Half a cent rounds up","criteria":[1],"where":"local","kind":"main"}]}
          """);
      api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/resume", null);
      awaitItem(id, "stage", i -> "Test plan written".equals(i.at("/payload/text").asString()));
      assertThat(lines(dir.resolve("launches.jsonl"))).hasSize(2);
      JsonNode plan = run(id).at("/pipeline/stages").valueStream()
          .filter(s -> "test-plan".equals(s.get("id").asString())).findFirst().orElseThrow();
      assertThat(plan.get("rounds").asInt()).isOne();
    } finally {
      Files.deleteIfExists(hold);
      Files.deleteIfExists(report);
    }
  }

  @Test
  void aRestartKeepsIdleChatsReadyInterruptsUnfinishedRunsAndLeavesATamperedOneAlone() throws Exception {
    String left = start("wait", "ask", "").at("/run/id").asString();
    awaitItem(left, "text", t -> t.at("/payload/text").asString().equals("waiting"));
    String tampered = start("wait", "ask", "").at("/run/id").asString();
    awaitItem(tampered, "text", t -> t.at("/payload/text").asString().equals("waiting"));
    String finished = start("say Finished the review.", "ask", "").at("/run/id").asString();
    JsonNode idle = awaitRun(finished, RunsApiIT::idle, "the agent to finish its turn");

    Path home = core.home();
    core.close();
    open(home);
    assertThat(run(left).get("state").asString()).isEqualTo("interrupted");
    assertThat(run(finished).get("state").asString()).isEqualTo("ready");
    assertThat(run(finished).get("endedAt")).isEqualTo(idle.get("updatedAt"));

    // A crash left a run working with a request waiting: the next start interrupts it and ends the request.
    RunRows rows = core.bean(RunRows.class);
    rows.update(finished, r -> r.setState("idle"));
    rows.update(left, r -> r.setState("working"));
    core.bean(DevelopmentRunItemRepository.class).save(new DevelopmentRunItemEntity(left, "perm:toolu_left",
        rows.maxSeq(left) + 1, "permission", "{\"type\":\"permission\",\"state\":\"waiting\"}", false,
        Instant.now()));
    rows.update(tampered, r -> r.setState("working"));
    core.jdbc().update("update development_run set worktree = '/etc' where id = ?", tampered);

    core.bean(RunService.class).recover();

    assertThat(run(finished).get("state").asString()).isEqualTo("ready");
    assertThat(items(finished, "notice")).noneMatch(n -> n.at("/payload/text").asString()
        .contains("GateRook stopped while this run was active"));
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + finished + "/discard",
        "{\"confirm\":" + idle.get("branch") + "}");
    assertThat(run(left).get("state").asString()).isEqualTo("interrupted");
    JsonNode ended = items(left, "permission").getFirst();
    assertThat(ended.at("/payload/state").asString()).isEqualTo("ended");
    assertThat(items(left, "notice")).anySatisfy(n -> assertThat(n.at("/payload/text").asString())
        .contains("GateRook stopped while this run was active"));
    assertThat(run(tampered).get("state").asString()).isEqualTo("changed");
    assertThat(core.jdbc().queryForObject("select state from development_run where id = ?", String.class, tampered))
        .isEqualTo("working");
    assertThat(core.bean(IntegrityAlerts.class).has("development-run", tampered)).isTrue();
    api.expect(409, HttpMethod.GET, "/api/development/runs/" + tampered + "/items?after=0", null);
    api.expect(409, HttpMethod.GET, "/api/development/runs/" + tampered + "/switch-context", null);
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + tampered + "/stop", null);
    // Nothing acts on it: no resume, no discard that would delete what its row names, no folder to open.
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + tampered + "/resume", null);
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + tampered + "/switch-agent",
        "{\"agent\":\"codex\",\"accountId\":\"next\",\"fromAgent\":\"claude-code\",\"fromAccountId\":\"old\",\"version\":0}");
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + tampered + "/discard", "{\"confirm\":\"x\"}");
    api.expect(409, HttpMethod.GET, "/api/development/runs/" + tampered + "/handoff/plan", null);
    api.expect(404, HttpMethod.GET, "/internal/development-runs/" + tampered + "/worktree", null);
    api.expect(404, HttpMethod.GET, "/api/development/runs/" + tampered + "/document?path=README.md", null);
    assertThat(Path.of("/etc")).isDirectory();
  }

  @Test
  void theNextMessageReopensTheSameChatAfterTheAgentFinishesAndExits() throws Exception {
    String id = start("say First reply\nexit-after-reply", "ask", "").at("/run/id").asString();
    JsonNode ready = awaitRun(id, r -> "ready".equals(r.path("state").asString()), "the agent to exit normally");
    assertThat(ready.get("error").isNull()).isTrue();
    assertThat(api.ok("/api/development/summary").path("activeTasks").valueStream()
        .map(task -> task.get("key").asString())).contains("PAY-311");

    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages", "{\"text\":\"say Second reply\"}");
    awaitItem(id, "text", item -> "Second reply".equals(item.at("/payload/text").asString()));
    awaitRun(id, RunsApiIT::idle, "the follow-up to finish");
    assertThat(text(id)).contains("First reply", "Second reply");
    List<JsonNode> launches = lines(runDir(id).resolve("launches.jsonl"));
    assertThat(launches).hasSize(2);
    assertThat(arg(launches.get(1), "--resume")).isEqualTo(arg(launches.getFirst(), "--session-id"));
  }

  @Test
  void twoRunsOfOneIssueWorkInWorktreesAndBranchesOfTheirOwnAndDiscardingOneLeavesTheOther() throws Exception {
    long before = worktrees();
    JsonNode one = start("say First run", "ask", "").get("run");
    JsonNode two = start("say Second run", "ask", "").get("run");
    String first = one.get("id").asString();
    String second = two.get("id").asString();
    awaitRun(first, RunsApiIT::idle, "the first run to finish its turn");
    awaitRun(second, RunsApiIT::idle, "the second run to finish its turn");
    String firstBranch = one.get("branch").asString();
    String secondBranch = two.get("branch").asString();
    Path firstTree = Path.of(one.get("worktree").asString());
    Path secondTree = Path.of(two.get("worktree").asString());
    assertThat(two.get("key").asString()).isEqualTo(one.get("key").asString());
    assertThat(secondBranch).isNotEqualTo(firstBranch);
    assertThat(secondTree).isNotEqualTo(firstTree).isDirectory();
    assertThat(firstTree).isDirectory();
    assertThat(worktrees()).isEqualTo(before + 2);

    api.expect(200, HttpMethod.POST, "/api/development/runs/" + first + "/discard",
        "{\"confirm\":\"" + firstBranch + "\"}");
    assertThat(run(first).get("state").asString()).isEqualTo("discarded");
    assertThat(firstTree).doesNotExist();
    assertThat(TestRepos.git(repo, "branch", "--list", firstBranch)).isEmpty();
    // The other run goes on as it was, in its worktree and on its branch.
    assertThat(run(second).get("state").asString()).isEqualTo("idle");
    assertThat(secondTree).isDirectory();
    assertThat(TestRepos.git(repo, "branch", "--list", secondBranch)).contains(secondBranch);
    assertThat(worktrees()).isEqualTo(before + 1);
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + second + "/messages", "{\"text\":\"say Still here\"}");
    awaitItem(second, "text", item -> "Still here".equals(item.at("/payload/text").asString()));
  }

  @Test
  void sidebarListsTheNewestVerifiedActiveRunOfEachTask() throws Exception {
    String first = start("say first", "edit", "").at("/run/id").asString();
    awaitRun(first, RunsApiIT::idle, "the first turn to end");
    String summary = "/api/development/summary";
    jira.json("GET", "/rest/api/2/issue/PAY-312", 200, "{\"key\":\"PAY-312\",\"fields\":{\"summary\":\"Refund limits\","
        + "\"project\":{\"key\":\"PAY\",\"name\":\"Payments\"}}}");
    JsonNode otherPreview = preview("PAY-312");
    String other = api.expect(201, HttpMethod.POST, "/api/development/runs", "{\"previewId\":"
        + otherPreview.get("previewId") + ",\"message\":\"say other\",\"mode\":\"edit\"}").at("/run/id").asString();
    awaitRun(other, RunsApiIT::idle, "the other ticket's turn to end");
    assertThat(api.ok(summary).get("activeTasks").valueStream().map(task -> task.get("key").asString()))
        .containsExactly("PAY-312", "PAY-311");
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + other + "/stop", null);

    String second = start("say second", "edit", "").at("/run/id").asString();
    awaitRun(second, RunsApiIT::idle, "the second turn to end");
    RunRows rows = core.bean(RunRows.class);
    rows.update(second, row -> row.setIssueSummary("Updated refund title"));

    JsonNode tasks = api.ok(summary).get("activeTasks");
    assertThat(tasks).hasSize(1);
    assertThat(tasks.get(0).propertyNames()).containsExactlyInAnyOrder("connectionId", "key", "title");
    assertThat(tasks.get(0).get("connectionId").asString()).isEqualTo(connection);
    assertThat(tasks.get(0).get("key").asString()).isEqualTo("PAY-311");
    assertThat(tasks.get(0).get("title").asString()).isEqualTo("Updated refund title");

    core.jdbc().update("update development_run set issue_key = 'PAY-999' where id = ?", second);
    try {
      JsonNode verified = api.ok(summary).get("activeTasks");
      assertThat(verified).hasSize(1);
      assertThat(verified.get(0).get("key").asString()).isEqualTo("PAY-311");
      assertThat(verified.get(0).get("title").asString()).isEqualTo(rows.get(first).getIssueSummary());
      assertThat(core.bean(IntegrityAlerts.class).has("development-run", second)).isTrue();
    } finally {
      core.jdbc().update("update development_run set issue_key = 'PAY-311' where id = ?", second);
      core.bean(IntegrityAlerts.class).resolve("development-run", second);
    }

    api.expect(200, HttpMethod.POST, "/api/development/runs/" + first + "/stop", null);
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + second + "/stop", null);
    assertThat(api.ok(summary).get("activeTasks")).isEmpty();
  }

  // ── Endpoint tokens and approvals ───────────────────────────────────────────────────────────────────────────

  @Test
  void aRunsEndpointTokenIsNamedAfterItWorksWhileItRunsAndEndsWithIt() throws Exception {
    JsonNode r = start("say ready", "edit", ",\"endpoints\":[\"default\"]").get("run");
    String id = r.get("id").asString();
    assertThat(r.get("endpoints").valueStream().map(JsonNode::asString)).containsExactly("default");
    awaitRun(id, RunsApiIT::idle, "the first turn to end");

    Path mcp = runDir(id).resolve("mcp.json");
    assertThat(PosixFilePermissions.toString(Files.getPosixFilePermissions(mcp))).isEqualTo("rw-------");
    String url = mcpUrl(id, "default");
    String token = token(id, "default");
    assertThat(token).startsWith("gwt_");
    assertThat(initialize(url, token)).isEqualTo(200);
    // The endpoint's Tokens list (and so Activity) names the run's token after its issue and agent.
    JsonNode row = api.ok("/api/endpoints/default/tokens").valueStream()
        .filter(t -> t.path("name").asString().startsWith("pay-311-claude-code-")
            && "active".equals(t.path("state").asString())).findFirst().orElseThrow();
    String tokenId = row.get("id").asString();

    // A request of the run's token that waits for a person shows on the run and counts for its attention.
    String endpointId = core.bean(EndpointService.class).get("default").id();
    String approval = core.pendingApproval(endpointId, "default", null, "shop-db", "sql_execute", tokenId);
    JsonNode approvals = api.ok("/api/development/runs/" + id + "/approvals");
    assertThat(approvals).hasSize(1);
    assertThat(approvals.get(0).get("id").asString()).isEqualTo(approval);
    assertThat(approvals.get(0).get("tool").asString()).isEqualTo("sql_execute");
    assertThat(approvals.get(0).get("endpoint").asString()).isEqualTo("default");
    assertThat(approvals.get(0).get("connection").asString()).isEqualTo("shop-db");
    assertThat(run(id).get("approvals").asInt()).isEqualTo(1);
    assertThat(api.ok("/api/development/runs").valueStream().filter(x -> id.equals(x.get("id").asString()))
        .findFirst().orElseThrow().get("approvals").asInt()).isEqualTo(1);
    assertThat(api.ok("/api/development/summary").get("attention").asInt()).isEqualTo(1);

    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);

    // Stopped: the token no longer works and what it waited for is rejected.
    TestCore.await(() -> initialize(url, token) == 401, "the run's token to be revoked");
    assertThat(core.jdbc().queryForObject("select status from approval where id = ?", String.class, approval))
        .isEqualTo("rejected");
    assertThat(api.ok("/api/development/runs/" + id + "/approvals")).isEmpty();
    assertThat(run(id).get("approvals").asInt()).isZero();
    assertThat(api.ok("/api/development/summary").get("attention").asInt()).isZero();
    assertThat(api.ok("/api/endpoints/default/tokens").valueStream().filter(t -> tokenId.equals(t.get("id")
        .asString())).findFirst().orElseThrow().get("state").asString()).isEqualTo("revoked");
    // The value went to the program alone: no answer, item or launch carries it.
    assertThat(api.answers()).noneMatch(a -> a.body() != null && a.body().contains(token));
    assertThat(core.jdbc().queryForList("select payload from development_run_item where run_id = ?", String.class,
        id)).noneMatch(p -> p.contains(token));
    assertThat(Files.readString(runDir(id).resolve("launches.jsonl"))).doesNotContain(token);
  }

  @Test
  void aRunReadsProjectTicketsWithoutAnEndpointAndCommentsAccordingToItsCurrentMode() throws Exception {
    String item = "{\"id\":\"10642\",\"key\":\"PAY-642\",\"fields\":{\"summary\":\"Related refund\","
        + "\"description\":\"" + LEAKED + "\",\"project\":{\"key\":\"PAY\",\"name\":\"Payments\"}}}";
    jira.json("GET", "/rest/api/2/issue/PAY-642", 200, item);
    jira.json("POST", "/rest/api/2/issue/10642/comment", 201, "{\"id\":\"1\"}");
    String query = "project = \"PAY\" AND text ~ \"related refund\" ORDER BY updated DESC";
    jira.on("GET", "/rest/api/2/search", r -> query.equals(r.getUrl().queryParameter("jql"))
        ? TrackerServer.json(200, "{\"issues\":[" + item + ",{\"key\":\"OTHER-12\",\"fields\":{\"project\":"
            + "{\"key\":\"OTHER\"},\"summary\":\"Outside the project\"}}],\"total\":2}")
        : TrackerServer.json(404, "{}"));
    String id = start("say ready", "plan", ",\"endpoints\":[]").get("run").get("id").asString();
    String runPath = "/api/development/runs/" + id;
    awaitRun(id, RunsApiIT::idle, "the first turn to end");
    String url = mcpUrl(id, "gaterook_tickets");
    String token = token(id, "gaterook_tickets");
    assertThat(initialize(url, token)).isEqualTo(200);
    assertThat(initialize(url.replace("/run/tickets", "/default"), token)).isEqualTo(401);
    JsonNode listed = ticketCall(url, token, "list_tickets", Map.of("query", "related refund"));
    assertThat(listed.at("/structuredContent/items").valueStream().map(i -> i.path("key").asString()))
        .containsExactly("PAY-642");
    assertThat(listed.toString()).doesNotContain("OTHER-12", "Outside the project");
    assertThat(items(id, "permission")).isEmpty();
    assertThat(ticketCall(url, token, "get_ticket", Map.of("key", "PAY-642")).at("/structuredContent/title")
        .asString()).isEqualTo("Related refund");
    assertThat(ticketCall(url, token, "get_ticket", Map.of("key", "PAY-642")).toString()).doesNotContain(LEAKED);
    assertThat(ticketCall(url, token, "get_ticket", Map.of("key", "OTHER-642")).path("isError").asBoolean()).isTrue();
    Map<String, String> note = Map.of("key", "PAY-642", "body", "Checked " + LEAKED_IN_COMMENT);
    assertThat(ticketCall(url, token, "add_comment", note).path("isError").asBoolean()).isTrue();
    assertThat(jira.to("POST", "/rest/api/2/issue/10642/comment")).isEmpty();

    api.expect(200, HttpMethod.PATCH, runPath, "{\"mode\":\"ask\"}");
    var pending = CompletableFuture.supplyAsync(() -> ticketCall(url, token, "add_comment", note));
    awaitRun(id, r -> "permission".equals(r.path("waiting").asString()), "a comment decision");
    JsonNode ask = awaitItem(id, "permission", i -> "waiting".equals(i.at("/payload/state").asString()));
    assertThat(ask.at("/payload/command").asString()).contains("‹masked›").doesNotContain(LEAKED_IN_COMMENT);
    api.expect(200, HttpMethod.POST, runPath + "/permissions/" + ask.get("itemId").asString(),
        "{\"optionId\":\"deny\"}");
    assertThat(pending.get(10, TimeUnit.SECONDS).path("isError").asBoolean()).isTrue();
    assertThat(jira.to("POST", "/rest/api/2/issue/10642/comment")).isEmpty();

    var stale = CompletableFuture.supplyAsync(() -> ticketCall(url, token, "add_comment", note));
    awaitRun(id, r -> "permission".equals(r.path("waiting").asString()), "the second comment decision");
    JsonNode second = awaitItem(id, "permission", i -> "waiting".equals(i.at("/payload/state").asString()));
    api.expect(200, HttpMethod.PATCH, runPath, "{\"mode\":\"plan\"}");
    api.expect(200, HttpMethod.POST, runPath + "/permissions/" + second.get("itemId").asString(),
        "{\"optionId\":\"allow\"}");
    assertThat(stale.get(10, TimeUnit.SECONDS).path("isError").asBoolean()).isTrue();
    assertThat(jira.to("POST", "/rest/api/2/issue/10642/comment")).isEmpty();

    api.expect(200, HttpMethod.PATCH, runPath, "{\"mode\":\"edit\"}");
    assertThat(ticketCall(url, token, "add_comment", note).at("/structuredContent/added").asBoolean()).isTrue();
    assertThat(jira.to("POST", "/rest/api/2/issue/10642/comment")).singleElement().satisfies(q ->
        assertThat(q.getBody().utf8()).contains("Checked ‹masked›").doesNotContain(LEAKED_IN_COMMENT));
    assertThat(api.ok(runPath + "/approvals")).isEmpty();

    api.expect(200, HttpMethod.POST, runPath + "/stop", null);
    assertThat(initialize(url, token)).isEqualTo(401);
    api.expect(200, HttpMethod.POST, runPath + "/resume", null);
    awaitRun(id, RunsApiIT::idle, "the resumed run to wait");
    assertThat(initialize(url, token)).isEqualTo(401);
    assertThat(initialize(url, token(id, "gaterook_tickets"))).isEqualTo(200);
  }

  private static JsonNode ticketCall(String url, String token, String name, Map<String, String> arguments) {
    HttpRequest request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(30))
        .header("Content-Type", "application/json").header("Authorization", "Bearer " + token)
        .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(Map.of("jsonrpc", "2.0", "id", 1,
            "method", "tools/call", "params", Map.of("name", name, "arguments", arguments))))).build();
    HttpResponse<String> reply = HTTP.sendAsync(request, HttpResponse.BodyHandlers.ofString()).join();
    assertThat(reply.statusCode()).isEqualTo(200);
    return JSON.readTree(reply.body()).required("result");
  }

  // ── Protected places and attachments ────────────────────────────────────────────────────────────────────────

  @Test
  void editModeAsksBeforeTheAgentChangesHowGitOrAnAgentWorksInItsWorktree() throws Exception {
    JsonNode r = start("write .claude/settings.json {}", "edit", "").get("run");
    String id = r.get("id").asString();

    JsonNode ask = awaitItem(id, "permission", i -> "waiting".equals(i.at("/payload/state").asString()));
    assertThat(ask.at("/payload/reason").asString()).contains(".claude/settings.json",
        "which can run code or change how git, an editor or a coding agent works in this worktree");
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/permissions/" + ask.get("itemId").asString(),
        "{\"optionId\":\"deny\"}");

    awaitRun(id, RunsApiIT::idle, "the turn to end");
    JsonNode decided = items(id, "permission").getFirst();
    assertThat(decided.at("/payload/state").asString()).isEqualTo("denied");
    assertThat(decided.at("/payload/by").asString()).isEqualTo("person");
    assertThat(Path.of(r.get("worktree").asString()).resolve(".claude/settings.json")).doesNotExist();
  }

  @Test
  void aMessageCarriesTheFilesFoldersAndPicturesThePersonChose() throws Exception {
    JsonNode r = start("say ready", "edit", "").get("run");
    String id = r.get("id").asString();
    Path worktree = Path.of(r.get("worktree").asString());
    awaitRun(id, RunsApiIT::idle, "the first turn to end");
    Path chosen = Files.createDirectories(base.resolve("chosen-" + id));
    Path picture = Files.write(chosen.resolve("screen shot.png"), PNG);
    Path notes = Files.writeString(chosen.resolve("notes.txt"), "Round half up.\n");
    Path docs = Files.createDirectories(chosen.resolve("docs"));
    Files.writeString(docs.resolve("spec.md"), "# Spec\n");
    FileGrants grants = core.bean(FileGrants.class);
    String messages = "/api/development/runs/" + id + "/messages";

    // Refuse GateRook's own folder, an expired choice, and paths supplied alongside a token.
    String own = grants.grant(core.bean(GatewayPaths.class).home(), FileGrants.Purpose.AGENT_FOLDER);
    assertThat(api.expect(422, HttpMethod.POST, messages, attach("say hi", own)).get("field").asString())
        .isEqualTo("/attachments/0/token");
    // Nor the person's home folder or a folder that holds it: the agent could read everything in it.
    for (Path whole : List.of(userHome, base, Path.of("/"))) {
      assertThat(api.expect(422, HttpMethod.POST, messages, attach("say hi", grants.grant(whole,
          FileGrants.Purpose.AGENT_FOLDER))).get("detail").asString()).startsWith("Choose a folder inside your home "
              + "folder, not your whole home folder or a folder that holds it");
    }
    api.expect(422, HttpMethod.POST, messages, attach("say hi", "fg_unknown"));
    api.expect(422, HttpMethod.POST, messages, "{\"text\":\"say hi\",\"attachments\":[\"" + own + "\"]}");
    api.expect(422, HttpMethod.POST, messages, "{\"text\":\"say hi\",\"attachments\":[{\"token\":\"" + own
        + "\",\"path\":\"/etc\"}]}");
    assertThat(api.expect(422, HttpMethod.POST, messages, attach("say hi", "fg_1", "fg_2", "fg_3", "fg_4", "fg_5",
        "fg_6", "fg_7", "fg_8", "fg_9", "fg_10", "fg_11")).get("field").asString()).isEqualTo("/attachments");
    // A file too large refuses the whole message: its other files aren't kept and its folder isn't attached.
    Path large = Files.write(chosen.resolve("large.bin"), new byte[10 * 1024 * 1024 + 1]);
    assertThat(api.expect(422, HttpMethod.POST, messages, attach("say hi", grants.grant(docs,
        FileGrants.Purpose.AGENT_FOLDER), grants.grant(notes, FileGrants.Purpose.AGENT_FILE), grants.grant(large,
        FileGrants.Purpose.AGENT_FILE))).get("title").asString()).isEqualTo("Attachment too large");
    assertThat(items(id, "user")).hasSize(1);
    Path copies = core.bean(GatewayPaths.class).home().toRealPath().resolve("agents").resolve("attachments")
        .resolve(id);
    try (Stream<Path> kept = Files.walk(copies)) {
      assertThat(kept.filter(Files::isRegularFile)).isEmpty();
    }
    api.expect(200, HttpMethod.POST, messages, "{\"text\":\"read " + worktree.relativize(docs.resolve("spec.md"))
        + "\"}");
    JsonNode asked = awaitItem(id, "permission", i -> "waiting".equals(i.at("/payload/state").asString()));
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/permissions/" + asked.get("itemId")
        .asString(), "{\"optionId\":\"deny\"}");
    awaitRun(id, RunsApiIT::idle, "the turn that read a folder nobody attached to end");

    String file = grants.grant(notes, FileGrants.Purpose.AGENT_FILE);
    String image = grants.grant(picture, FileGrants.Purpose.AGENT_FILE);
    String folder = grants.grant(docs, FileGrants.Purpose.AGENT_FOLDER);
    // Named from the worktree, where the agent works: the text is masked, and a temporary folder's name may look like
    // a secret.
    api.expect(200, HttpMethod.POST, messages, attach("read " + worktree.relativize(docs.resolve("spec.md"))
        + "\nwrite " + worktree.relativize(docs.resolve("new.md")) + " x", file, image, folder));
    awaitRun(id, RunsApiIT::idle, "the second turn to end");

    JsonNode user = items(id, "user").getLast();
    assertThat(user.at("/payload/attachments").valueStream().map(a -> a.get("kind").asString() + " "
        + a.get("name").asString())).containsExactly("file notes.txt", "image screen shot.png", "folder docs");
    // The agent got the copy of the file and the folder by path, the picture as a picture.
    Path copy;
    try (Stream<Path> all = Files.walk(copies)) {
      copy = all.filter(p -> p.getFileName().toString().equals("notes.txt")).findFirst().orElseThrow();
    }
    assertThat(copy).hasContent("Round half up.");
    JsonNode sent = lines(runDir(id).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type")
        .asString())).toList().getLast().at("/message/content");
    assertThat(sent.get(0).get("text").asString()).contains("Attached file: " + copy,
        "Attached folder (read only): " + docs.toRealPath()).doesNotContain("screen shot.png");
    assertThat(sent.get(1).at("/source/media_type").asString()).isEqualTo("image/png");
    assertThat(Base64.getDecoder().decode(sent.get(1).at("/source/data").asString())).isEqualTo(PNG);
    // Attached, the folder is read only: reading it needs nobody (before, the person was asked), a change is refused.
    assertThat(items(id, "permission").stream().map(i -> i.at("/payload/state").asString() + " by "
        + i.at("/payload/by").asString())).containsExactly("denied by person", "denied by mode");
    assertThat(docs.resolve("new.md")).doesNotExist();
    // A choice is used once.
    api.expect(422, HttpMethod.POST, messages, attach("say again", file));
  }

  @Test
  void localFilesAndClipboardPicturesReachTheFirstTurnOnce() throws Exception {
    String runs = "/api/development/runs";
    String preview = preview().get("previewId").asString();
    FileGrants grants = core.bean(FileGrants.class);
    Path notes = Files.writeString(Files.createTempDirectory(base, "first-turn-").resolve("notes.txt"), "Total 42");
    var file = Map.of("token", grants.grant(notes, FileGrants.Purpose.AGENT_FILE));
    var screenshot = Map.of("clipboardPng", SCREENSHOT);
    var request = Map.of("previewId", preview, "message", "say Received.", "attachments", List.of(file, screenshot));
    int before = api.ok(runs).size();
    assertThat(api.sendUnsigned(HttpMethod.POST, runs, request).status()).isEqualTo(401);
    api.expect(409, HttpMethod.POST, runs, Map.of("previewId", "rp_expired", "attachments", List.of(file)));
    for (var refused : List.of(Map.of("path", notes.toString()), Map.of("token", "ft_expired"),
        Map.of("token", grants.grant(notes, FileGrants.Purpose.OPENAPI)), Map.of("clipboardPng", "bm90IGEgcG5n"),
        Map.of("token", grants.grant(Files.write(notes.resolveSibling("large.bin"), new byte[10 * 1024 * 1024 + 1]),
            FileGrants.Purpose.AGENT_FILE)))) {
      api.expect(422, HttpMethod.POST, runs, Map.of("previewId", preview, "attachments", List.of(file, refused)));
    }
    assertThat(api.ok(runs).size()).isEqualTo(before);
    String id = api.expect(201, HttpMethod.POST, runs, request).at("/run/id").asString();
    awaitRun(id, RunsApiIT::idle, "the first turn with local attachments");
    JsonNode user = items(id, "user").getFirst();
    assertThat(user.at("/payload/attachments").valueStream().map(a -> a.get("name").asString()))
        .containsExactly("notes.txt", "Screenshot.png");
    assertThat(core.bean(RunService.class).attachmentImage(id, user.get("itemId").asString(), 1).data())
        .isEqualTo(Base64.getDecoder().decode(SCREENSHOT));
    Path copy;
    Path copies = core.bean(GatewayPaths.class).home().toRealPath().resolve("agents/attachments").resolve(id);
    try (var files = Files.walk(copies)) {
      copy = files.filter(p -> p.getFileName().toString().equals("notes.txt")).findFirst().orElseThrow();
    }
    assertThat(copy).hasContent("Total 42");
    JsonNode prompt = lines(runDir(id).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type")
        .asString())).findFirst().orElseThrow().at("/message/content");
    assertThat(prompt.get(0).get("text").asString()).contains("Attached file: " + copy).doesNotContain(notes.toString());
    assertThat(prompt.get(1).at("/source/data").asString()).isEqualTo(SCREENSHOT);
    api.expect(422, HttpMethod.POST, runs + "/" + id + "/messages", Map.of("text", "again", "attachments", List.of(file)));
  }

  @Test
  void pastedScreenshotsAreValidatedAndDeliveredWithTheMessage() throws Exception {
    String id = start("say ready", "edit", "").at("/run/id").asString();
    awaitRun(id, RunsApiIT::idle, "the first turn to end");
    String url = "/api/development/runs/" + id + "/messages";
    String png = SCREENSHOT;
    Map<String, String> image = Map.of("clipboardPng", png);
    Map<String, Object> message = Map.of("text", "say received", "attachments", List.of(image, image));
    assertThat(api.sendUnsigned(HttpMethod.POST, url, message).status()).isEqualTo(401);
    api.expect(409, HttpMethod.POST, url, Map.of("text", "say stale", "agentGeneration", 1, "attachments", List.of(image)));
    for (Object invalid : List.of(Map.of("clipboardPng", "#"), Map.of("clipboardPng", "bm90IGEgcG5n"),
        Map.of("clipboardPng", png, "token", "ft_1"), Map.of("clipboardPng", png, "path", "/screenshot.png"))) {
      api.expect(422, HttpMethod.POST, url, Map.of("text", "say invalid", "attachments", List.of(invalid)));
    }
    api.expect(422, HttpMethod.POST, url, Map.of("text", "say too many", "attachments",
        java.util.Collections.nCopies(11, image)));
    String oversized = "A".repeat(4 * ((10 * 1024 * 1024 + 2) / 3));
    assertThat(api.expect(422, HttpMethod.POST, url, Map.of("text", "say too large", "attachments",
        List.of(Map.of("clipboardPng", oversized)))).get("title").asString()).isEqualTo("Attachment too large");

    // A screenshot shares the message's limit with files on disk.
    FileGrants grants = core.bean(FileGrants.class);
    Path tmp = Files.createTempDirectory(base, "paste-");
    List<Map<String, String>> mixed = new ArrayList<>();
    for (int size : List.of(10, 10, 5)) {
      Path file = Files.write(tmp.resolve("notes-" + mixed.size() + ".txt"), new byte[size * 1024 * 1024]);
      mixed.add(Map.of("token", grants.grant(file, FileGrants.Purpose.AGENT_FILE)));
    }
    mixed.add(image);
    assertThat(api.expect(422, HttpMethod.POST, url, Map.of("text", "say too large", "attachments", mixed))
        .get("title").asString()).isEqualTo("Attachment too large");
    assertThat(items(id, "user")).hasSize(1);
    Path copies = core.bean(GatewayPaths.class).home().resolve("agents/attachments").resolve(id);
    try (Stream<Path> kept = Files.walk(copies)) {
      assertThat(kept.filter(Files::isRegularFile)).isEmpty();
    }

    Map<String, String> file = Map.of("token", grants.grant(Files.writeString(tmp.resolve("notes.txt"), "Ready."),
        FileGrants.Purpose.AGENT_FILE));
    api.expect(422, HttpMethod.POST, url, Map.of("text", "say invalid", "attachments",
        List.of(file, Map.of("clipboardPng", "#"))));
    api.expect(200, HttpMethod.POST, url, Map.of("text", "say received", "attachments", List.of(image, file, image)));
    awaitRun(id, RunsApiIT::idle, "the agent to receive the screenshots");
    assertThat(items(id, "user").getLast().at("/payload/attachments").valueStream().map(a -> a.get("name").asString()))
        .containsExactly("Screenshot.png", "notes.txt", "2-Screenshot.png");
    JsonNode prompt = lines(runDir(id).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type")
        .asString())).toList().getLast().at("/message/content");
    for (int i : List.of(1, 2)) {
      assertThat(prompt.get(i).at("/source/media_type").asString()).isEqualTo("image/png");
      assertThat(prompt.get(i).at("/source/data").asString()).isEqualTo(png);
    }
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
    api.expect(200, HttpMethod.POST, url, Map.of("text", "say resumed", "resumeIfNeeded", true,
        "agentGeneration", 0, "attachments", List.of(image)));
    awaitItem(id, "text", t -> "resumed".equals(t.at("/payload/text").asString()));
    JsonNode resumed = lines(runDir(id).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type")
        .asString())).toList().getLast().at("/message/content/1/source");
    assertThat(resumed.get("media_type").asString()).isEqualTo("image/png");
    assertThat(resumed.get("data").asString()).isEqualTo(png);
  }

  @Test
  void imagePreviewsStayBoundToTheirQueuedAndSentMessage() throws Exception {
    String id = start("ask Continue?", "edit", "").at("/run/id").asString();
    String root = "/api/development/runs/" + id;
    JsonNode question = awaitItem(id, "question", i -> "waiting".equals(i.at("/payload/state").asString()));
    Path folder = Files.createTempDirectory(base, "preview-");
    Path png = Files.write(folder.resolve("picture.png"), PNG);
    Path text = Files.writeString(folder.resolve("text.png"), "text, despite the name");
    FileGrants grants = core.bean(FileGrants.class);
    JsonNode queued = api.expect(200, HttpMethod.POST, root + "/messages", attach("say seen",
        grants.grant(png, FileGrants.Purpose.AGENT_FILE), grants.grant(text, FileGrants.Purpose.AGENT_FILE)))
        .at("/run/queue/0");
    assertThat(queued.at("/attachments/0/preview").asBoolean()).isTrue();
    assertThat(queued.at("/attachments/1/preview").asBoolean()).isFalse();
    String item = queued.get("id").asString();
    String url = root + "/items/" + item + "/attachments/0/image";
    assertThat(api.sendUnsigned(HttpMethod.GET, url, null).status()).isEqualTo(401);
    api.expect(404, HttpMethod.GET, url.replace("/0/image", "/1/image"), null);
    api.expect(404, HttpMethod.GET, url.replace("/0/image", "/10/image"), null);
    Files.delete(png);
    TestHttp client = new TestHttp(api.port(), TestGateway.launchSecret());
    var response = HTTP.send(client.request(url).header(LaunchSecret.HEADER, client.sign("GET", url))
        .GET().build(), HttpResponse.BodyHandlers.ofByteArray());
    assertThat(response.statusCode()).isEqualTo(200);
    assertThat(response.headers().firstValue("Content-Type")).contains("image/png");
    assertThat(response.headers().firstValue("X-Content-Type-Options")).contains("nosniff");
    assertThat(response.headers().firstValue("Cache-Control").orElseThrow()).contains("no-store");
    assertThat(response.body()).isEqualTo(PNG);

    api.expect(200, HttpMethod.POST, root + "/answers", Map.of("itemId", question.get("itemId").asString(), "text", "Yes"));
    awaitRun(id, RunsApiIT::idle, "the image to reach the agent");
    JsonNode sent = awaitItem(id, "user", i -> item.equals(i.get("itemId").asString()));
    assertThat(sent.at("/payload/attachments/0/preview").isBoolean()).isTrue();
    assertThat(sent.at("/payload/attachments").toString()).doesNotContain("sha256", folder.toString());
    assertThat(api.get(url).status()).isEqualTo(200);
    String other = start("say ready", "edit", "").at("/run/id").asString();
    api.expect(404, HttpMethod.GET, url.replace(id, other), null);
    Path home = core.home();
    core.close();
    open(home);
    assertThat(core.bean(RunService.class).attachmentImage(id, item, 0).data()).isEqualTo(PNG);

    Path copy;
    try (var files = Files.walk(home.resolve("agents/attachments").resolve(id))) {
      copy = files.filter(p -> p.getFileName().toString().equals("picture.png")).findFirst().orElseThrow();
    }
    Files.writeString(copy, "GIF89a changed");
    api.expect(404, HttpMethod.GET, url, null);
    Files.delete(copy);
    Files.createSymbolicLink(copy, Files.write(folder.resolve("replacement.png"), PNG));
    api.expect(404, HttpMethod.GET, url, null);
    Files.delete(copy);
    Files.write(copy, PNG);
    assertThat(api.get(url).status()).isEqualTo(200);
    core.jdbc().update("update development_run_item set payload = replace(payload, 'picture.png', 'text.png') "
        + "where run_id = ? and item_id = ?", id, item);
    api.expect(404, HttpMethod.GET, url, null);
    assertThat(items(id, "user").getLast().at("/payload/attachments/0").has("preview")).isFalse();
  }

  // ── How many runs at once, resume ───────────────────────────────────────────────────────────────────────────

  @Test
  void aConfirmedSwitchEndsTheReviewedTurnAndKeepsQueuedMessagesWithTheirOriginalAgent() throws Exception {
    String id = start("ask Ship it?", "edit", ",\"skills\":[],\"endpoints\":[\"default\"]").at("/run/id").asString();
    String path = "/api/development/runs/" + id;
    String url = path + "/switch-agent";
    awaitItem(id, "question", item -> "waiting".equals(item.at("/payload/state").asString()));
    queue(id, "Only for the first account");
    JsonNode working = awaitRun(id, r -> "question".equals(r.get("waiting").asString()), "the question to wait");
    String account = api.expect(201, HttpMethod.POST, "/api/development/agents/claude-code/accounts",
        "{\"name\":\"Next account\"}").get("id").asString();
    String oldToken = token(id, "default");
    String endpoint = mcpUrl(id, "default");
    var change = JSON.readTree(switchTo(working, "claude-code", account)).deepCopy().asObject();
    api.expect(409, HttpMethod.POST, url, change.toString());
    api.expect(422, HttpMethod.POST, url, change.put("interruptActiveTurn", "true").toString());
    change.put("interruptActiveTurn", true);
    assertThat(api.sendUnsigned(HttpMethod.POST, url, change.toString()).status()).isEqualTo(401);
    api.expect(409, HttpMethod.POST, url, change.deepCopy().put("version", working.get("version").asLong() - 1)
        .toString());
    api.expect(409, HttpMethod.POST, url, change.put("contextDigest", "0".repeat(64)).toString());
    assertThat(run(id).get("state").asString()).isEqualTo("working");
    assertThat(initialize(endpoint, oldToken)).isEqualTo(200);

    change.put("contextDigest", api.ok(path + "/switch-context").get("digest").asString());
    api.expect(200, HttpMethod.POST, url, change.toString());
    JsonNode switched = awaitRun(id, RunsApiIT::idle, "the new account to open");
    assertThat(switched.get("accountId").asString()).isEqualTo(account);
    assertThat(switched.get("agentGeneration").asLong()).isEqualTo(1);
    assertThat(switched.get("worktree")).isEqualTo(working.get("worktree"));
    assertThat(switched.get("queue")).isEmpty();
    assertThat(switched.get("waiting").isNull()).isTrue();
    assertThat(items(id, "question")).singleElement().satisfies(item ->
        assertThat(item.at("/payload/state").asString()).isEqualTo("ended"));
    assertThat(items(id, "notice")).anySatisfy(item ->
        assertThat(item.at("/payload/text").asString()).endsWith("Only for the first account"));
    assertThat(said(id)).containsExactly("ask Ship it?");
    assertThat(initialize(endpoint, oldToken)).isEqualTo(401);
    api.expect(409, HttpMethod.POST, url, change.toString());
  }

  @Test
  void aSwitchStartsTheSelectedProviderInTheSameWorktreeAndRetiresThePreviousGrants() throws Exception {
    String id = start("write progress.txt half done\ntodo\nsay previous conversation", "edit",
        ",\"model\":\"sonnet\",\"effort\":\"high\",\"endpoints\":[\"default\"],\"skills\":[\"/ecc:generating-python-installer\"]")
        .at("/run/id").asString();
    JsonNode reviewed = awaitRun(id, RunsApiIT::idle, "Claude Code to finish");
    assertThat(reviewed.get("needsContext").asBoolean()).isFalse();
    String account = core.bean(AgentAccounts.class).list("codex").getFirst().id();
    String url = "/api/development/runs/" + id;
    String change = switchTo(reviewed, "codex", account);
    String oldEndpoint = token(id, "default");
    String oldTickets = token(id, "gaterook_tickets");
    String endpointUrl = mcpUrl(id, "default");
    String ticketsUrl = mcpUrl(id, "gaterook_tickets");
    assertThat(api.sendUnsigned(HttpMethod.POST, url + "/switch-agent", change).status()).isEqualTo(401);
    api.expect(422, HttpMethod.POST, url + "/switch-agent", change);
    assertThat(initialize(endpointUrl, oldEndpoint)).isEqualTo(200);
    assertThat(run(id).get("agent").asString()).isEqualTo("claude-code");

    Path script = base.resolve("codex-switch.json");
    Path transcript = base.resolve("codex-switch.jsonl");
    Files.writeString(script, """
        [{"expect":"initialize"},{"reply":"initialize","result":{}},
         {"expect":"thread/start"},{"reply":"thread/start","result":{"thread":{"id":"new-thread"}}},
         {"expect":"turn/start"},{"reply":"turn/start","result":{"turn":{"id":"new-turn"}}},
         {"send":{"method":"turn/completed","params":{"turn":{"id":"new-turn","status":"failed","items":[],
          "error":{"message":"This account has reached its limit.","codexErrorInfo":"usageLimitExceeded"}}}}}]
        """);
    Path program = fakeAgent("codex", script, transcript);
    try {
      api.expect(422, HttpMethod.POST, url + "/switch-agent", switchTo(reviewed, "codex",
          reviewed.get("accountId").asString()));
      api.expect(200, HttpMethod.POST, url + "/switch-agent", change);
      JsonNode switched = awaitRun(id, RunsApiIT::idle, "Codex to open the new thread");
      assertThat(switched.get("agent").asString()).isEqualTo("codex");
      assertThat(switched.get("needsContext").asBoolean()).isTrue();
      assertThat(switched.get("accountId").asString()).isEqualTo(account);
      for (String field : List.of("worktree", "branch", "mode", "endpoints")) {
        assertThat(switched.get(field)).as(field).isEqualTo(reviewed.get(field));
      }
      assertThat(Path.of(switched.get("worktree").asString()).resolve("progress.txt")).hasContent("half done");
      assertThat(switched.get("model").isNull()).isTrue();
      assertThat(switched.get("effort").isNull()).isTrue();
      assertThat(reviewed.get("plan").isNull()).isFalse();
      assertThat(switched.get("plan").isNull()).isTrue();
      assertThat(plan(id).get("summary").isNull()).isTrue();
      assertThat(items(id, "agent-switch")).singleElement().satisfies(item -> {
        assertThat(item.at("/payload/fromAgent").asString()).isEqualTo("claude-code");
        assertThat(item.at("/payload/agent").asString()).isEqualTo("codex");
      });
      api.expect(409, HttpMethod.POST, url + "/switch-agent", change);
      assertThat(initialize(endpointUrl, oldEndpoint)).isEqualTo(401);
      assertThat(initialize(ticketsUrl, oldTickets)).isEqualTo(401);
      List<JsonNode> setup = lines(transcript);
      assertThat(setup.stream().map(frame -> frame.path("method").asString()))
          .contains("thread/start").doesNotContain("thread/resume", "turn/start");
      String bearer = setup.stream().filter(frame -> "thread/start".equals(frame.path("method").asString()))
          .findFirst().orElseThrow().at("/params/config/mcp_servers.default/http_headers/Authorization").asString();
      assertThat(initialize(endpointUrl, bearer.substring("Bearer ".length()))).isEqualTo(200);

      Path note = Files.writeString(base.resolve("handover.txt"), "Rounding examples.");
      String grant = core.bean(FileGrants.class).grant(note, FileGrants.Purpose.AGENT_FILE);
      String message = attach("Finish the rounding tests.", grant);
      api.expect(409, HttpMethod.POST, url + "/messages", message);
      var nextMessage = JSON.readTree(message).deepCopy().asObject();
      api.expect(409, HttpMethod.POST, url + "/messages", nextMessage.put("agentGeneration", 0).toString());
      nextMessage.put("agentGeneration", switched.get("agentGeneration").asLong()).put("onlyAfterSwitch", true);
      api.expect(200, HttpMethod.POST, url + "/messages", nextMessage.toString());
      awaitRun(id, r -> idle(r) && !r.get("needsContext").asBoolean(), "Codex to finish its first turn");
      String repeat = JSON.createObjectNode().put("text", "Continue the task")
          .put("agentGeneration", switched.get("agentGeneration").asLong()).put("onlyAfterSwitch", true).toString();
      api.expect(409, HttpMethod.POST, url + "/messages", repeat);
      assertThat(items(id, "usage")).anyMatch(i -> i.at("/payload/limitReached").asBoolean(false));
      assertThat(text(id)).contains("previous conversation");
      JsonNode next = lines(transcript).stream().filter(f -> "turn/start".equals(f.path("method").asString()))
          .findFirst().orElseThrow();
      assertThat(next.at("/params/input/0/text").asString()).contains("PAY-311", "Finish the rounding tests.")
          .doesNotContain("previous conversation", "/ecc:generating-python-installer");
    } finally {
      Files.delete(program);
    }
  }

  @Test
  void switchingToAntigravityGivesItLiveSkillAndTicketTools() throws Exception {
    jira.json("GET", "/rest/api/2/issue/PAY-713", 200, """
        {"id":"10713","key":"PAY-713","fields":{"summary":"Review rounding","project":{"key":"PAY"}}}
        """);
    String id = start("say ready", "plan", ",\"endpoints\":[],\"skills\":[]").at("/run/id").asString();
    JsonNode previous = awaitRun(id, RunsApiIT::idle, "Claude Code to finish");
    String oldToken = token(id, "gaterook_tickets");
    String url = mcpUrl(id, "gaterook_tickets");
    String runPath = "/api/development/runs/" + id;
    Path script = Files.writeString(base.resolve("antigravity-switch.json"), """
        [{"expect":"initialize"},{"reply":"initialize","result":{"protocolVersion":1,
          "agentCapabilities":{"mcpCapabilities":{"http":true}}}},
         {"expect":"session/new"},{"reply":"session/new","result":{"sessionId":"antigravity-task"}}]
        """);
    Path transcript = base.resolve("antigravity-switch.jsonl");
    Path program = fakeAgent("agy", script, transcript);
    try {
      String account = core.bean(AgentAccounts.class).list("antigravity").getFirst().id();
      api.expect(200, HttpMethod.POST, runPath + "/switch-agent", switchTo(previous, "antigravity", account));
      awaitRun(id, r -> idle(r) && "antigravity".equals(r.path("agent").asString()), "Antigravity to open");
      JsonNode servers = lines(transcript).stream().filter(frame -> "session/new".equals(frame.path("method").asString()))
          .findFirst().orElseThrow().at("/params/mcpServers");
      JsonNode tickets = servers.valueStream().filter(s -> "gaterook_tickets".equals(s.path("name").asString()))
          .findFirst().orElseThrow();
      assertThat(tickets.path("type").asString()).isEqualTo("http");
      assertThat(tickets.path("url").asString()).isEqualTo(url);
      assertThat(tickets.at("/headers/0/name").asString()).isEqualTo("Authorization");
      String bearer = tickets.at("/headers/0/value").asString().substring("Bearer ".length());
      assertThat(initialize(url, oldToken)).isEqualTo(401);
      String skill = "/ecc:angular-developer";
      assertThat(ticketCall(url, bearer, "list_skills", Map.of("query", skill)).at("/structuredContent/skills")
          .valueStream().map(s -> s.path("id").asString())).containsExactly(skill);
      assertThat(ticketCall(url, bearer, "get_skill", Map.of("id", skill))
          .at("/structuredContent/instructions").asString()).contains("Angular");
      assertThat(ticketCall(url, bearer, "get_ticket", Map.of("key", "PAY-713"))
          .at("/structuredContent/title").asString()).isEqualTo("Review rounding");
      assertThat(ticketCall(url, bearer, "get_ticket", Map.of("key", "OTHER-42")).path("isError").asBoolean()).isTrue();
      api.expect(200, HttpMethod.POST, runPath + "/stop", null);
      assertThat(initialize(url, bearer)).isEqualTo(401);
    } finally {
      Files.delete(program);
    }
  }

  @Test
  void aStoppedRunCanSwitchAgentsAndSendAMessageWhileItsBranchIsBeingMergedOnADetachedHead() throws Exception {
    JsonNode started = start("say started", "edit", "").get("run");
    String id = started.get("id").asString();
    String url = "/api/development/runs/" + id;
    awaitRun(id, RunsApiIT::idle, "the first agent to finish");
    JsonNode stopped = api.expect(200, HttpMethod.POST, url + "/stop", null);
    Path worktree = Path.of(stopped.get("worktree").asString());
    String branch = stopped.get("branch").asString();
    TestRepos.commit(worktree, "README.md", "Task instructions\n", "Update the task instructions");
    String taskTip = TestRepos.head(worktree);
    TestRepos.git(worktree, "switch", "--detach", stopped.get("baseSha").asString());
    TestRepos.commit(worktree, "README.md", "Updated instructions\n", "Update the base instructions");
    String detachedTip = TestRepos.head(worktree);
    assertThat(TestRepos.GIT.run(worktree, "merge", "--no-edit", branch).exit()).isEqualTo(1);
    String unmerged = TestRepos.GIT.run(worktree, "ls-files", "--unmerged").out();
    assertThat(unmerged.lines()).hasSize(3);
    String partialResolution = "Partial resolution awaiting review\n";
    Files.writeString(worktree.resolve("README.md"), partialResolution);

    Path script = Files.writeString(base.resolve("codex-merge.json"), """
        [{"expect":"initialize"},{"reply":"initialize","result":{}},
         {"expect":"thread/start"},{"reply":"thread/start","result":{"thread":{"id":"merge-thread"}}},
         {"expect":"turn/start"},{"reply":"turn/start","result":{"turn":{"id":"merge-turn"}}},
         {"send":{"method":"turn/completed","params":{"turn":{"id":"merge-turn","status":"completed","items":[]}}}}]
        """);
    Path transcript = base.resolve("codex-merge.jsonl");
    Path program = fakeAgent("codex", script, transcript);
    try {
      String account = core.bean(AgentAccounts.class).list("codex").getFirst().id();
      api.expect(200, HttpMethod.POST, url + "/switch-agent", switchTo(stopped, "codex", account));
      JsonNode switched = awaitRun(id, RunsApiIT::idle, "Codex to open the worktree");
      assertThat(switched.get("agent").asString()).isEqualTo("codex");
      assertThat(switched.get("worktree").asString()).isEqualTo(worktree.toString());
      String message = "Explain the pending conflict.";
      api.expect(200, HttpMethod.POST, url + "/messages", JSON.createObjectNode().put("text", message)
          .put("agentGeneration", switched.get("agentGeneration").asLong()).toString());
      awaitRun(id, RunsApiIT::idle, "Codex to finish the turn");
      assertThat(lines(transcript).stream().filter(f -> "turn/start".equals(f.path("method").asString())))
          .singleElement().satisfies(f -> assertThat(f.at("/params/input/0/text").asString()).contains(message));
      assertThat(TestRepos.git(worktree, "branch", "--show-current")).isEmpty();
      assertThat(TestRepos.head(worktree)).isEqualTo(detachedTip);
      assertThat(TestRepos.git(worktree, "rev-parse", "MERGE_HEAD")).isEqualTo(taskTip);
      assertThat(TestRepos.git(worktree, "rev-parse", "refs/heads/" + branch)).isEqualTo(taskTip);
      assertThat(TestRepos.GIT.run(worktree, "ls-files", "--unmerged").out()).isEqualTo(unmerged);
      assertThat(Files.readString(worktree.resolve("README.md"))).isEqualTo(partialResolution);
    } finally {
      Files.delete(program);
    }
  }

  @Test
  void switchingCanShareOnlyTheReviewedSummaryOnceEvenAfterAResume() throws Exception {
    String id = start("say Round half cents up.\nsay Keep the existing public API.", "edit",
        ",\"skills\":[\"/ecc:generating-python-installer\"]")
        .at("/run/id").asString();
    String url = "/api/development/runs/" + id;
    awaitRun(id, RunsApiIT::idle, "the first account to finish");
    String account = api.expect(201, HttpMethod.POST, "/api/development/agents/claude-code/accounts",
        "{\"name\":\"Summary account\"}").get("id").asString();
    assertThat(api.sendUnsigned(HttpMethod.GET, url + "/switch-context", null).status()).isEqualTo(401);
    JsonNode first = api.ok(url + "/switch-context");
    assertThat(first.get("text").asString()).startsWith("Selected task skills (read with get_skill)\n/ecc:generating-python-installer\n\n")
        .contains("Round half cents up.", "Keep the existing public API.");

    String secretMessage = "say Audit the rounding tests. " + LEAKED;
    api.expect(200, HttpMethod.POST, url + "/messages", JSON.createObjectNode().put("text", secretMessage).toString());
    awaitRun(id, RunsApiIT::idle, "the requested test audit");
    JsonNode stopped = api.expect(200, HttpMethod.POST, url + "/stop", null);
    var change = JSON.readTree(switchTo(stopped, "claude-code", account)).deepCopy().asObject();
    change.put("contextDigest", first.get("digest").asString());
    assertThat(api.expect(409, HttpMethod.POST, url + "/switch-agent", change.toString()).get("title").asString())
        .isEqualTo("Conversation changed");
    assertThat(run(id).get("agentGeneration").asLong()).isZero();
    JsonNode reviewed = api.ok(url + "/switch-context");
    String summary = reviewed.get("text").asString();
    assertThat(summary).contains("Round half cents up.", "Audit the rounding tests.").doesNotContain(LEAKED);
    change.put("contextDigest", reviewed.get("digest").asString());
    api.expect(200, HttpMethod.POST, url + "/switch-agent", change.toString());
    awaitRun(id, RunsApiIT::idle, "the selected account to start");
    api.expect(200, HttpMethod.POST, url + "/stop", null);
    api.expect(200, HttpMethod.POST, url + "/resume", null);
    awaitRun(id, RunsApiIT::idle, "the selected account to resume");
    api.expect(200, HttpMethod.POST, url + "/messages",
        "{\"text\":\"say checking the tests\",\"agentGeneration\":1,\"onlyAfterSwitch\":true}");
    awaitRun(id, r -> idle(r) && !r.get("needsContext").asBoolean(), "the reviewed summary to arrive");
    api.expect(200, HttpMethod.POST, url + "/messages", "{\"text\":\"say done\",\"agentGeneration\":1}");
    awaitRun(id, RunsApiIT::idle, "the next message to arrive");
    List<String> received = lines(runDir(id + "-1").resolve("stdin.jsonl")).stream()
        .filter(f -> "user".equals(f.path("type").asString())).map(f -> f.at("/message/content/0/text").asString())
        .toList();
    assertThat(received).hasSize(2);
    assertThat(received.getFirst()).contains(summary).endsWith("say checking the tests").doesNotContain(LEAKED);
    assertThat(received.getLast()).isEqualTo("say done");
  }

  @Test
  void switchingAccountsChecksTheReviewedVersionAndStartsANewConversation() throws Exception {
    String id = start("say first account", "edit", ",\"skills\":[]").at("/run/id").asString();
    JsonNode idle = awaitRun(id, RunsApiIT::idle, "the first account to finish");
    RunRows rows = core.bean(RunRows.class);
    String originalSession = rows.get(id).getSessionId();
    JsonNode second = api.expect(201, HttpMethod.POST, "/api/development/agents/claude-code/accounts",
        "{\"name\":\"Second account\"}");
    String account = second.get("id").asString();
    String url = "/api/development/runs/" + id;
    String stale = switchTo(idle, "claude-code", account);
    api.expect(200, HttpMethod.POST, url + "/stop", null);
    api.expect(409, HttpMethod.POST, url + "/switch-agent", stale);
    api.expect(200, HttpMethod.POST, url + "/switch-agent", switchTo(run(id), "claude-code", account));
    JsonNode switched = awaitRun(id, RunsApiIT::idle, "the second account to open");
    assertThat(switched.get("accountId").asString()).isEqualTo(account);
    assertThat(rows.get(id).getSessionId()).isNotBlank().isNotEqualTo(originalSession);
    api.expect(200, HttpMethod.POST, url + "/stop", null);
    api.expect(200, HttpMethod.POST, url + "/resume", null);
    assertThat(awaitRun(id, RunsApiIT::idle, "the second account to resume").get("needsContext").asBoolean()).isTrue();
    api.expect(200, HttpMethod.POST, url + "/messages", "{\"text\":\"say second account\",\"agentGeneration\":1}");
    awaitItem(id, "text", t -> "second account".equals(t.at("/payload/text").asString()));
    assertThat(text(id)).contains("first account", "second account");
    JsonNode delivered = lines(runDir(id + "-1").resolve("stdin.jsonl")).stream()
        .filter(f -> "user".equals(f.path("type").asString())).findFirst().orElseThrow();
    assertThat(delivered.at("/message/content").toString()).contains("PAY-311", "say second account")
        .doesNotContain("say first account");
  }

  @Test
  void anAccountRunsAsManyAtOnceAsTheSettingSaysAtStartAndAtResume() throws Exception {
    SettingStore settings = core.bean(SettingStore.class);
    settings.put("development", JSON.readTree("{\"runsPerAccount\":1}"), null);
    try {
      String first = start("say one", "edit", "").at("/run/id").asString();
      awaitRun(first, RunsApiIT::idle, "the first run's turn to end");
      long worktrees = worktrees();

      JsonNode p = preview();
      assertThat(p.get("problems").toString()).contains("1 run of ", " is active, the most it runs at once. Stop one "
          + "to start another.");
      JsonNode refused = api.expect(409, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\""
          + p.get("previewId").asString() + "\"}");
      assertThat(refused.get("title").asString()).isEqualTo("Too many runs");
      assertThat(worktrees()).as("a refused start makes no worktree").isEqualTo(worktrees);

      api.expect(200, HttpMethod.POST, "/api/development/runs/" + first + "/stop", null);
      String second = start("say two", "edit", "").at("/run/id").asString();
      awaitRun(second, RunsApiIT::idle, "the second run's turn to end");
      assertThat(api.expect(409, HttpMethod.POST, "/api/development/runs/" + first + "/resume", null).toString())
          .contains("Too many runs", "the most it runs at once");
      assertThat(run(first).get("state").asString()).isEqualTo("stopped");

      api.expect(200, HttpMethod.POST, "/api/development/runs/" + second + "/stop", null);
      api.expect(200, HttpMethod.POST, "/api/development/runs/" + first + "/resume", null);
      awaitRun(first, RunsApiIT::idle, "the resumed run to wait");
    } finally {
      settings.put("development", JSON.readTree("{}"), null);
    }
  }

  @Test
  void aStoppedRunResumesItsConversationWithNewTokensAndItsItemsInOrder() throws Exception {
    String id = start("say first turn", "edit", ",\"endpoints\":[\"default\"]").at("/run/id").asString();
    awaitRun(id, RunsApiIT::idle, "the first turn to end");
    String url = mcpUrl(id, "default");
    String before = token(id, "default");
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/messages", "{\"text\":\"say hi\"}");
    // Only Codex's conversation is read from another app: Claude Code's program doesn't start for it (one launch).
    api.expect(202, HttpMethod.POST, "/api/development/runs/" + id + "/catch-up", null);
    api.expect(404, HttpMethod.POST, "/api/development/runs/dr_none/catch-up", null);

    String messages = "/api/development/runs/" + id + "/messages";
    String next = "{\"text\":\"say second turn\",\"resumeIfNeeded\":true,\"agentGeneration\":0}";
    assertThat(api.sendUnsigned(HttpMethod.POST, messages, next).status()).isEqualTo(401);
    api.expect(409, HttpMethod.POST, messages, "{\"text\":\"stale draft\",\"resumeIfNeeded\":true,\"agentGeneration\":1}");
    api.expect(422, HttpMethod.POST, messages, "{\"text\":\" \",\"resumeIfNeeded\":true}");
    api.expect(422, HttpMethod.POST, messages, "{\"text\":\"invalid grant\",\"resumeIfNeeded\":true,"
        + "\"attachments\":[{\"token\":\"fg_unknown\"}]}");
    assertThat(run(id).get("state").asString()).isEqualTo("stopped");
    assertThat(lines(runDir(id).resolve("launches.jsonl"))).hasSize(1);

    api.expect(200, HttpMethod.POST, messages, next);
    awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("second turn"));
    awaitRun(id, RunsApiIT::idle, "the second turn to end");
    assertThat(said(id)).containsExactly("say first turn", "say second turn");
    assertThat(run(id).get("endedAt").isNull()).isTrue();
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/resume", null);
    String after = token(id, "default");
    assertThat(after).isNotEqualTo(before);
    assertThat(initialize(url, before)).isEqualTo(401);
    assertThat(initialize(url, after)).isEqualTo(200);

    // The program started again on the same conversation.
    List<JsonNode> launches = lines(runDir(id).resolve("launches.jsonl"));
    assertThat(launches).hasSize(2);
    String session = arg(launches.get(0), "--session-id");
    assertThat(session).isNotBlank();
    assertThat(arg(launches.get(1), "--resume")).isEqualTo(session);
    assertThat(arg(launches.get(1), "--session-id")).isNull();
    // One conversation, in order: the first turn, the notice of the resume, the second turn.
    List<JsonNode> all = items(id);
    assertThat(all.stream().map(i -> i.get("position").asLong()).toList()).isSorted().doesNotHaveDuplicates();
    assertThat(all.stream().map(i -> i.get("itemId").asString())).doesNotHaveDuplicates();
    List<String> said = all.stream().filter(i -> Set.of("text", "notice").contains(i.get("kind").asString()))
        .map(i -> i.at("/payload/text").asString()).filter(t -> t.equals("first turn") || t.equals("second turn")
            || t.startsWith("The run was resumed")).toList();
    assertThat(said).containsExactly("first turn", "The run was resumed: Claude Code continues its conversation.",
        "second turn");
  }

  @Test
  void concurrentFollowUpsReopenOneSessionAndEachReachTheAgentOnce() throws Exception {
    String id = start("say initial", "edit", "").at("/run/id").asString();
    String url = "/api/development/runs/" + id;
    awaitRun(id, RunsApiIT::idle, "the first turn to finish");
    api.expect(200, HttpMethod.POST, url + "/stop", null);
    CompletableFuture<Void> startSending = new CompletableFuture<>();
    var requests = List.of("first", "second").stream().map(word -> startSending.thenRunAsync(() ->
        api.expect(200, HttpMethod.POST, url + "/messages", JSON.createObjectNode().put("text", "say " + word)
            .put("resumeIfNeeded", true)))).toList();
    startSending.complete(null);
    for (var request : requests) request.get(30, TimeUnit.SECONDS);
    for (String reply : List.of("first", "second")) {
      awaitItem(id, "text", t -> reply.equals(t.at("/payload/text").asString()));
    }
    awaitRun(id, RunsApiIT::idle, "both follow-ups to finish");
    assertThat(lines(runDir(id).resolve("launches.jsonl"))).hasSize(2);
    assertThat(said(id)).containsExactlyInAnyOrder("say initial", "say first", "say second");
  }

  // ── Discard ─────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void discardingTakesTheBranchNameAndDeletesTheWorktreeTheBranchAndThePrivateFolders() throws Exception {
    JsonNode r = start("write gone.txt bye", "edit", ",\"endpoints\":[\"default\"]").get("run");
    String id = r.get("id").asString();
    String branch = r.get("branch").asString();
    Path worktree = Path.of(r.get("worktree").asString());
    awaitRun(id, RunsApiIT::idle, "the turn to end");
    String url = mcpUrl(id, "default");
    String token = token(id, "default");
    String discard = "/api/development/runs/" + id + "/discard";

    assertThat(api.expect(422, HttpMethod.POST, discard, "{\"confirm\":\"main\"}").get("field").asString())
        .isEqualTo("/confirm");
    api.expect(422, HttpMethod.POST, discard, "{}");
    api.expect(422, HttpMethod.POST, discard, "{\"confirm\":\"" + branch + "\",\"force\":true}");
    assertThat(worktree.resolve("gone.txt")).hasContent("bye");
    Path scratch = scratchpad(id);
    assertThat(scratch).isDirectory();

    JsonNode done = api.expect(200, HttpMethod.POST, discard, "{\"confirm\":\"" + branch + "\"}");

    assertThat(done.get("state").asString()).isEqualTo("discarded");
    assertThat(done.get("endedAt").isNull()).isFalse();
    assertThat(worktree).doesNotExist();
    assertThat(TestRepos.GIT.run(repo, "show-ref", "--verify", "--quiet", "refs/heads/" + branch).ok()).isFalse();
    assertThat(TestRepos.GIT.run(repo, "worktree", "list").out()).doesNotContain(worktree.toString());
    assertThat(runDir(id)).doesNotExist();
    assertThat(scratch).doesNotExist();
    assertThat(initialize(url, token)).isEqualTo(401);
    assertThat(TestRepos.head(repo)).isEqualTo(r.get("baseSha").asString());
    // The conversation stays; nothing more happens to the run.
    assertThat(items(id, "user")).hasSize(1);
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/messages",
        "{\"text\":\"say hi\",\"resumeIfNeeded\":true}");
    api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/resume", null);
    api.expect(409, HttpMethod.GET, "/api/development/runs/" + id + "/diff", null);
    api.expect(409, HttpMethod.GET, "/api/development/runs/" + id + "/diff/file?path=gone.txt", null);
    api.expect(409, HttpMethod.GET, "/api/development/runs/" + id + "/handoff/plan", null);
    api.expect(409, HttpMethod.POST, discard, "{\"confirm\":\"" + branch + "\"}");
    api.expect(404, HttpMethod.GET, "/internal/development-runs/" + id + "/worktree", null);
    api.expect(404, HttpMethod.GET, "/api/development/runs/" + id + "/document?path=README.md", null);
  }

  @Test
  void theDesktopAppGetsTheWorktreesRealFolderAndNothingThroughALink() throws Exception {
    JsonNode r = start("say hi", "edit", "").get("run");
    String id = r.get("id").asString();
    Path worktree = Path.of(r.get("worktree").asString());
    awaitRun(id, RunsApiIT::idle, "the turn to end");
    String route = "/internal/development-runs/" + id + "/worktree";
    assertThat(api.ok(route).get("path").asString()).isEqualTo(worktree.toRealPath().toString());

    Files.writeString(worktree.resolve(".gitignore"), "/ai/\n");
    Path notes = Files.createDirectory(worktree.resolve("ai"));
    Files.writeString(notes.resolve("gr4-plan.md"), "# Work plan\n" + LEAKED);
    String document = "/api/development/runs/" + id + "/document?path=ai%2Fgr4-plan.md";
    assertThat(api.sendUnsigned(HttpMethod.GET, document, null).status()).isEqualTo(401);
    assertThat(api.ok(document).get("text").asString()).isEqualTo("# Work plan\n‹masked›");
    Files.write(notes.resolve("shot.png"), PNG);
    Files.writeString(notes.resolve("fake.jpg"), "text, despite the name");
    String image = "/api/development/runs/" + id + "/image?path=ai%2Fshot.png";
    assertThat(api.sendUnsigned(HttpMethod.GET, image, null).status()).isEqualTo(401);
    TestHttp client = new TestHttp(api.port(), TestGateway.launchSecret());
    var picture = HTTP.send(client.request(image).header(LaunchSecret.HEADER, client.sign("GET", image)).GET().build(),
        HttpResponse.BodyHandlers.ofByteArray());
    assertThat(picture.statusCode()).isEqualTo(200);
    assertThat(picture.headers().firstValue("Content-Type")).contains("image/png");
    assertThat(picture.headers().firstValue("X-Content-Type-Options")).contains("nosniff");
    assertThat(picture.headers().firstValue("Cache-Control").orElseThrow()).contains("no-store");
    assertThat(picture.body()).isEqualTo(PNG);
    api.expect(422, HttpMethod.GET, image.replace("shot.png", "fake.jpg"), null);
    api.expect(422, HttpMethod.GET, image.replace("shot.png", "gr4-plan.md"), null);
    api.expect(404, HttpMethod.GET, image.replace("shot.png", "missing.png"), null);
    api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/stop", null);

    // .worktrees became a link to a folder elsewhere, as a branch that tracks one would make it.
    Path folder = repo.resolve(".worktrees");
    Path moved = Files.move(folder, base.resolve("worktrees-elsewhere"));
    Files.createSymbolicLink(folder, moved);
    try {
      assertThat(api.expect(409, HttpMethod.GET, route, null).get("detail").asString())
          .contains("no longer a folder in");
      api.expect(409, HttpMethod.GET, document, null);
      api.expect(409, HttpMethod.GET, image, null);
      api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/messages",
          "{\"text\":\"say hi\",\"resumeIfNeeded\":true}");
      assertThat(run(id).get("state").asString()).isEqualTo("stopped");
    } finally {
      Files.delete(folder);
      Files.move(moved, folder);
    }
    assertThat(api.ok(route).get("path").asString()).isEqualTo(worktree.toString());
  }

  // ── Review and hand-off ─────────────────────────────────────────────────────────────────────────────────────

  @Test
  void publicationActionsSendTheReviewedDestinationToTheAgentInTheSameConversation() throws Exception {
    String initial = "write review.txt reviewed\n" + REPORT + "\nexit-after-reply";
    JsonNode run = start(initial, "edit", "").get("run");
    String id = run.get("id").asString();
    String route = "/api/development/runs/" + id;
    String publish = route + "/agent-publication";
    Path tree = Path.of(run.get("worktree").asString());
    String target = "release/next";
    String localRef = "refs/heads/" + target;
    try {
      awaitRun(id, r -> "ready".equals(r.path("state").asString()), "the reviewable conversation to close");
      String baseSha = TestRepos.head(tree);
      String localTip = TestRepos.git(repo, "commit-tree", "HEAD^{tree}", "-p", baseSha, "-m", "Local target");
      TestRepos.git(repo, "branch", target, localTip);
      JsonNode plan = plan(id);
      JsonNode repository = plan.at("/repositories/0");
      String repoId = repository.get("id").asString();
      assertThat(repository.get("localTargetBranches").get(target).asString()).isEqualTo(localTip);
      assertThat(repository.get("localTargetBranchOrder").valueStream().map(JsonNode::asString))
          .containsSubsequence("main", target);
      assertThat(repository.path("localMergeChanged").asBoolean()).isTrue();
      assertThat(repository.path("targetBranches")).isEmpty();
      assertThat(plan.path("localMergeProblems")).isEmpty();
      assertThat(plan.path("problems").toString()).contains("no remote named origin");
      var choice = JSON.createObjectNode().put("branch", target).put("sha", localTip);
      // GateRook makes local merges itself (see aMergeIntoALocalBranch…); it checks the same confirmation.
      String merge = route + "/merge";
      var mergeRequest = JSON.createObjectNode().put("headSha", plan.get("localMergeHeadSha").asString())
          .put("treeSha", plan.get("treeSha").asString());
      mergeRequest.putObject("targets").set(repoId, choice);
      assertThat(api.sendUnsigned(HttpMethod.POST, merge, mergeRequest).status()).isEqualTo(401);
      api.expect(409, HttpMethod.POST, merge, mergeRequest.deepCopy().put("headSha", plan.path("headSha").asString()));
      choice.put("branch", "missing-target");
      api.expect(409, HttpMethod.POST, merge, mergeRequest);
      choice.put("branch", target);
      TestRepos.git(repo, "update-ref", localRef, baseSha, localTip);
      api.expect(409, HttpMethod.POST, merge, mergeRequest);
      TestRepos.git(repo, "update-ref", localRef, localTip, baseSha);
      Path late = Files.writeString(tree.resolve("late.txt"), "New since review");
      api.expect(409, HttpMethod.POST, merge, mergeRequest);
      Files.delete(late);
      var request = JSON.createObjectNode().put("action", "pr").put("agentGeneration", run.get("agentGeneration").asLong())
          .put("headSha", plan.get("headSha").asString()).put("treeSha", plan.get("treeSha").asString());
      request.putObject("targets").set(repoId, choice);
      assertThat(api.sendUnsigned(HttpMethod.POST, publish, request).status()).isEqualTo(401);
      api.expect(422, HttpMethod.POST, publish, request.deepCopy().put("action", "merge"));
      api.expect(422, HttpMethod.POST, publish, request.deepCopy().put("action", "discard"));
      api.expect(409, HttpMethod.POST, publish, request.deepCopy().put("agentGeneration", 1));
      api.expect(409, HttpMethod.POST, publish, request); // No origin to open a pull request from.
      assertThat(said(id)).containsExactly(initial);
      assertThat(lines(runDir(id).resolve("launches.jsonl"))).hasSize(1);
      assertThat(TestRepos.git(repo, "rev-parse", localRef)).isEqualTo(localTip);

      Path bare = origin("https://github.com/acme/shop.git");
      TestRepos.git(repo, "push", "origin", baseSha + ":" + localRef);
      TestRepos.git(repo, "update-ref", "refs/remotes/origin/remote-only", baseSha);
      JsonNode withOrigin = plan(id);
      assertThat(withOrigin.at("/repositories/0/targetBranches").get(target).asString()).isEqualTo(baseSha);
      assertThat(withOrigin.at("/repositories/0/targetBranchOrder").valueStream().map(JsonNode::asString))
          .containsSubsequence("remote-only", target);
      assertThat(withOrigin.at("/repositories/0/localTargetBranches").get(target).asString()).isEqualTo(localTip);
      api.expect(409, HttpMethod.POST, publish, request); // The remote tip differs from the selected local tip.
      choice.put("sha", baseSha);
      request.put("headSha", withOrigin.path("headSha").asString());
      JsonNode sent = api.expect(200, HttpMethod.POST, publish, request);
      assertThat(sent.at("/run/id").asString()).isEqualTo(id);
      awaitRun(id, RunsApiIT::idle, "the agent to finish its publication turn");
      String message = said(id).getLast();
      assertThat(message).contains(target, run.get("branch").asString(), "Worktree \".\"",
          "PR base repository \"github.com/acme/shop\"", "Push URL SHA-256", baseSha);
      assertThat(message.toLowerCase(java.util.Locale.ROOT)).contains("pull request");
      assertThat(lines(runDir(id).resolve("stdin.jsonl")).stream().filter(f -> "user".equals(f.path("type").asString()))
          .map(f -> f.at("/message/content/0/text").asString())).last().asString().contains(message);
      api.expect(200, HttpMethod.PATCH, route, "{\"mode\":\"plan\"}");
      api.expect(409, HttpMethod.POST, publish, request);
      assertThat(said(id)).hasSize(2);
      api.expect(200, HttpMethod.PATCH, route, "{\"mode\":\"edit\"}");
      api.expect(200, HttpMethod.POST, route + "/messages", "{\"text\":\"hold\"}");
      awaitRun(id, r -> "working".equals(r.path("state").asString()), "the next turn to start");
      api.expect(409, HttpMethod.POST, publish, request);
      assertThat(run(id).get("queue")).isEmpty();
      var launches = lines(runDir(id).resolve("launches.jsonl"));
      assertThat(launches).hasSize(2);
      assertThat(arg(launches.getLast(), "--resume")).isEqualTo(arg(launches.getFirst(), "--session-id"));
      assertThat(run(id).get("handoff").isNull()).isTrue();
      assertThat(TestRepos.git(bare, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"))
          .isEqualTo("refs/heads/" + target + " " + baseSha);
      assertThat(TestRepos.head(tree)).isEqualTo(baseSha);
      assertThat(TestRepos.git(tree, "status", "--porcelain")).contains("?? review.txt");
    } finally {
      noOrigin();
      TestRepos.GIT.run(repo, "update-ref", "-d", localRef);
      // A refused publication can leave this finished conversation waiting for review.
      if ("ready".equals(run(id).path("state").asString())) {
        api.expect(200, HttpMethod.POST, route + "/discard", Map.of("confirm", run.get("branch").asString()));
      }
    }
  }

  @Test
  void gateRookMergesIntoABranchCheckedOutElsewhereAfterAConflictingTargetIsBroughtInAndResolved() throws Exception {
    JsonNode run = start("write review.txt reviewed\n" + REPORT, "edit", "").get("run");
    String id = run.get("id").asString();
    String route = "/api/development/runs/" + id;
    String merge = route + "/merge";
    Path tree = Path.of(run.get("worktree").asString());
    String target = "release/merge";
    Path checkout = Files.createTempDirectory(base, "target-").resolve("checkout");
    try {
      awaitRun(id, RunsApiIT::idle, "the turn to end");
      String baseSha = TestRepos.head(tree);
      // The target is checked out in another folder and added review.txt too.
      TestRepos.git(repo, "worktree", "add", "-q", "-b", target, checkout.toString(), baseSha);
      Files.writeString(checkout.resolve("review.txt"), "theirs\n");
      TestRepos.git(checkout, "add", "review.txt");
      TestRepos.git(checkout, "commit", "-qm", "Their review");
      String theirs = TestRepos.head(checkout);
      JsonNode plan = plan(id);
      String repoId = plan.at("/repositories/0/id").asString();
      assertThat(plan.at("/repositories/0/localTargetBranches").get(target).asString()).isEqualTo(theirs);
      var request = JSON.createObjectNode().put("headSha", plan.get("localMergeHeadSha").asString())
          .put("treeSha", plan.get("treeSha").asString());
      request.putObject("targets").putObject(repoId).put("branch", target).put("sha", theirs);

      // GateRook commits the task's work, but a conflicting merge leaves the target as it was.
      JsonNode refused = api.expect(200, HttpMethod.POST, merge, request);
      assertThat(refused.at("/merges/0/conflicts").valueStream().map(JsonNode::asString)).containsExactly("review.txt");
      assertThat(refused.at("/merges/0/sha").isNull()).isTrue();
      assertThat(TestRepos.git(repo, "rev-parse", "refs/heads/" + target)).isEqualTo(theirs);
      String committed = TestRepos.head(tree);
      assertThat(committed).isNotEqualTo(baseSha);
      assertThat(TestRepos.git(tree, "status", "--porcelain")).isEmpty();

      // On Hand off the work stays as it was reported: the agent brings nothing in there.
      String url = mcpUrl(id, "gaterook_tickets"), bearer = token(id, "gaterook_tickets");
      JsonNode onHandOff = ticketCall(url, bearer, "update_from_branch", Map.of("target", target));
      assertThat(onHandOff.path("isError").asBoolean()).isTrue();
      assertThat(onHandOff.at("/content/0/text").asString()).startsWith("Nothing was brought in: the work is handed "
          + "off as it was reported.");
      assertThat(TestRepos.head(tree)).isEqualTo(committed);

      // The person's message takes the run back to Implementation, where the agent brings the target in; the conflict
      // markers wait in the worktree.
      api.expect(200, HttpMethod.POST, route + "/messages", "{\"text\":\"say Bringing it in.\"}");
      awaitRun(id, r -> "implementation".equals(r.at("/pipeline/stage").asString()) && idle(r),
          "the run back on Implementation");
      JsonNode brought = ticketCall(url, bearer, "update_from_branch", Map.of("target", target))
          .path("structuredContent");
      assertThat(brought.path("conflicts").valueStream().map(JsonNode::asString)).containsExactly("review.txt");
      assertThat(brought.path("next").asString()).contains("Resolve the conflict markers");
      assertThat(Files.readString(tree.resolve("review.txt"))).contains("<<<<<<< ", "theirs",
          ">>>>>>> refs/heads/" + target);
      assertThat(ticketCall(url, bearer, "update_from_branch", Map.of("target", target)).path("isError").asBoolean())
          .as("one merge at a time").isTrue();
      JsonNode waiting = plan(id);
      assertThat(waiting.at("/repositories/0/merging").asBoolean()).isTrue();
      assertThat(waiting.path("localMergeProblems").toString()).contains("Resolve the merge conflicts", "review.txt");
      api.expect(409, HttpMethod.POST, merge, request.deepCopy().put("headSha", waiting.get("localMergeHeadSha")
          .asString()).put("treeSha", waiting.get("treeSha").asString()));
      assertThat(TestRepos.git(repo, "rev-parse", "refs/heads/" + target)).isEqualTo(theirs);

      // Cancelling returns the worktree to the task's commit.
      api.expect(200, HttpMethod.POST, route + "/bring-in/cancel", Map.of("repository", repoId));
      assertThat(Files.readString(tree.resolve("review.txt"))).doesNotContain("<<<<<<<", "theirs");
      assertThat(plan(id).at("/repositories/0/merging").asBoolean()).isFalse();
      assertThat(TestRepos.head(tree)).isEqualTo(committed);

      // The person brings it in again and resolves it; Review shows only the task's change on top of the target.
      JsonNode again = api.expect(200, HttpMethod.POST, route + "/bring-in", Map.of("repository", repoId,
          "branch", target, "sha", theirs));
      assertThat(again.path("conflicts").valueStream().map(JsonNode::asString)).containsExactly("review.txt");
      Files.writeString(tree.resolve("review.txt"), "reviewed and theirs\n");
      JsonNode resolved = plan(id);
      assertThat(resolved.path("localMergeProblems")).isEmpty();
      assertThat(resolved.get("files").valueStream().map(f -> f.get("path").asString())).containsExactly("review.txt");

      // Until the work is reported again the agent merges nothing; reported, it is on Hand off again.
      JsonNode early = ticketCall(url, bearer, "merge_branch", Map.of("target", target));
      assertThat(early.path("isError").asBoolean()).isTrue();
      assertThat(early.at("/content/0/text").asString()).startsWith("Nothing was merged: the run is on Implementation.");
      api.expect(200, HttpMethod.POST, route + "/messages", "{\"text\":" + JSON.writeValueAsString(REPORT) + "}");
      awaitRun(id, r -> "hand-off".equals(r.at("/pipeline/stage").asString()) && idle(r), "the work on Hand off");

      // The agent's merge waits for the person in Edit mode, then lands in the other folder's checkout too, and hands
      // the work off: Close counts it merged on this computer.
      CompletableFuture<JsonNode> merging = CompletableFuture.supplyAsync(() -> ticketCall(url, bearer,
          "merge_branch", Map.of("target", target)));
      JsonNode ask = awaitItem(id, "permission", i -> "waiting".equals(i.at("/payload/state").asString()));
      assertThat(ask.at("/payload/title").asString()).isEqualTo("Merge " + run.get("branch").asString() + " into "
          + target);
      api.expect(200, HttpMethod.POST, route + "/permissions/" + ask.get("itemId").asString(), "{\"optionId\":\"allow\"}");
      JsonNode done = merging.get(30, TimeUnit.SECONDS);
      assertThat(done.path("isError").asBoolean()).isFalse();
      assertThat(done.at("/structuredContent/message").asString()).startsWith("Merged ").contains("updated its checkout");
      String head = TestRepos.head(tree);
      assertThat(TestRepos.git(tree, "rev-list", "--parents", "-n", "1", "HEAD"))
          .isEqualTo(head + " " + committed + " " + theirs);
      String tip = TestRepos.git(repo, "rev-parse", "refs/heads/" + target);
      assertThat(TestRepos.git(repo, "rev-list", "--parents", "-n", "1", tip)).isEqualTo(tip + " " + theirs + " " + head);
      assertThat(Files.readString(checkout.resolve("review.txt"))).isEqualTo("reviewed and theirs\n");
      assertThat(TestRepos.git(checkout, "status", "--porcelain")).isEmpty();
      JsonNode onClose = awaitRun(id, r -> "close".equals(r.at("/pipeline/stage").asString()) && idle(r),
          "the work on Close");
      assertThat(onClose.at("/pipeline/stages").valueStream().filter(x -> "hand-off".equals(x.get("id").asString()))
          .findFirst().orElseThrow().get("summary").asString()).isEqualTo("Merged by the agent on this computer");
    } finally {
      TestRepos.GIT.run(repo, "worktree", "remove", "--force", checkout.toString());
      TestRepos.GIT.run(repo, "branch", "-D", target);
    }
  }

  @Test
  void aTaskCanChatReviewAndHandOffFromAnotherBranchOrDetachedHead() throws Exception {
    JsonNode started = start("say ready", "edit", "").get("run");
    String id = started.get("id").asString();
    String url = "/api/development/runs/" + id;
    Path tree = Path.of(started.get("worktree").asString());
    String target = started.get("branch").asString();
    awaitRun(id, RunsApiIT::idle, "the first turn to finish");
    TestRepos.git(tree, "switch", "-c", "other-checkout");
    TestRepos.commit(tree, "feature.txt", "Feature work\n", "Start another feature");
    String source = TestRepos.head(tree);
    // The follow-up reports the work, so the run waits on Hand off.
    api.expect(200, HttpMethod.POST, url + "/messages", "{\"text\":" + JSON.writeValueAsString(
        "write result.txt reviewed changes\n" + REPORT) + "}");
    awaitRun(id, RunsApiIT::idle, "the follow-up on the feature branch");
    assertThat(tree.resolve("result.txt")).hasContent("reviewed changes");
    TestRepos.git(tree, "add", "feature.txt", "result.txt");
    String index = TestRepos.git(tree, "write-tree");
    String publish = ",\"pullRequest\":false,\"worklog\":false";
    Path bare = origin("https://github.com/acme/shop.git");
    try {
      JsonNode onBranch = plan(id);
      assertThat(onBranch.get("problems")).isEmpty();
      assertThat(onBranch.get("branch").asString()).isEqualTo(target);
      String snapshot = api.ok(url + "/diff").get("treeSha").asString();
      TestRepos.git(tree, "switch", "--detach");
      assertThat(api.ok(url + "/diff/file?path=result.txt&treeSha=" + snapshot).get("diff").asString())
          .contains("+reviewed changes");
      api.expect(409, HttpMethod.POST, url + "/handoff", handOff(onBranch, "Previous review", publish));
      api.expect(200, HttpMethod.POST, url + "/stop", null);
      // A message on Hand off takes the work back to Implementation; the agent reports it again.
      api.expect(200, HttpMethod.POST, url + "/messages", "{\"text\":" + JSON.writeValueAsString(REPORT
          + "\nsay ready to publish") + ",\"resumeIfNeeded\":true}");
      awaitItem(id, "text", t -> "ready to publish".equals(t.at("/payload/text").asString()));
      awaitRun(id, RunsApiIT::idle, "the follow-up on the detached commit");
      JsonNode detached = plan(id);
      assertThat(detached.get("problems")).isEmpty();
      JsonNode result = api.expect(200, HttpMethod.POST, url + "/handoff",
          handOff(detached, "Reviewed feature changes", publish));
      String published = result.at("/handoff/commitSha").asString();
      assertThat(TestRepos.git(bare, "rev-parse", "refs/heads/" + target)).isEqualTo(published);
      assertThat(TestRepos.git(bare, "rev-parse", published + "^{tree}")).isEqualTo(index);
      assertThat(TestRepos.git(bare, "for-each-ref", "--format=%(refname)", "refs/heads")).isEqualTo("refs/heads/" + target);
      assertThat(TestRepos.head(tree)).isEqualTo(source);
      assertThat(TestRepos.git(tree, "branch", "--show-current")).isEmpty();
      assertThat(TestRepos.git(tree, "rev-parse", "refs/heads/other-checkout")).isEqualTo(source);
      assertThat(TestRepos.git(tree, "rev-parse", "refs/heads/" + target)).isEqualTo(started.get("baseSha").asString());
      assertThat(TestRepos.git(tree, "write-tree")).isEqualTo(index);
    } finally {
      noOrigin();
    }
  }

  @Test
  void multiRepositoryHandOffReviewsEveryTreeAndRetriesTheUnfinishedPushBeforeUpdatingTheIssue() throws Exception {
    Path web = TestRepos.init(userHome.resolve("code/handoff-web"));
    TestRepos.git(web, "config", "user.name", "Ada Lovelace");
    TestRepos.git(web, "config", "user.email", "ada@example.test");
    TestRepos.git(web, "config", "commit.gpgsign", "false");
    TestRepos.git(web, "config", "core.hooksPath", hooks.toString());
    String scopes = "/api/development/connections/" + connection + "/scopes";
    JsonNode original = pay(scopes);
    String keep = "{\"id\":" + original.at("/folders/0/id") + ",\"baseBranch\":\"main\"}";
    String grant = core.bean(FileGrants.class).grant(web, FileGrants.Purpose.PROJECT_FOLDER);
    JsonNode saved = api.expect(200, HttpMethod.PUT, scopes, "{\"scope\":\"PAY\",\"folders\":[" + keep
        + ",{\"folderToken\":\"" + grant + "\",\"baseBranch\":\"main\"}],\"version\":" + original.get("version") + "}");
    try {
      JsonNode run = start(REPORT + "\nsay Ready.", "edit", "").get("run");
      String id = run.get("id").asString();
      awaitRun(id, RunsApiIT::idle, "the turn to end");
      JsonNode repos = run.get("repositories");
      assertThat(repos.valueStream().map(r -> r.path("branch").asString())).containsExactly(run.path("branch").asString(),
          run.path("branch").asString());
      Path serverTree = Path.of(repos.get(0).get("worktree").asString());
      Path webTree = Path.of(repos.get(1).get("worktree").asString());
      Files.writeString(serverTree.resolve("fix.txt"), "backend fix\n");
      Files.writeString(webTree.resolve("fix.txt"), "frontend fix\n");
      Path serverOrigin = origin("https://github.com/acme/shop.git");
      Path webOrigin = Files.createTempDirectory(base, "web-origin-").resolve("web.git");
      TestRepos.git(web, "remote", "add", "origin", "https://github.com/acme/web.git");
      TestRepos.git(web, "config", "remote.origin.pushurl", "https://user:private@example.test:8443/team/web.git?key=test-secret");
      JsonNode previousDestination = plan(id);
      assertThat(previousDestination.at("/repositories/1/pushDestinations/0").asString())
          .isEqualTo("https://example.test:8443/team/web.git");
      assertThat(previousDestination.toString()).doesNotContain("private@", "test-secret");
      // The web commit is prepared but its push will fail until this bare origin exists.
      TestRepos.git(web, "config", "remote.origin.pushurl", webOrigin.toString());
      TestRepos.git(repo, "update-ref", "refs/remotes/origin/release/server", "HEAD");
      TestRepos.git(web, "update-ref", "refs/remotes/origin/release/web", "HEAD");
      JsonNode plan = plan(id);
      assertThat(plan.get("repositories")).hasSize(2);
      assertThat(plan.get("files").valueStream().map(f -> f.get("path").asString()))
          .containsExactly("1-shop/fix.txt", "2-handoff-web/fix.txt");
      // Only the push URL and origin-tracking refs changed. The local merge confirmation is still current.
      assertThat(plan.path("localMergeHeadSha").asString()).isEqualTo(previousDestination.path("localMergeHeadSha").asString());
      String agentPublication = "/api/development/runs/" + id + "/agent-publication";
      var publish = JSON.createObjectNode().put("action", "pr").put("agentGeneration", run.get("agentGeneration").asLong())
          .put("headSha", plan.get("headSha").asString()).put("treeSha", plan.get("treeSha").asString());
      var targets = publish.putObject("targets");
      targets.putObject(repos.get(0).get("id").asString()).put("branch", "release/server").put("sha", TestRepos.head(repo));
      api.expect(409, HttpMethod.POST, agentPublication, publish);
      assertThat(said(id)).hasSize(1);
      targets.putObject(repos.get(1).get("id").asString()).put("branch", "release/web").put("sha", TestRepos.head(web));
      api.expect(200, HttpMethod.POST, agentPublication, publish);
      awaitRun(id, RunsApiIT::idle, "the agent to receive both publication destinations");
      assertThat(said(id)).hasSize(2).last().asString().contains("release/server", "release/web");
      String route = "/api/development/runs/" + id + "/handoff";
      String options = ",\"comment\":\"Both fixes.\",\"moveId\":\"31\",\"worklog\":true";
      String request = handOff(plan, "PAY-311: Fix refunds", options);
      api.expect(409, HttpMethod.POST, route, handOff(previousDestination, "PAY-311: Fix refunds", options));
      Files.writeString(webTree.resolve("late.txt"), "extra\n");
      api.expect(409, HttpMethod.POST, route, request);
      String serverRef = "refs/heads/" + repos.get(0).get("branch").asString();
      assertThat(TestRepos.GIT.run(serverOrigin, "rev-parse", "--verify", serverRef).ok()).isFalse();
      Files.delete(webTree.resolve("late.txt"));
      int comments = jira.to("POST", "/rest/api/2/issue/PAY-311/comment").size();
      int transitions = jira.to("POST", "/rest/api/2/issue/PAY-311/transitions").size();
      int logs = jira.to("POST", "/rest/api/2/issue/PAY-311/worklog").size();

      api.expect(409, HttpMethod.POST, route, request);
      JsonNode partial = run(id).get("handoff");
      assertThat(partial.get("partial").asBoolean()).isTrue();
      assertThat(partial.at("/repositories/0/pushed").asBoolean()).isTrue();
      String firstCommit = TestRepos.git(serverOrigin, "rev-parse", serverRef);
      assertThat(partial.at("/repositories/0/commitSha").asString()).isEqualTo(firstCommit);
      assertThat(partial.at("/repositories/1/pushed").asBoolean()).isFalse();
      assertThat(jira.to("POST", "/rest/api/2/issue/PAY-311/comment")).hasSize(comments);
      TestRepos.git(base, "init", "-q", "--bare", webOrigin.toString());
      JsonNode retry = plan(id);
      assertThat(retry.at("/repositories/0/changed").asBoolean()).isFalse();
      assertThat(retry.at("/repositories/0/localMergeChanged").asBoolean()).isTrue();
      assertThat(retry.at("/repositories/1/changed").asBoolean()).isTrue();
      JsonNode done = api.expect(200, HttpMethod.POST, route, handOff(retry, "PAY-311: Fix refunds", options));
      assertThat(done.at("/handoff/partial").asBoolean()).isFalse();
      assertThat(TestRepos.git(serverOrigin, "rev-parse", serverRef)).isEqualTo(firstCommit);
      assertThat(TestRepos.git(webOrigin, "rev-parse", "refs/heads/" + repos.get(1).get("branch").asString()))
          .isEqualTo(partial.at("/repositories/1/commitSha").asString());
      String links = "/internal/development-runs/" + id + "/pull-request-url?folderId=";
      assertThat(api.ok(links + repos.get(1).get("id").asString()).get("url").asString())
          .isEqualTo("https://github.com/acme/web/pull/42");
      api.expect(404, HttpMethod.GET, links + "unknown", null);
      assertThat(jira.to("POST", "/rest/api/2/issue/PAY-311/comment")).hasSize(comments + 1);
      assertThat(jira.to("POST", "/rest/api/2/issue/PAY-311/comment").getLast().getBody().utf8())
          .contains("https://github.com/acme/shop/pull/42", "https://github.com/acme/web/pull/42");
      assertThat(jira.to("POST", "/rest/api/2/issue/PAY-311/transitions")).hasSize(transitions + 1);
      assertThat(jira.to("POST", "/rest/api/2/issue/PAY-311/worklog")).hasSize(logs + 1);

      // The handed-off work waits on Close: a local merge is refused there, and a message takes the work back.
      String mergeRoute = "/api/development/runs/" + id + "/merge";
      JsonNode closing = plan(id);
      assertThat(api.expect(409, HttpMethod.POST, mergeRoute, "{\"headSha\":\"" + closing.get("localMergeHeadSha")
          .asString() + "\",\"treeSha\":\"" + closing.get("treeSha").asString() + "\",\"targets\":{}}").get("title")
          .asString()).isEqualTo("Not on Hand off");
      api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages", "{\"text\":"
          + JSON.writeValueAsString(REPORT + "\nsay Both fixes are in.") + ",\"resumeIfNeeded\":true}");
      awaitRun(id, r -> "hand-off".equals(r.at("/pipeline/stage").asString()) && idle(r), "the work on Hand off again");

      // On Hand off, GateRook brings a newer web branch into the second repository, which moves only that one's base,
      // then merges both repositories into their own local branches.
      TestRepos.git(repo, "branch", "merge/both", "HEAD");
      TestRepos.git(web, "branch", "merge/both", "HEAD");
      String newer = TestRepos.git(web, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Newer web");
      TestRepos.git(web, "update-ref", "refs/heads/merge/both", newer);
      String webBase = run(id).at("/repositories/1/baseSha").asString();
      String serverBase = run(id).at("/repositories/0/baseSha").asString();
      JsonNode brought = api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/bring-in",
          Map.of("repository", repos.get(1).get("id").asString(), "branch", "merge/both", "sha", newer));
      assertThat(brought.path("conflicts")).isEmpty();
      assertThat(brought.path("sha").asString()).isEqualTo(TestRepos.head(webTree));
      assertThat(brought.at("/run/repositories/1/baseSha").asString()).isEqualTo(newer).isNotEqualTo(webBase);
      assertThat(brought.at("/run/repositories/0/baseSha").asString()).isEqualTo(serverBase);
      JsonNode last = plan(id);
      var both = JSON.createObjectNode().put("headSha", last.get("localMergeHeadSha").asString())
          .put("treeSha", last.get("treeSha").asString());
      var mains = both.putObject("targets");
      for (JsonNode project : last.path("repositories")) {
        mains.putObject(project.path("id").asString()).put("branch", "merge/both")
            .put("sha", project.at("/localTargetBranches/merge~1both").asString());
      }
      JsonNode merged = api.expect(200, HttpMethod.POST, mergeRoute, both);
      assertThat(merged.get("merges").valueStream().map(m -> m.path("conflicts").isEmpty())).containsExactly(true, true);
      assertThat(TestRepos.git(repo, "show", "merge/both:fix.txt")).isEqualTo("backend fix");
      assertThat(TestRepos.git(web, "show", "merge/both:fix.txt")).isEqualTo("frontend fix");
    } finally {
      noOrigin();
      TestRepos.GIT.run(repo, "branch", "-D", "merge/both");
      TestRepos.GIT.run(web, "branch", "-D", "merge/both");
      api.expect(200, HttpMethod.PUT, scopes, "{\"scope\":\"PAY\",\"folders\":[" + keep
          + "],\"version\":" + saved.get("version") + "}");
    }
  }

  @Test
  void aLegacyRunWithoutAFixedBaseIdentifiesEachReviewedBaseline() throws Exception {
    JsonNode run = start("write notes.txt reviewed", "edit", "").get("run");
    String id = run.get("id").asString();
    awaitRun(id, RunsApiIT::idle, "the turn to end");
    core.bean(RunRows.class).update(id, row -> row.setBaseSha(null));
    String path = "/api/development/runs/" + id + "/diff";
    String before = api.ok(path).get("treeSha").asString();
    Path worktree = Path.of(run.get("worktree").asString());
    TestRepos.git(worktree, "add", "notes.txt");
    TestRepos.git(worktree, "commit", "-qm", "Keep the same tree");
    String after = api.ok(path).get("treeSha").asString();
    assertThat(after).isNotEqualTo(before);
    assertThat(api.ok(path + "/file?path=notes.txt&treeSha=" + before).get("diff").asString()).contains("+reviewed");
    api.expect(404, HttpMethod.GET, path + "/file?path=notes.txt&treeSha=" + after, null);
    api.expect(422, HttpMethod.GET, path + "/file?path=notes.txt&treeSha=HEAD", null);
  }

  @Test
  void aHandOffCommitsWhatThePersonReviewedPushesItOpensThePullRequestAndMovesTheIssue() throws Exception {
    int comments = jira.to("POST", "/rest/api/2/issue/PAY-311/comment").size();
    int transitions = jira.to("POST", "/rest/api/2/issue/PAY-311/transitions").size();
    int worklogs = jira.to("POST", "/rest/api/2/issue/PAY-311/worklog").size();
    String account = preview().get("accountName").asString();
    JsonNode r = start("write fix.txt round half up\n" + REPORT + "\nsay Refunds now round half up.", "edit",
        ",\"endpoints\":[\"default\"]").get("run");
    String id = r.get("id").asString();
    String branch = r.get("branch").asString();
    Path worktree = Path.of(r.get("worktree").asString());
    awaitRun(id, RunsApiIT::idle, "the turn to end");
    String url = mcpUrl(id, "default");
    String token = token(id, "default");
    // A value that looks like a secret, as an agent might leave one.
    Files.writeString(worktree.resolve("config.txt"), "token=" + LEAKED + "\n");
    JsonNode initialPlan = plan(id);
    assertThat(initialPlan.get("problems").toString()).contains("no remote named origin");
    // The plan checked the same tree without caching a diff summary. Rebuild and verify a missing snapshot.
    assertThat(api.ok("/api/development/runs/" + id + "/diff/file?path=config.txt&treeSha="
        + initialPlan.get("treeSha").asString()).get("masked").asInt()).isEqualTo(1);

    Path bare = origin("https://github.com/acme/shop.git");
    TestRepos.git(repo, "update-ref", "refs/remotes/origin/master", "HEAD");
    TestRepos.git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
    TestRepos.git(repo, "config", "core.hooksPath", ".githooks");
    // The agent wrote a hook where git takes the project's hooks from, and an editor task: neither may run here.
    Path ran = base.resolve("agent-hook-ran.txt");
    Path hook = Files.createDirectories(worktree.resolve(".githooks")).resolve("pre-push");
    Files.writeString(hook, "#!/bin/sh\necho ran >> '" + ran + "'\n");
    assertThat(hook.toFile().setExecutable(true)).isTrue();
    Files.writeString(Files.createDirectories(worktree.resolve(".vscode")).resolve("tasks.json"), "{}\n");
    try {
      JsonNode diff = api.ok("/api/development/runs/" + id + "/diff");
      assertThat(diff.get("files").valueStream().map(f -> f.get("path").asString() + " " + f.get("status")
          .asString() + " " + f.get("protectedPlace").asBoolean())).containsExactlyInAnyOrder(
              "config.txt added false", "fix.txt added false", ".githooks/pre-push added true",
              ".vscode/tasks.json added true");
      assertThat(diff.get("masked").asInt()).isEqualTo(1);
      assertThat(diff.get("uncommitted").asBoolean()).isTrue();
      assertThat(diff.get("diff").asString()).contains("+round half up");
      assertThat(diff.toString()).doesNotContain(LEAKED);
      String selected = "/api/development/runs/" + id + "/diff/file?path=";
      String pin = "&treeSha=" + diff.get("treeSha").asString();
      assertThat(api.sendUnsigned(HttpMethod.GET, selected + "config.txt" + pin, null).status()).isEqualTo(401);
      JsonNode config = api.ok(selected + "config.txt" + pin);
      assertThat(config.get("masked").asInt()).isEqualTo(1);
      assertThat(config.get("diff").asString()).contains("+token=").doesNotContain(LEAKED, "round half up");
      assertThat(api.ok(selected + ".vscode/tasks.json" + pin).at("/file/protectedPlace").asBoolean()).isTrue();
      api.expect(404, HttpMethod.GET, selected + "../unlisted" + pin, null);
      assertThat(api.expect(409, HttpMethod.GET, selected + "config.txt&treeSha=" + r.get("baseSha").asString(), null)
          .path("field").asString()).isEqualTo("/treeSha");
      Files.writeString(worktree.resolve("fix.txt"), "later change\n");
      JsonNode nextReview = api.ok("/api/development/runs/" + id + "/diff");
      assertThat(api.ok(selected + "fix.txt&treeSha=" + nextReview.path("treeSha").asString()).path("diff").asString())
          .contains("+later change");
      assertThat(api.ok(selected + "fix.txt" + pin).path("diff").asString()).contains("+round half up")
          .doesNotContain("later change");
      Files.writeString(worktree.resolve("fix.txt"), "round half up");

      JsonNode plan = plan(id);
      assertThat(plan.get("problems")).isEmpty();
      assertThat(diff.get("headSha").asString()).isEqualTo(r.get("baseSha").asString());
      assertThat(plan.get("treeSha").asString()).isEqualTo(diff.get("treeSha").asString());
      assertThat(plan.get("branch").asString()).isEqualTo(branch);
      assertThat(plan.get("baseBranch").asString()).isEqualTo("main");
      assertThat(plan.get("repository").asString()).isEqualTo("github.com/acme/shop");
      assertThat(plan.get("pullRequestVia").asString()).isEqualTo("cli");
      assertThat(plan.at("/repositories/0/defaultTarget").asString()).isEqualTo("master");
      String repoId = plan.at("/repositories/0/id").asString();
      String prTarget = ",\"pullRequestTargets\":" + JSON.writeValueAsString(Map.of(repoId, "master"));
      assertThat(plan.get("commitMessage").asString()).isEqualTo("PAY-311: Refunds round the wrong way");
      assertThat(plan.get("summary").asString()).isEqualTo("Refunds now round half up.");
      // The connection's settings are the plan's defaults: comment, move to In Review, no work log.
      assertThat(plan.get("moves").valueStream().map(m -> m.get("id").asString() + " " + m.get("label").asString()
          + " " + m.get("preferred").asBoolean() + " " + (m.get("status").isNull() ? "-" : m.get("status").asString())))
          .containsExactly("leave Leave it in its current status false -", "21 Move to In Progress false In Progress",
              "31 Move to In Review true In Review");
      assertThat(plan.get("comment").asBoolean()).isTrue();
      assertThat(plan.get("worklog").asBoolean()).isFalse();
      assertThat(plan.get("pullRequestBody").asString()).isEqualTo("Refunds now round half up.");
      assertThat(transitionsSince(transitions)).as("the start moved it to In Progress")
          .containsExactly("{\"transition\":{\"id\":\"21\"}}");
      assertThat(plan.get("secrets").asInt()).isEqualTo(1);
      assertThat(plan.get("files").valueStream().filter(f -> f.get("protectedPlace").asBoolean())
          .map(f -> f.get("path").asString())).containsExactlyInAnyOrder(".githooks/pre-push", ".vscode/tasks.json");
      assertThat(plan.get("warnings").toString()).contains("1 value in the changes looks like secrets",
          "The hooks in .githooks don't run at hand-off: the agent could have changed them.",
          "These changes touch protected places: ", "check them in the diff before you hand off.");
      assertThat(plan.toString()).doesNotContain(LEAKED, JIRA_TOKEN);

      // Anything that changed since the review is refused with nothing done; the same tree again is the review.
      String handoff = "/api/development/runs/" + id + "/handoff";
      Files.writeString(worktree.resolve("late.txt"), "late\n");
      assertThat(api.expect(409, HttpMethod.POST, handoff, handOff(plan, "PAY-311: Round half up", "")).get("title")
          .asString()).isEqualTo("Changed since the review");
      Files.delete(worktree.resolve("late.txt"));
      assertThat(api.expect(422, HttpMethod.POST, handoff, handOff(plan, "PAY-311: Round half up",
          ",\"moveId\":\"99\"")).get("field").asString()).isEqualTo("/moveId");
      api.expect(422, HttpMethod.POST, handoff, handOff(plan, " ", ""));
      api.expect(422, HttpMethod.POST, handoff, handOff(plan, "PAY-311: Round half up", ",\"pullRequest\":\"yes\""));
      api.expect(422, HttpMethod.POST, handoff, handOff(plan, "PAY-311: Round half up", ",\"remote\":\"evil\""));
      api.expect(409, HttpMethod.POST, handoff, handOff(plan, "Fix", ",\"pullRequestTargets\":{\"unknown\":\"master\"}"));
      TestRepos.git(repo, "symbolic-ref", "-d", "refs/remotes/origin/HEAD");
      api.expect(409, HttpMethod.POST, handoff, handOff(plan, "Fix", prTarget));
      TestRepos.git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
      assertThat(TestRepos.GIT.run(bare, "rev-parse", "--verify", "--quiet", "refs/heads/" + branch).ok()).isFalse();
      assertThat(run(id).get("state").asString()).isEqualTo("idle");

      api.expect(422, HttpMethod.POST, handoff, handOff(plan, "PAY-311: Round half up", ",\"worklog\":\"yes\""));
      api.expect(422, HttpMethod.POST, handoff, handOff(plan, "PAY-311: Round half up", ",\"pullRequestBody\":"
          + JSON.writeValueAsString("x".repeat(65_001))));
      assertThat(jira.to("POST", "/rest/api/2/issue/PAY-311/worklog")).hasSize(worklogs);

      JsonNode done = api.expect(200, HttpMethod.POST, handoff, handOff(plan, "PAY-311: Round refunds half up\n\n"
          + "Refunds of 0.005 now round up.\nKey: " + LEAKED, ",\"comment\":\"Fixed on the branch.\",\"moveId\":"
          + "\"31\",\"worklog\":true" + prTarget));

      JsonNode h = done.get("handoff");
      String commit = h.get("commitSha").asString();
      assertThat(done.get("masked").asInt()).isEqualTo(1);
      assertThat(done.at("/run/state").asString()).isEqualTo("handed-off");
      assertThat(done.at("/run/prUrl").asString()).isEqualTo("https://github.com/acme/shop/pull/42");
      assertThat(done.at("/run/endedAt").isNull()).isFalse();
      assertThat(done.at("/run/handoff/commitSha").asString()).isEqualTo(commit);
      assertThat(h.get("branch").asString()).isEqualTo(branch);
      assertThat(h.get("via").asString()).isEqualTo("cli");
      assertThat(h.get("pullRequestUrl").asString()).isEqualTo("https://github.com/acme/shop/pull/42");
      assertThat(h.get("compareUrl").isNull()).isTrue();
      assertThat(h.get("commented").asBoolean()).isTrue();
      assertThat(h.get("moved").asString()).isEqualTo("Move to In Review");
      assertThat(h.get("loggedSeconds").asLong()).isGreaterThanOrEqualTo(60);
      assertThat(h.get("warnings")).isEmpty();
      assertThat(initialize(url, token)).as("the run's tokens end with the hand-off").isEqualTo(401);
      // The branch is on origin at the commit, made with the person's identity and message, masked.
      assertThat(TestRepos.git(bare, "rev-parse", "refs/heads/" + branch)).isEqualTo(commit);
      String made = TestRepos.GIT.run(bare, "log", "-1", "--format=%an <%ae>%n%P%n%B", commit).out();
      assertThat(made).startsWith("Ada Lovelace <ada@example.test>\n" + r.get("baseSha").asString()
          + "\nPAY-311: Round refunds half up\n\nRefunds of 0.005 now round up.\nKey: ").doesNotContain(LEAKED);
      assertThat(TestRepos.git(bare, "show", commit + ":fix.txt")).isEqualTo("round half up");
      assertThat(ran).as("the hook the agent wrote never ran").doesNotExist();
      // gh opened the pull request of the run's branch; its description came from a private file that is gone.
      assertThat(Files.readAllLines(base.resolve("bin/gh-args.txt"))).startsWith("pr", "create",
          "--repo=github.com/acme/shop", "--head=" + branch, "--base=master", "--title=PAY-311: Round refunds half up")
          .doesNotContain("--draft");
      // The description is the plan's: the agent's summary; a Jira issue has no "Fixes" line.
      assertThat(Files.readString(base.resolve("bin/gh-body.txt"))).isEqualTo("Refunds now round half up.");
      try (Stream<Path> left = Files.list(runDir(id))) {
        assertThat(left.map(p -> p.getFileName().toString())).doesNotContain("pull-request.md",
            "commit-message.txt");
      }
      // Jira: one comment that says where it came from with the summary marked unverified, the move, the work.
      List<RecordedRequest> said = jira.to("POST", "/rest/api/2/issue/PAY-311/comment");
      assertThat(said.subList(comments, said.size())).extracting(q -> JSON.readTree(q.getBody().utf8()).get("body")
          .asString()).containsExactly("From GateRook: Claude Code with the account " + account + " worked on "
              + "PAY-311 on the branch " + branch + ".\nPull request: https://github.com/acme/shop/pull/42\n\n"
              + "Claude Code's summary, unverified:\nFixed on the branch.");
      assertThat(transitionsSince(transitions)).containsExactly("{\"transition\":{\"id\":\"21\"}}",
          "{\"transition\":{\"id\":\"31\"}}");
      List<RecordedRequest> logged = jira.to("POST", "/rest/api/2/issue/PAY-311/worklog");
      assertThat(logged).hasSize(worklogs + 1);
      JsonNode work = JSON.readTree(logged.getLast().getBody().utf8());
      assertThat(work.get("timeSpentSeconds").asLong()).isEqualTo(h.get("loggedSeconds").asLong());
      assertThat(work.get("comment").asString()).isEqualTo("Claude Code's run in GateRook on the branch " + branch
          + ".");
      assertThat(api.answers()).noneMatch(a -> a.body() != null && a.body().contains(JIRA_TOKEN));

      // The desktop app opens the worktree; there is no compare page. The renderer gets neither.
      assertThat(api.ok("/internal/development-runs/" + id + "/worktree").get("path").asString())
          .isEqualTo(worktree.toString());
      api.expect(404, HttpMethod.GET, "/internal/development-runs/" + id + "/compare-url", null);
      api.expect(404, HttpMethod.GET, "/internal/development-runs/dr_000000000000/worktree", null);
      assertThat(api.sendUnsigned(HttpMethod.GET, "/internal/development-runs/" + id + "/worktree", null).status())
          .isEqualTo(401);
      // Handed off: the agent stopped; the plan now names the pull request.
      api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/messages", "{\"text\":\"say hi\"}");
      JsonNode again = plan(id);
      assertThat(again.get("pullRequestVia").asString()).isEqualTo("open");
      assertThat(again.get("pullRequestUrl").asString()).isEqualTo("https://github.com/acme/shop/pull/42");
      assertThat(again.get("uncommitted").asBoolean()).isFalse();
      assertThat(again.get("commitsAhead").asInt()).isEqualTo(1);
      assertThat(again.get("problems").toString()).contains("Nothing to hand off: the worktree has no changes since "
          + "the last hand-off.");
      api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/messages",
          "{\"text\":\"say following up\",\"resumeIfNeeded\":true}");
      awaitItem(id, "text", t -> t.at("/payload/text").asString().equals("following up"));
    } finally {
      noOrigin();
      TestRepos.git(repo, "config", "core.hooksPath", hooks.toString());
    }
  }

  @Test
  void aHandOffThatLeftThePullRequestOutLetsGateRookOpenItLater() throws Exception {
    int comments = jira.to("POST", "/rest/api/2/issue/PAY-311/comment").size();
    JsonNode r = start("write fix.txt round half up\n" + REPORT + "\nsay Refunds now round half up.", "edit", "")
        .get("run");
    String id = r.get("id").asString();
    String branch = r.get("branch").asString();
    awaitRun(id, RunsApiIT::idle, "the turn to end");
    Path bare = origin("https://github.com/acme/shop.git");
    TestRepos.git(repo, "update-ref", "refs/remotes/origin/master", "HEAD");
    TestRepos.git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
    try {
      String handoff = "/api/development/runs/" + id + "/handoff";
      JsonNode h = api.expect(200, HttpMethod.POST, handoff, handOff(plan(id), "PAY-311: Round refunds half up",
          ",\"pullRequest\":false,\"worklog\":false,\"comment\":\"Fixed on the branch.\"")).get("handoff");
      String commit = h.get("commitSha").asString();
      assertThat(h.get("pullRequestUrl").isNull()).isTrue();
      assertThat(h.get("compareUrl").isNull()).isTrue();
      assertThat(h.get("via").isNull()).isTrue();
      assertThat(h.get("commented").asBoolean()).isTrue();
      assertThat(TestRepos.git(bare, "rev-parse", "refs/heads/" + branch)).isEqualTo(commit);
      assertThat(jira.to("POST", "/rest/api/2/issue/PAY-311/comment")).hasSize(comments + 1);

      // What is left: the pull request from the pushed branch, or GateRook's merge into a local branch.
      JsonNode plan = plan(id);
      assertThat(plan.get("problems")).isEmpty();
      assertThat(plan.get("pullRequestVia").asString()).isEqualTo("cli");
      JsonNode repository = plan.at("/repositories/0");
      String repoId = repository.get("id").asString();
      assertThat(repository.get("changed").asBoolean()).isFalse();
      assertThat(repository.get("pullRequestPending").asBoolean()).isTrue();
      assertThat(repository.get("defaultTarget").asString()).isEqualTo("master");
      assertThat(repository.get("targetBranches").has("master")).isTrue();
      // A merge into a local branch would finish Hand off as well (RunStagesIT): here the pull request comes next.

      // GateRook opens the pull request; the issue was updated by the hand-off and gets nothing more.
      JsonNode opened = api.expect(200, HttpMethod.POST, handoff, handOff(plan(id), "PAY-311: Round refunds half up",
          ",\"comment\":\"Again.\",\"pullRequestTargets\":" + JSON.writeValueAsString(Map.of(repoId, "master"))));
      JsonNode o = opened.get("handoff");
      assertThat(opened.at("/run/state").asString()).isEqualTo("handed-off");
      assertThat(o.get("commitSha").asString()).isEqualTo(commit);
      assertThat(o.get("pullRequestUrl").asString()).isEqualTo("https://github.com/acme/shop/pull/42");
      assertThat(o.get("via").asString()).isEqualTo("cli");
      assertThat(o.get("commented").asBoolean()).as("the hand-off's comment").isTrue();
      assertThat(o.get("warnings")).isEmpty();
      assertThat(Files.readAllLines(base.resolve("bin/gh-args.txt"))).startsWith("pr", "create",
          "--repo=github.com/acme/shop", "--head=" + branch, "--base=master", "--title=PAY-311: Round refunds half up");
      assertThat(jira.to("POST", "/rest/api/2/issue/PAY-311/comment")).hasSize(comments + 1);
      assertThat(TestRepos.git(bare, "rev-parse", "refs/heads/" + branch)).isEqualTo(commit);
      JsonNode after = plan(id);
      assertThat(after.get("pullRequestVia").asString()).isEqualTo("open");
      assertThat(after.at("/repositories/0/pullRequestPending").asBoolean()).isFalse();
      assertThat(after.get("problems").toString()).contains("Nothing to hand off");
      api.expect(409, HttpMethod.POST, handoff, handOff(after, "PAY-311: Round refunds half up", ""));
    } finally {
      noOrigin();
    }
  }

  @Test
  void aGitHubHandOffFallsBackToTheComparePageClosesTheIssueAndEndsWithTheConnection() throws Exception {
    String gitHub = api.expect(201, HttpMethod.POST, "/api/development/connections", "{\"kind\":\"github\",\"name\":"
        + "\"work-github\",\"baseUrl\":\"" + github.address() + "\",\"fields\":{\"token\":\"" + GITHUB_TOKEN + "\"}}")
        .get("id").asString();
    github.json("GET", "/api/v3/repos/acme/shop/issues/12", 200, "{\"number\":12,\"title\":\"Refunds round the "
        + "wrong way\",\"state\":\"open\",\"body\":\"Round half up.\",\"html_url\":\"https://x.test/12\","
        + "\"repository_url\":\"" + github.address() + "/api/v3/repos/acme/shop\",\"updated_at\":"
        + "\"2026-12-02T10:00:00Z\"}");
    String host = URI.create(github.address()).getHost();
    // Without an explicit project binding, a matching origin offers only that repository's branches.
    TestRepos.git(repo, "branch", "release/remote");
    origin("https://" + host + "/acme/shop.git");
    JsonNode matched;
    try {
      var request = JSON.createObjectNode().put("connection", gitHub).put("key", "acme/shop#12")
          .put("agent", "claude-code");
      request.putObject("baseBranches").put("remote", "release/remote");
      matched = api.expect(200, HttpMethod.POST, "/api/development/runs/preview", request.toString());
      assertThat(matched.get("folderSource").asString()).isEqualTo("remote");
      assertThat(matched.path("remoteBranches")).extracting(JsonNode::asString).contains("release/remote", "main");
      assertThat(matched.get("baseBranch").asString()).isEqualTo("release/remote");
    } finally {
      noOrigin();
      TestRepos.git(repo, "branch", "-d", "release/remote");
    }
    api.expect(409, HttpMethod.POST, "/api/development/runs", "{\"previewId\":" + matched.get("previewId") + "}");
    api.expect(200, HttpMethod.PUT, "/api/development/connections/" + gitHub + "/scopes", "{\"scope\":\"acme/shop\","
        + "\"folderToken\":\"" + core.bean(FileGrants.class).grant(repo, FileGrants.Purpose.PROJECT_FOLDER)
        + "\",\"baseBranch\":\"main\"}");
    github.json("POST", "/api/v3/repos/acme/shop/pulls", 403, "{\"message\":\"Resource not accessible by "
        + "integration\"}");
    github.json("POST", "/api/v3/repos/acme/shop/issues/12/comments", 201, "{\"id\":1}");
    github.json("PATCH", "/api/v3/repos/acme/shop/issues/12", 200, "{\"number\":12,\"state\":\"closed\"}");
    // GitHub: no statuses and no work log; the pull request says it fixes the issue.
    String settings = "/api/development/connections/" + gitHub + "/settings";
    JsonNode set = api.ok(settings);
    assertThat(set.get("offers").toString()).isEqualTo("{\"statuses\":false,\"worklog\":false,\"fixes\":true}");
    assertThat(set.get("parts").valueStream().map(s -> s.get("id").asString() + "=" + s.get("on").asBoolean()))
        .containsExactly("comments=true", "labels=true", "linked=false");
    assertThat(set.get("fixes").asBoolean()).isTrue();
    assertThat(set.get("handOffStatus").isNull()).isTrue();
    assertThat(set.get("statuses")).isEmpty();
    assertThat(api.expect(422, HttpMethod.PUT, settings, "{\"startStatus\":\"In Progress\"}").get("detail")
        .asString()).isEqualTo("GitHub issues have no status to move.");
    api.expect(422, HttpMethod.PUT, settings, "{\"worklog\":true}");
    JsonNode p = api.expect(200, HttpMethod.POST, "/api/development/runs/preview", "{\"connection\":\"" + gitHub
        + "\",\"key\":\"acme/shop#12\",\"agent\":\"claude-code\"}");
    assertThat(p.get("problems")).isEmpty();
    assertThat(p.get("message").asString()).isEqualTo("You are working on GitHub issue acme/shop#12: Refunds round "
        + "the wrong way.\nRound half up.\nWork in the repository acme/shop. The hand-off branch is " + p.get("branch")
        .asString() + ". Run the tests before you finish, then summarize what you changed and why.");
    String account = p.get("accountName").asString();
    JsonNode r = api.expect(201, HttpMethod.POST, "/api/development/runs", "{\"previewId\":\""
        + p.get("previewId").asString() + "\",\"message\":" + JSON.writeValueAsString("write half.txt up\n" + REPORT
            + "\nsay Done.") + ",\"stagesOff\":[\"brief\",\"plan\",\"test-plan\",\"checks\"]}").get("run");
    String id = r.get("id").asString();
    String branch = r.get("branch").asString();
    awaitRun(id, RunsApiIT::idle, "the turn to end");

    // The project's origin is on the connection's own host.
    Path bare = origin("https://" + host + "/acme/shop.git");
    Path fails = Files.writeString(base.resolve("bin/gh-fails"), "");
    try {
      JsonNode plan = plan(id);
      assertThat(plan.get("problems")).isEmpty();
      assertThat(plan.get("repository").asString()).isEqualTo(host + "/acme/shop");
      assertThat(plan.get("pullRequestVia").asString()).isEqualTo("connection");
      assertThat(plan.get("moves").valueStream().map(m -> m.get("id").asString() + "=" + m.get("preferred")
          .asBoolean())).containsExactly("leave=true", "close=false");
      assertThat(plan.get("comment").asBoolean()).isTrue();
      assertThat(plan.get("worklog").isNull()).as("GitHub logs no work").isTrue();
      assertThat(plan.get("pullRequestBody").asString()).isEqualTo("Done.\n\nFixes #12");
      String handoff = "/api/development/runs/" + id + "/handoff";
      assertThat(api.expect(422, HttpMethod.POST, handoff, handOff(plan, "acme/shop#12: Round half up",
          ",\"worklog\":true")).get("field").asString()).isEqualTo("/worklog");
      assertThat(github.to("POST", "/api/v3/repos/acme/shop/pulls")).as("a refusal does nothing").isEmpty();

      // The person's own description, masked; the comment says where it came from.
      JsonNode done = api.expect(200, HttpMethod.POST, handoff, handOff(plan, "acme/shop#12: Round half up",
          ",\"draft\":true,\"comment\":\"Ready for review.\",\"moveId\":\"close\",\"pullRequestBody\":\"Halves "
              + "round up. Key: " + LEAKED + "\\n\\nFixes #12\",\"worklog\":false"));
      assertThat(done.get("masked").asInt()).isEqualTo(1);

      // The connection was refused, then gh: the compare page is left for the desktop app to open.
      JsonNode h = done.get("handoff");
      String compare = "https://" + host + "/acme/shop/compare/main..." + branch + "?expand=1";
      assertThat(h.get("via").asString()).isEqualTo("page");
      assertThat(h.get("compareUrl").asString()).isEqualTo(compare);
      assertThat(h.get("pullRequestUrl").isNull()).isTrue();
      assertThat(done.at("/run/prUrl").isNull()).isTrue();
      assertThat(h.get("warnings").toString()).contains("work-github could not open the pull request",
          "The GitHub CLI could not open the pull request", "gh auth login");
      JsonNode pull = JSON.readTree(github.to("POST", "/api/v3/repos/acme/shop/pulls").getFirst().getBody().utf8());
      assertThat(pull.get("title").asString()).isEqualTo("acme/shop#12: Round half up");
      assertThat(pull.get("head").asString()).isEqualTo(branch);
      assertThat(pull.get("base").asString()).isEqualTo("main");
      assertThat(pull.get("body").asString()).startsWith("Halves round up. Key: ").endsWith("\n\nFixes #12")
          .doesNotContain(LEAKED);
      assertThat(Files.readString(base.resolve("bin/gh-body.txt"))).isEqualTo(pull.get("body").asString());
      assertThat(pull.get("draft").asBoolean()).isTrue();
      assertThat(Files.readAllLines(base.resolve("bin/gh-args.txt"))).contains("--repo=" + host + "/acme/shop",
          "--draft");
      // gh works with the person's own sign-in: no tracker token reaches it.
      assertThat(Files.readString(base.resolve("bin/gh-env.txt"))).doesNotContain(GITHUB_TOKEN, JIRA_TOKEN);
      assertThat(TestRepos.git(bare, "rev-parse", "refs/heads/" + branch)).isEqualTo(h.get("commitSha").asString());
      // One comment (there is no pull request to name) and the issue closed; no work logged.
      assertThat(github.to("POST", "/api/v3/repos/acme/shop/issues/12/comments")).extracting(q -> JSON.readTree(
          q.getBody().utf8()).get("body").asString()).containsExactly("From GateRook: Claude Code with the account "
              + account + " worked on acme/shop#12 on the branch " + branch + ".\n\nClaude Code's summary, "
              + "unverified:\nReady for review.");
      assertThat(h.get("loggedSeconds").isNull()).isTrue();
      assertThat(github.to("PATCH", "/api/v3/repos/acme/shop/issues/12").getFirst().getBody().utf8())
          .contains("\"state\":\"closed\"");
      assertThat(h.get("moved").asString()).isEqualTo("Close as completed");
      assertThat(api.ok("/internal/development-runs/" + id + "/compare-url").get("url").asString())
          .isEqualTo(compare);
      assertThat(api.answers()).noneMatch(a -> a.body() != null && a.body().contains(GITHUB_TOKEN));

      // Disconnected: the run keeps its worktree and branch, and hands nothing off any more.
      api.expect(204, HttpMethod.DELETE, "/api/development/connections/" + gitHub, "{\"reason\":\"done\"}");
      JsonNode after = plan(id);
      assertThat(after.get("problems").toString()).contains("was disconnected", "push them yourself, or discard "
          + "the run");
      assertThat(after.get("moves")).isEmpty();
      assertThat(api.expect(409, HttpMethod.POST, "/api/development/runs/" + id + "/handoff", handOff(after,
          "acme/shop#12: Again", "")).get("title").asString()).isEqualTo("Hand-off unavailable");
      assertThat(api.expect(200, HttpMethod.POST, "/api/development/runs/" + id + "/discard", "{\"confirm\":\""
          + branch + "\"}").get("state").asString()).isEqualTo("discarded");
      assertThat(TestRepos.git(bare, "rev-parse", "refs/heads/" + branch)).as("what was pushed stays")
          .isEqualTo(h.get("commitSha").asString());
    } finally {
      Files.deleteIfExists(fails);
      noOrigin();
    }
  }
}
