package com.gaterook.core.development.internal.session;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.AgentSession.Prompt;
import com.gaterook.core.development.internal.session.AgentSession.SessionException;
import com.gaterook.core.development.internal.session.AgentSession.Settings;
import com.gaterook.core.development.internal.session.AgentSession.Spec;
import com.gaterook.core.development.internal.session.SessionSink.PermissionAsk;
import com.gaterook.core.development.internal.session.SessionSink.PermissionDecision;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption;
import com.gaterook.core.development.internal.session.SessionSink.Question;
import com.gaterook.core.development.internal.session.SessionSink.TurnEnd;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** Claude Code's stream-json protocol against a fake {@code claude}: launch, turns, permissions, questions, ends. */
@DisabledOnOs(OS.WINDOWS)
class ClaudeStreamSessionTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  @TempDir
  Path dir;

  private Path claude;
  private Path worktree;
  private Path runDir;
  private Path account;
  private AgentProcessLauncher launcher;
  private Sink sink;
  private AgentSession session;

  /** Records what the session reports; permissions and questions are answered by the test's functions. */
  static final class Sink implements SessionSink {

    final List<RunItem> items = new ArrayList<>();
    final List<PermissionAsk> asks = new ArrayList<>();
    final List<Question> questions = new ArrayList<>();
    final BlockingQueue<TurnEnd> turns = new LinkedBlockingQueue<>();
    final CountDownLatch steerable = new CountDownLatch(1);
    final CompletableFuture<List<Object>> exit = new CompletableFuture<>();
    /** The turns' starts and ends and the questions, in the order the run heard them. */
    final List<String> events = new ArrayList<>();
    volatile Function<PermissionAsk, PermissionDecision> permission = a -> PermissionDecision.allow("allow");
    volatile Function<Question, String> answer = q -> "Yes";
    /** Whether the run takes a turn the agent begins by itself. */
    volatile boolean takesTurns = true;
    List<WorktreeGit> git = List.of();
    int gitRequests;
    int reviewedCommands;

    @Override
    public List<WorktreeGit> worktreeGit() { return git; }

    @Override
    public PermissionDecision gitPermission(WorktreeGit invocation, PermissionAsk ask) {
      gitRequests++;
      return permission(ask);
    }

    @Override
    public PermissionDecision reviewedCommand(PermissionAsk ask) {
      reviewedCommands++;
      return permission(ask);
    }

    @Override
    public synchronized void item(RunItem item) {
      items.add(item);
    }

    @Override
    public PermissionDecision permission(PermissionAsk ask) {
      synchronized (this) {
        asks.add(ask);
      }
      return permission.apply(ask);
    }

    @Override
    public String question(Question question) {
      synchronized (this) {
        questions.add(question);
        events.add("asked " + question.text());
      }
      return answer.apply(question);
    }

    @Override
    public boolean turnStarted() {
      synchronized (this) {
        events.add("started");
      }
      return takesTurns;
    }

    @Override
    public void turnEnded(TurnEnd end) {
      synchronized (this) {
        events.add("ended " + end.stopReason());
      }
      turns.add(end);
    }

    @Override
    public synchronized void background(int tasks) {
      events.add("background " + tasks);
    }

    synchronized List<String> events() {
      return events.stream().filter(e -> !e.startsWith("background ")).toList();
    }

    /** The {@link #events()} with how many tasks Claude ran in the background, each time that changed. */
    synchronized List<String> timeline() {
      return List.copyOf(events);
    }

    @Override
    public void steerable() {
      steerable.countDown();
    }

    @Override
    public void exited(Integer exitCode, List<String> lastLines) {
      List<Object> e = new ArrayList<>();
      e.add(exitCode);
      e.add(lastLines);
      exit.complete(e);
    }

    TurnEnd turn() throws InterruptedException {
      TurnEnd end = turns.poll(30, TimeUnit.SECONDS);
      assertThat(end).as("the turn ended").isNotNull();
      return end;
    }

    synchronized List<RunItem> items() {
      return List.copyOf(items);
    }

    /** The whole text of each answer item, in order of first appearance. */
    synchronized Map<String, String> texts() {
      Map<String, String> texts = new java.util.LinkedHashMap<>();
      for (RunItem i : items) {
        if (i instanceof RunItem.AgentText t) {
          texts.merge(t.itemId(), t.delta(), String::concat);
        }
      }
      return texts;
    }
  }

  @BeforeEach
  void setUp() throws Exception {
    claude = FakeClaude.install(dir.resolve("bin"));
    worktree = Files.createDirectories(dir.resolve("project/.worktrees/pay-311")).toRealPath();
    runDir = Files.createDirectories(dir.resolve("home/agents/runs/dr_1"));
    account = Files.createDirectories(dir.resolve("home/agents/claude-code/work"));
    launcher = new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/processes.json")), System::getenv,
        program -> "/usr/bin:/bin", Duration.ofMillis(500));
    sink = new Sink();
  }

  @AfterEach
  void tearDown() {
    if (session != null) {
      session.close();
    }
  }

  private Spec spec(Mode mode, String model, String resumeId) {
    return spec(mode, model, resumeId, AgentCatalog.launch(AgentCatalog.find("claude-code").orElseThrow(), claude,
        account, Map.of()).env());
  }

  /** A run of Claude Code started with {@code env}: a run's own is the agent's variables and the account's folder. */
  private Spec spec(Mode mode, String model, String resumeId, Map<String, String> env) {
    return new Spec("dr_1", AgentCatalog.find("claude-code").orElseThrow(), claude, worktree, runDir, env,
        new Settings(mode, model, null), List.of(), List.of(), resumeId);
  }

  private AgentSession open(Mode mode) throws Exception {
    session = new ClaudeStreamSession.Factory(launcher, true).create(spec(mode, null, null), sink);
    session.open();
    return session;
  }

  private List<JsonNode> lines(String file) throws Exception {
    Path p = runDir.resolve(file);
    if (!Files.exists(p)) {
      return List.of();
    }
    List<JsonNode> out = new ArrayList<>();
    for (String l : Files.readAllLines(p)) {
      out.add(JSON.readTree(l));
    }
    return out;
  }

  private static List<String> strings(JsonNode array) {
    List<String> out = new ArrayList<>();
    array.forEach(a -> out.add(a.asString()));
    return out;
  }

  private static List<String> argv(JsonNode launch) {
    List<String> argv = new ArrayList<>();
    launch.get("argv").forEach(a -> argv.add(a.asString()));
    return argv;
  }

  @Test
  void aSharedWorkspaceGuardsGitAndAgentSettingsOfEveryRepositoryAndWritesInTheScratchpad() throws Exception {
    Spec base = spec(Mode.EDIT, null, null);
    Path one = Files.createDirectory(worktree.resolve("1-api"));
    Path two = Files.createDirectory(worktree.resolve("2-web"));
    Path scratch = worktree.getParent().resolve("scratch");
    Spec shared = new Spec(base.runId(), base.agent(), base.program(), worktree, runDir, base.accountEnv(),
        base.settings(), List.of(), List.of(), null, List.of(one, two), scratch);
    session = new ClaudeStreamSession.Factory(launcher, true).create(shared, sink);
    session.open();

    assertThat(lines("launches.jsonl").getFirst().get("gitCeiling").asString())
        .isEqualTo(worktree.getParent().toString());
    JsonNode settings = ClaudeLaunch.settings(shared, true);
    for (Path repository : List.of(one, two)) {
      assertThat(settings.at("/sandbox/filesystem/denyWrite")).extracting(JsonNode::asString)
          .contains(repository.resolve(".git").toString(), repository.resolve(".claude").toString());
      assertThat(settings.at("/permissions/ask")).extracting(JsonNode::asString)
          .contains("Edit(" + ClaudeLaunch.rulePath(repository) + "/.git)");
    }
    assertThat(settings.at("/sandbox/filesystem/allowWrite")).extracting(JsonNode::asString)
        .containsExactly(scratch.toString());
    assertThat(ClaudeLaunch.settings(base, true).at("/sandbox/filesystem/allowWrite").isMissingNode()).isTrue();
  }

  @Test
  void gitExclusionsAreLiteralForegroundRequestsForTheRecordedWorktree() throws Exception {
    Path tree = worktree.resolve("API project");
    sink.git = WorktreeGit.commands(tree, List.of("develop", "-", "ignored*"));
    open(Mode.EDIT);
    String update = "git -C '" + tree + "' merge --ff-only refs/heads/develop";
    JsonNode settings = JSON.readTree(Files.readString(runDir.resolve("settings.json")));
    assertThat(strings(settings.at("/sandbox/excludedCommands"))).contains(update, "git -C '" + tree + "' symbolic-ref refs/worktree/gaterook-base refs/heads/develop")
        .noneMatch(rule -> rule.contains("*") || rule.contains("ignored") || rule.contains(" push "));
    assertThat(strings(settings.at("/permissions/ask"))).contains("Bash(" + update + ")");
    assertThat(settings.at("/sandbox/allowUnsandboxedCommands").asBoolean()).isFalse();
    session.prompt(new Prompt("bash " + update + "\nbash " + update + " && git status", List.of()));
    sink.turn();
    assertThat(sink.gitRequests).isEqualTo(1);
    assertThat(sink.asks).singleElement().satisfies(ask -> {
      assertThat(ask.command()).isEqualTo(update);
      assertThat(ask.paths()).containsExactly(tree.toString());
    });
    assertThat(lines("stdin.jsonl").stream().filter(i -> i.at("/response/response/behavior").asString("").equals("deny"))
        .map(i -> i.at("/response/response/message").asString())).contains("Run each Git command on its own.");
  }

  @Test
  void onlyTheHostReviewedBranchTurnGetsManualCommandDecisions() throws Exception {
    open(Mode.EDIT);
    session.configure(new Settings(Mode.EDIT, null, "medium", true, true));
    session.prompt(new Prompt("say published", List.of(), "user-1", true));
    sink.turn();
    assertThat(Files.readString(runDir.resolve("settings.json")))
        .contains("\"enabled\":false", "\"ultracode\":true", "\"fastMode\":true");
    session.prompt(new Prompt("bash git status", List.of(), "user-2", true));
    sink.turn();
    assertThat(sink.reviewedCommands).isEqualTo(1);
    session.prompt(new Prompt("say reviewedBranchAction", List.of()));
    sink.turn();
    assertThat(Files.readString(runDir.resolve("settings.json")))
        .contains("\"enabled\":true", "\"ultracode\":true", "\"fastMode\":true");
    assertThat(lines("launches.jsonl").stream().map(ClaudeStreamSessionTest::argv)
        .map(args -> args.get(args.indexOf("--permission-mode") + 1))).containsExactly("acceptEdits", "manual", "acceptEdits");
  }

  /**
   * The commands of the merge steps every task's instructions give (FirstMessage.MERGE_STEPS) are never taken for a Git
   * command registered for the task worktree, nor refused as one chained to another. In a merge the person asks for in
   * a message, each is decided as any command; in a merge chosen in Review, by GateRook's check of the reviewed action.
   */
  @Test
  void theMergeStepsCommandsAreDecidedOneByOneAsAMessageAndAReviewedMergeTakeThem() throws Exception {
    Path tree = worktree.resolve("shop");
    sink.git = WorktreeGit.commands(tree, List.of("develop"));
    open(Mode.EDIT);
    String folder = worktree.getParent().resolve("scratch/merge").toString();
    List<String> steps = List.of(
        "git -C " + tree + " for-each-ref --format='%(worktreepath)' refs/heads/develop",
        "git -C " + tree + " worktree add --detach " + folder + " refs/heads/develop",
        "git -C " + folder + " merge --no-ff refs/heads/pay-311 -m \"Merge branch 'pay-311' into develop (PAY-311)\"",
        "git -C " + folder + " commit -m \"Merge branch 'pay-311' into develop (PAY-311)\" -m \"Conflicts resolved in: "
            + "app.js\"",
        "git -C " + folder + " checkout --detach refs/heads/develop",
        "git -C /repos/shop merge --ff-only 0123456789abcdef0123456789abcdef01234567",
        "git -C " + tree + " worktree remove --force " + folder);
    String script = String.join("\n", steps.stream().map(step -> "bash " + step).toList());

    session.prompt(new Prompt(script, List.of(), "message"));
    sink.turn();
    assertThat(sink.asks).extracting(PermissionAsk::command).containsExactlyElementsOf(steps);
    assertThat(sink.gitRequests).isZero();
    assertThat(sink.reviewedCommands).isZero();

    session.prompt(new Prompt(script, List.of(), "merge", true));
    sink.turn();
    assertThat(sink.reviewedCommands).isEqualTo(steps.size());
    assertThat(sink.gitRequests).isZero();
    assertThat(lines("stdin.jsonl").stream().map(i -> i.at("/response/response/behavior").asString("")))
        .doesNotContain("deny");
  }

  @Test
  void eachModeLaunchesWithItsOwnPermissionModeSandboxAndPrivateFiles() throws Exception {
    Spec base = spec(Mode.EDIT, "haiku", null);
    String wt = worktree.toString();
    String runs = runDir.getParent().toString();
    String off = "{\"enabled\":false,\"autoAllowBashIfSandboxed\":false}";
    record Expect(Mode mode, String flag, String sandbox, boolean dangerous) {}
    for (Expect e : List.of(
        new Expect(Mode.ASK, "manual", off, false),
        new Expect(Mode.EDIT, "acceptEdits", null, false),
        new Expect(Mode.BYPASS, "bypassPermissions", null, true))) {
      Spec s = new Spec(base.runId(), base.agent(), base.program(), base.worktree(), base.runDir(),
          base.accountEnv(), new Settings(e.mode(), "haiku", "high"), List.of(new AgentSession.Endpoint("payments",
              "http://127.0.0.1:9/mcp/payments", "gwt_example"), AgentSession.Endpoint.tickets(
                  "http://127.0.0.1:9/mcp/run/tickets", "test-ticket-token")), List.of(), null);
      List<String> args = ClaudeLaunch.prepare(s, "11111111-2222-4333-8444-555555555555", true);

      assertThat(args).containsSubsequence("-p", "--output-format", "stream-json", "--input-format", "stream-json");
      assertThat(args).containsSubsequence("--permission-prompts", "host", "--permission-prompt-tool", "stdio");
      assertThat(args).containsSubsequence("--settings", runDir.resolve("settings.json").toString());
      assertThat(args).containsSubsequence("--mcp-config", runDir.resolve("mcp.json").toString(),
          "--strict-mcp-config");
      assertThat(args).containsSubsequence("--permission-mode", e.flag());
      assertThat(args).contains("--setting-sources=user,project,local");
      assertThat(args).containsSubsequence("--model", "haiku").containsSubsequence("--effort", "high")
          .containsSubsequence("--session-id", "11111111-2222-4333-8444-555555555555");
      assertThat(args.contains("--allow-dangerously-skip-permissions")).isEqualTo(e.dangerous());
      assertThat(args).doesNotContain("--add-dir", "--dangerously-skip-permissions", "--resume");
      JsonNode settings = JSON.readTree(Files.readString(runDir.resolve("settings.json")));
      assertAutoCompaction(settings);
      if (e.mode() == Mode.BYPASS) {
        assertThat(settings.propertyNames()).containsExactlyInAnyOrder("autoCompactEnabled",
            "precomputeCompactionEnabled", "env");
      } else {
        List<String> ask = strings(settings.at("/permissions/ask"));
        assertThat(ask).as("the repository's allow rules can't skip GateRook")
            .startsWith("Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch");
        assertThat(ask).as("what configures git and the agents, also through acceptEdits").contains(
            "Edit(/" + wt + "/.git)", "Edit(/" + wt + "/.git/**)", "Edit(/" + wt + "/.claude/**)",
            "Edit(/" + wt + "/.mcp.json)", "Edit(/" + wt + "/.cursor/**)", "Edit(/" + wt + "/.codex/**)",
            "Edit(/" + wt + "/.gemini/**)", "Edit(/" + wt + "/.agents/**)", "Edit(/" + wt + "/.agent/**)",
            "Edit(/" + wt + "/.github/copilot/**)", "Edit(/" + wt + "/.github/hooks/**)",
            "Edit(/" + wt + "/.vscode/**)", "Edit(/" + wt + "/.idea/**)", "Edit(/" + wt + "/.windsurf/**)",
            "Edit(/" + wt + "/.zed/**)", "Edit(/" + wt + "/.devcontainer/**)", "Edit(/" + wt + "/.husky/**)",
            "Edit(/" + wt + "/.githooks/**)", "Edit(/" + wt + "/.envrc)", "Edit(/" + wt + "/.github/workflows/**)",
            "Edit(/" + wt + "/Jenkinsfile)", "Edit(/" + wt + "/.gitlab-ci.yml)")
            .hasSize(10 + 2 * AgentSession.PROTECTED.size());
        assertThat(ask.subList(10, ask.size())).as("absolute, never relative to the settings file's folder")
            .allMatch(r -> r.startsWith("Edit(//"));
        List<String> allowed = new ArrayList<>(List.of("mcp__gaterook_tickets__list_tickets",
            "mcp__gaterook_tickets__get_ticket", "mcp__gaterook_tickets__add_comment", "mcp__gaterook_tickets__list_skills",
            "mcp__gaterook_tickets__get_skill",
            "mcp__gaterook_tickets__update_plan", "mcp__gaterook_tickets__store_memory",
            "mcp__gaterook_tickets__search_memories", "mcp__gaterook_tickets__read_conversation",
            "mcp__gaterook_tickets__queue_merge", "mcp__gaterook_tickets__merge_checkpoint",
            "mcp__gaterook_tickets__wait_for_merge", "mcp__gaterook_tickets__report_merge_progress",
            "mcp__gaterook_tickets__report_merge_checks"));
        if (e.mode() == Mode.EDIT) {
          allowed.add("mcp__payments");
        }
        assertThat(strings(settings.at("/permissions/allow"))).containsExactlyInAnyOrderElementsOf(allowed);
        assertThat(strings(settings.at("/permissions/deny"))).as("no run reads another run's tokens")
            .containsExactly("Read(/" + runs + "/**)", "Edit(/" + runs + "/**)");
        JsonNode box = settings.get("sandbox");
        if (e.sandbox() != null) {
          assertThat(box.toString()).isEqualTo(e.sandbox());
        } else {
          assertThat(box.get("enabled").asBoolean()).isTrue();
          assertThat(box.get("autoAllowBashIfSandboxed").asBoolean()).isTrue();
          assertThat(box.get("allowUnsandboxedCommands").asBoolean()).isFalse();
          assertThat(strings(box.at("/filesystem/denyWrite"))).as("plain absolute paths").contains(wt + "/.git",
              wt + "/.claude", wt + "/.mcp.json", wt + "/.cursor", wt + "/.github/skills")
              .hasSize(AgentSession.PROTECTED.size());
          assertThat(strings(box.at("/filesystem/denyRead"))).containsExactly(runs);
          assertThat(box.at("/network/allowLocalBinding").asBoolean())
              .as("its commands may use local ports, as test and development servers do").isTrue();
        }
      }
      assertThat(JSON.readTree(Files.readString(runDir.resolve("mcp.json"))).at("/mcpServers/payments/headers"
          + "/Authorization").asString()).isEqualTo("Bearer gwt_example");
      for (String f : List.of("settings.json", "mcp.json")) {
        assertThat(PosixFilePermissions.toString(Files.getPosixFilePermissions(runDir.resolve(f))))
            .isEqualTo("rw-------");
      }
    }
    // Without a sandbox on this computer, Edit's commands ask like every other mode's.
    assertThat(ClaudeLaunch.settings(spec(Mode.EDIT, null, null), false).get("sandbox").toString()).isEqualTo(off);
    assertThat(ClaudeLaunch.rulePath(Path.of("C:\\Users\\dev\\shop"))).isEqualTo("//c/Users/dev/shop");
    assertThat(ClaudeLaunch.sandboxAvailable("Mac OS X", n -> java.util.Optional.empty())).isTrue();
    assertThat(ClaudeLaunch.sandboxAvailable("Linux", n -> java.util.Optional.empty())).isFalse();
    assertThat(ClaudeLaunch.sandboxAvailable("Linux", n -> java.util.Optional.of(Path.of("/usr/bin/" + n))))
        .isTrue();
    assertThat(ClaudeLaunch.sandboxAvailable("Windows 11", n -> java.util.Optional.of(Path.of("x")))).isFalse();
  }

  @Test
  void theProgramRunsInTheWorktreeWithTheAccountAndNoApiKey() throws Exception {
    open(Mode.EDIT);

    JsonNode launch = lines("launches.jsonl").getFirst();
    assertThat(launch.get("cwd").asString()).isEqualTo(worktree.toString());
    assertThat(launch.get("configDir").asString()).isEqualTo(account.toString());
    assertThat(launch.get("apiKey").asBoolean()).isFalse();
    assertThat(argv(launch)).containsSubsequence("--permission-mode", "acceptEdits");
    assertThat(lines("stdin.jsonl").getFirst().at("/request/subtype").asString()).isEqualTo("initialize");
  }

  @Test
  void attachedPicturesGoInlineAndFilesAndFoldersAreNamedInTheText() throws Exception {
    Path files = Files.createDirectories(dir.resolve("home/agents/attachments/dr_1"));
    byte[] png = {(byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10, 0, 0};
    Path picture = Files.write(files.resolve("1-screen.png"), png);
    Path log = Files.writeString(files.resolve("2-error.log"), "boom\n");
    Path big = Files.write(files.resolve("3-huge.png"), new byte[(int) ClaudeStreamSession.MAX_IMAGE + 1]);
    Path specs = Files.createDirectories(dir.resolve("specs"));
    open(Mode.ASK);

    session.prompt(new Prompt("say look", List.of(
        new AgentSession.Attachment(AgentSession.Attachment.Kind.IMAGE, picture, "screen.png", "image/png"),
        new AgentSession.Attachment(AgentSession.Attachment.Kind.FILE, log, "error.log", null),
        new AgentSession.Attachment(AgentSession.Attachment.Kind.IMAGE, big, "huge.png", "image/png"),
        new AgentSession.Attachment(AgentSession.Attachment.Kind.FOLDER, specs, "specs", null))));
    sink.turn();

    JsonNode content = lines("stdin.jsonl").stream().filter(l -> "user".equals(l.path("type").asString()))
        .findFirst().orElseThrow().at("/message/content");
    assertThat(content.get(0).get("text").asString()).startsWith("say look").contains("Attached file: " + log)
        .contains("Attached file: " + big).contains("Attached folder (read only): " + specs)
        .doesNotContain(picture.toString());
    assertThat(content).hasSize(2);
    assertThat(content.get(1).at("/source/media_type").asString()).isEqualTo("image/png");
    assertThat(java.util.Base64.getDecoder().decode(content.get(1).at("/source/data").asString())).isEqualTo(png);
    assertThat(sink.texts().values()).contains("look");
  }

  @Test
  void sendsAFollowupBetweenToolsUnlessTheModeGotNarrower() throws Exception {
    open(Mode.EDIT);
    session.prompt(new Prompt("steer-join", List.of()));
    assertThat(sink.steerable.await(10, TimeUnit.SECONDS)).isTrue();
    assertThat(session.modePending()).isFalse();
    session.configure(new Settings(Mode.ASK, null, null));
    assertThat(session.modePending()).isTrue();
    assertThat(session.steer(new Prompt("For the next mode", List.of()))).isFalse();
    session.configure(new Settings(Mode.EDIT, "opus", "high"));
    assertThat(session.modePending()).isFalse();
    // A wider mode, model and effort wait for the next turn themselves: the message joins this one.
    session.configure(new Settings(Mode.BYPASS, "opus", "high"));
    assertThat(session.modePending()).isTrue();
    assertThat(session.steer(new Prompt("Check the logs", List.of()))).isTrue();
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    assertThat(session.modePending()).isFalse();
    assertThat(sink.texts().values()).contains("Received Check the logs");
    assertThat(lines("stdin.jsonl")).filteredOn(f -> "next".equals(f.path("priority").asString("")))
        .singleElement().satisfies(f -> assertThat(f.at("/origin/kind").asString()).isEqualTo("human"));
    assertThat(lines("stdin.jsonl")).noneMatch(f -> "interrupt".equals(f.at("/request/subtype").asString("")));
  }

  @Test
  void reportsAFollowupClaudeDiscardsAfterConfirmingReceipt() throws Exception {
    open(Mode.ASK);
    session.prompt(new Prompt("steer-discard", List.of()));
    assertThat(sink.steerable.await(10, TimeUnit.SECONDS)).isTrue();
    assertThat(session.steer(new Prompt("Check the logs", List.of()))).isTrue();
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    assertThat(sink.items()).filteredOn(RunItem.Notice.class::isInstance).map(RunItem.Notice.class::cast)
        .anyMatch(notice -> notice.text().contains("discarded a follow-up message"));
  }

  @Test
  void staysWorkingWhenClaudeTakesAQueuedFollowupInItsOwnTurn() throws Exception {
    open(Mode.ASK);
    CompletableFuture<Boolean> asked = new CompletableFuture<>();
    CompletableFuture<PermissionDecision> decision = new CompletableFuture<>();
    sink.permission = ask -> { asked.complete(true); return decision.join(); };
    session.prompt(new Prompt("steer-next", List.of()));
    assertThat(sink.steerable.await(10, TimeUnit.SECONDS)).isTrue();
    assertThat(session.steer(new Prompt("Check the logs", List.of()))).isTrue();
    assertThat(asked.get(10, TimeUnit.SECONDS)).isTrue();
    assertThat(sink.turns).isEmpty();
    decision.complete(PermissionDecision.allow("allow"));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    assertThat(sink.texts().values()).contains("Received Check the logs");
  }

  @Test
  void aSubagentShowsUnderItsCallAndStopsAlone() throws Exception {
    open(Mode.ASK);
    assertThat(session.stopsSubagents()).isTrue();
    session.prompt(new Prompt("agent Find the tests\nsay done", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");

    RunItem.ToolCall agent = calls().getFirst();
    assertThat(agent.kind()).isEqualTo(RunItem.ToolKind.AGENT);
    assertThat(agent.title()).isEqualTo("Find the tests");
    assertThat(calls()).filteredOn(c -> agent.itemId().equals(c.parent())).singleElement()
        .satisfies(c -> assertThat(c.paths()).containsExactly("README.md"));
    assertThat(last(agent.itemId())).satisfies(c -> {
      assertThat(c.status()).isEqualTo(RunItem.ToolStatus.COMPLETED);
      assertThat(c.output()).isEqualTo("The answer is 42");
    });
    // The subagent's to-do list is its own, not the run's plan.
    assertThat(sink.items()).noneMatch(RunItem.Plan.class::isInstance);

    session.prompt(new Prompt("agentwait Check the API\nsay after", List.of()));
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
    String working = null;
    while (working == null && System.nanoTime() < until) {
      working = calls().stream().filter(c -> "Check the API".equals(c.title())).map(RunItem.ToolCall::itemId)
          .findFirst().orElse(null);
      Thread.sleep(20);
    }
    // Claude names its task a moment after the call: until then GateRook can't say which one to stop.
    boolean stopped = false;
    while (!stopped && System.nanoTime() < until) {
      try {
        session.stopSubagent(working::equals);
        stopped = true;
      } catch (SessionException e) {
        Thread.sleep(20);
      }
    }
    assertThat(stopped).isTrue();
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    // Its call's error result doesn't make a stopped subagent a failed one; the turn went on.
    assertThat(last(working).status()).isEqualTo(RunItem.ToolStatus.STOPPED);
    assertThat(sink.texts().values()).contains("after");
    String ended = working;
    assertThatThrownBy(() -> session.stopSubagent(ended::equals)).isInstanceOf(SessionException.class);
    assertThat(lines("stdin.jsonl")).filteredOn(l -> "stop_task".equals(l.at("/request/subtype").asString("")))
        .singleElement().satisfies(l -> assertThat(l.at("/request/task_id").asString()).startsWith("task_"));
  }

  @Test
  void aWorkflowIsOneSubagentWhoseAgentsAreItsStepsUntilItsNoticeEndsIt() throws Exception {
    open(Mode.ASK);
    session.prompt(new Prompt("workflow Review the changes", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    String workflow = calls().getFirst().itemId();
    // It works on after its call's launch answer and its turn: its notice ends it.
    eventually(() -> last(workflow).status() != RunItem.ToolStatus.PENDING);

    List<RunItem.ToolCall> own = calls().stream().filter(c -> workflow.equals(c.itemId())).toList();
    assertThat(own.getFirst().kind()).isEqualTo(RunItem.ToolKind.AGENT);
    assertThat(own).extracting(RunItem.ToolCall::kind).filteredOn(Objects::nonNull)
        .containsOnly(RunItem.ToolKind.AGENT);
    // Its title is the workflow's description, as Claude named its task.
    assertThat(own).extracting(RunItem.ToolCall::title).filteredOn(Objects::nonNull).last()
        .isEqualTo("Review the changes");
    assertThat(own).extracting(RunItem.ToolCall::status).filteredOn(Objects::nonNull)
        .containsExactly(RunItem.ToolStatus.PENDING, RunItem.ToolStatus.COMPLETED);
    assertThat(last(workflow).output()).isEqualTo("Found 2 issues");
    assertThat(sink.items()).noneMatch(i -> i.toString().contains("Workflow launched"));

    // Its agents are subagents under it, each written once for each change of theirs.
    Map<String, List<RunItem.ToolCall>> agents = calls().stream().filter(c -> workflow.equals(c.parent()))
        .collect(Collectors.groupingBy(RunItem.ToolCall::itemId, LinkedHashMap::new, Collectors.toList()));
    assertThat(agents.values()).extracting(l -> l.getFirst().title())
        .containsExactly("Review: API logic", "Review: UI rules", "Copy");
    assertThat(agents.values()).allSatisfy(l -> assertThat(l.getFirst().kind()).isEqualTo(RunItem.ToolKind.AGENT));
    assertThat(agents.values()).extracting(l -> l.stream().map(RunItem.ToolCall::status).toList()).containsExactly(
        List.of(RunItem.ToolStatus.IN_PROGRESS, RunItem.ToolStatus.COMPLETED),
        List.of(RunItem.ToolStatus.COMPLETED),
        List.of(RunItem.ToolStatus.PENDING, RunItem.ToolStatus.COMPLETED));
    assertThat(agents.values()).extracting(l -> l.getLast().output())
        .containsExactly("Two findings", "No findings", "Copy reads well");
    assertThat(agents.keySet()).doesNotContain(workflow);
  }

  @Test
  void aWorkflowStopsAsAWholeAndItsUnfinishedAgentsStopWithIt() throws Exception {
    open(Mode.ASK);
    session.prompt(new Prompt("workflowwait Check the API", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    String workflow = calls().getFirst().itemId();
    eventually(() -> calls().stream().filter(c -> workflow.equals(c.parent())).map(RunItem.ToolCall::itemId)
        .distinct().count() == 3);
    String apiLogic = calls().stream().filter(c -> workflow.equals(c.parent()) && "Review: API logic".equals(c.title()))
        .findFirst().orElseThrow().itemId();
    // Claude stops a workflow only as a whole: one of its agents is no task of its own.
    assertThatThrownBy(() -> session.stopSubagent(apiLogic::equals)).isInstanceOf(SessionException.class);

    session.stopSubagent(workflow::equals);
    eventually(() -> last(workflow).status() == RunItem.ToolStatus.STOPPED);
    assertThat(lines("stdin.jsonl")).filteredOn(l -> "stop_task".equals(l.at("/request/subtype").asString("")))
        .singleElement().satisfies(l -> assertThat(l.at("/request/task_id").asString()).startsWith("task_"));
    // The agents that hadn't finished stop with it; a finished one keeps its answer.
    Map<String, RunItem.ToolCall> agents = calls().stream().filter(c -> workflow.equals(c.parent()))
        .collect(Collectors.toMap(RunItem.ToolCall::itemId, c -> c, (a, b) -> b, LinkedHashMap::new));
    assertThat(agents.values()).extracting(RunItem.ToolCall::status).containsExactly(RunItem.ToolStatus.STOPPED,
        RunItem.ToolStatus.COMPLETED, RunItem.ToolStatus.STOPPED);
    assertThat(last(agents.keySet().stream().toList().get(1)).output()).isEqualTo("No findings");
    assertThatThrownBy(() -> session.stopSubagent(workflow::equals)).isInstanceOf(SessionException.class);
  }

  @Test
  void aSubagentMovedToTheBackgroundWorksOnAfterItsCallAnswers() throws Exception {
    open(Mode.ASK);
    session.prompt(new Prompt("agentmoved Find the TODOs", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    String agent = calls().getFirst().itemId();
    eventually(() -> "Found it".equals(last(agent).output()));

    // Its call's answer that it went to the background doesn't end it: its notice does.
    assertThat(calls()).filteredOn(c -> agent.equals(c.itemId())).extracting(RunItem.ToolCall::status)
        .filteredOn(Objects::nonNull).containsExactly(RunItem.ToolStatus.PENDING, RunItem.ToolStatus.COMPLETED);
    assertThat(sink.items()).noneMatch(i -> i.toString().contains("Async agent launched"));
    // What it did after its call answered shows under it too.
    assertThat(calls()).filteredOn(c -> agent.equals(c.parent())).extracting(RunItem.ToolCall::title)
        .contains("Read README.md", "Search for TODO");
  }

  @Test
  void aWorkflowThatFailsToLaunchEndsAndOnlyCallsOfTheConversationBecomeWorkflows() {
    ClaudeFrames frames = new ClaudeFrames(sink, JSON, List.of());
    frames.frame(JSON.readTree("""
        {"type":"assistant","parent_tool_use_id":null,"message":{"id":"msg_1","content":[
          {"type":"tool_use","id":"toolu_w1","name":"Workflow","input":{"script":"export const meta = {"}}]}}
        """));
    frames.frame(JSON.readTree("""
        {"type":"user","parent_tool_use_id":null,"message":{"role":"user","content":[{"type":"tool_result",
          "tool_use_id":"toolu_w1","is_error":true,
          "content":"Workflow script has a syntax error and was not launched: Unexpected end of input"}]},
         "tool_use_result":{"status":"async_launched","taskId":"w1","taskType":"local_workflow",
          "error":"Unexpected end of input"}}
        """));
    // A task and progress for a call the conversation never made add nothing.
    frames.frame(JSON.readTree("""
        {"type":"system","subtype":"task_started","task_id":"w2","tool_use_id":"toolu_other",
         "task_type":"local_workflow","description":"Elsewhere"}
        """));
    frames.frame(JSON.readTree("""
        {"type":"system","subtype":"task_progress","task_id":"w2","tool_use_id":"toolu_other","workflow_progress":[
          {"type":"workflow_agent","index":0,"label":"Ghost","state":"progress"}]}
        """));

    assertThat(calls()).filteredOn(c -> "toolu_w1".equals(c.itemId())).first()
        .satisfies(c -> assertThat(c.kind()).isEqualTo(RunItem.ToolKind.AGENT));
    assertThat(last("toolu_w1").status()).isEqualTo(RunItem.ToolStatus.FAILED);
    assertThat(calls()).allSatisfy(c -> assertThat(c.itemId()).isEqualTo("toolu_w1"));
    assertThat(frames.task("toolu_other"::equals)).isNull();
  }

  @Test
  void onlyASubagentLaunchedInTheBackgroundHereWorksOnAfterItsCallAnswers() {
    ClaudeFrames frames = new ClaudeFrames(sink, JSON, List.of());
    // A subagent launched in the background: its structured result alone says so, and its notice ends it.
    call(frames, "toolu_a1", "Agent", "{\"description\":\"Read the docs\"}");
    answer(frames, "toolu_a1", "Async agent launched successfully.",
        "{\"isAsync\":true,\"status\":\"async_launched\",\"agentId\":\"a1\"}");
    // A cloud agent's notice may never come here: its launch answer ends its call, as before.
    call(frames, "toolu_c1", "Agent", "{\"description\":\"Work in the cloud\"}");
    answer(frames, "toolu_c1", "Cloud agent launched.", "{\"status\":\"remote_launched\",\"taskId\":\"r1\"}");
    // Another tool's structured result may say anything, and a command moved to the background ends as before.
    call(frames, "toolu_m1", "mcp__docs__search", "{\"query\":\"retry\"}");
    answer(frames, "toolu_m1", "found", "{\"status\":\"async_launched\"}");
    call(frames, "toolu_b1", "Bash", "{\"command\":\"npm test\"}");
    frames.frame(JSON.readTree("""
        {"type":"system","subtype":"task_started","task_id":"b1","tool_use_id":"toolu_b1","task_type":"local_bash",
         "is_backgrounded":false}
        """));
    frames.frame(JSON.readTree("""
        {"type":"system","subtype":"task_updated","task_id":"b1","patch":{"is_backgrounded":true}}
        """));
    answer(frames, "toolu_b1", "Command was moved to the background.", null);
    frames.frame(JSON.readTree("""
        {"type":"system","subtype":"task_notification","task_id":"a1","tool_use_id":"toolu_a1","status":"completed",
         "summary":"Read them"}
        """));

    assertThat(statuses("toolu_a1")).containsExactly(RunItem.ToolStatus.PENDING, RunItem.ToolStatus.COMPLETED);
    assertThat(last("toolu_a1").output()).isEqualTo("Read them");
    for (String call : List.of("toolu_c1", "toolu_m1", "toolu_b1")) {
      assertThat(statuses(call)).as(call).containsExactly(RunItem.ToolStatus.PENDING, RunItem.ToolStatus.COMPLETED);
    }
  }

  @Test
  void aWorkflowsAgentsFailRetryKeepWhatACompactListLeavesOutAndEndWithItWithinTheirBound() {
    ClaudeFrames frames = new ClaudeFrames(sink, JSON, List.of());
    call(frames, "toolu_w", "Workflow", "{\"script\":\"export const meta = { name: 'check' }\"}");
    frames.frame(JSON.readTree("""
        {"type":"system","subtype":"task_started","task_id":"w1","tool_use_id":"toolu_w","task_type":"local_workflow",
         "description":"Check the build"}
        """));
    progress(frames, """
        [{"type":"workflow_phase","index":0,"title":"Build"},
         {"type":"workflow_agent","index":0,"label":"Lint","phaseTitle":"Build","state":"error","error":"Exit code 1"},
         {"type":"workflow_agent","index":1,"label":"Tests","phaseTitle":"Build","state":"progress","startedAt":1},
         {"type":"workflow_agent","index":2,"label":"Docs","phaseTitle":"Build","state":"done","resultPreview":"Fine"},
         {"type":"workflow_agent","index":-1,"label":"Below","state":"progress"},
         {"type":"workflow_agent","index":500,"label":"Beyond","state":"progress"},
         {"type":"workflow_agent","index":"3","label":"Named","state":"progress"}]
        """);
    // A long list comes compacted, without phases and previews; the failed agent is retried.
    progress(frames, """
        [{"type":"workflow_agent","index":0,"label":"Lint","state":"start","startedAt":2,"attempt":2},
         {"type":"workflow_agent","index":1,"label":"Tests","state":"progress","startedAt":1},
         {"type":"workflow_agent","index":2,"label":"Docs","state":"done"}]
        """);
    frames.frame(JSON.readTree("""
        {"type":"system","subtype":"task_notification","task_id":"w1","tool_use_id":"toolu_w","status":"failed",
         "summary":"Tests failed","workflow_progress":[{"type":"workflow_agent","index":1,"label":"Tests",
          "phaseTitle":"Build","state":"error","error":"2 failures","endedWithRun":"failed"}]}
        """));

    Map<String, List<RunItem.ToolCall>> agents = calls().stream().filter(c -> "toolu_w".equals(c.parent()))
        .collect(Collectors.groupingBy(RunItem.ToolCall::itemId, LinkedHashMap::new, Collectors.toList()));
    assertThat(agents.keySet()).containsExactly("toolu_w:agent-0", "toolu_w:agent-1", "toolu_w:agent-2");
    assertThat(agents.values()).extracting(l -> l.stream().map(RunItem.ToolCall::title).distinct().toList())
        .containsExactly(List.of("Build: Lint"), List.of("Build: Tests"), List.of("Build: Docs"));
    assertThat(agents.values()).extracting(l -> l.stream().map(RunItem.ToolCall::status).toList()).containsExactly(
        List.of(RunItem.ToolStatus.FAILED, RunItem.ToolStatus.IN_PROGRESS, RunItem.ToolStatus.STOPPED),
        List.of(RunItem.ToolStatus.IN_PROGRESS, RunItem.ToolStatus.FAILED),
        List.of(RunItem.ToolStatus.COMPLETED));
    // A retried agent has no answer until it gives one; a compacted one keeps its own.
    assertThat(agents.get("toolu_w:agent-0")).extracting(RunItem.ToolCall::output)
        .containsExactly("Exit code 1", "", "");
    assertThat(agents.get("toolu_w:agent-1").getLast().output()).isEqualTo("2 failures");
    assertThat(agents.get("toolu_w:agent-2").getLast().output()).isEqualTo("Fine");
    assertThat(statuses("toolu_w")).containsExactly(RunItem.ToolStatus.PENDING, RunItem.ToolStatus.FAILED);
    assertThat(last("toolu_w").output()).isEqualTo("Tests failed");
    assertThat(calls()).filteredOn(c -> "toolu_w".equals(c.itemId())).extracting(RunItem.ToolCall::title)
        .filteredOn(Objects::nonNull).last().isEqualTo("Check the build");
    assertThat(frames.task("toolu_w"::equals)).isNull();
  }

  /** The main conversation calls a tool, its whole input given as JSON. */
  private static void call(ClaudeFrames frames, String id, String name, String input) {
    frames.frame(JSON.readTree("""
        {"type":"assistant","parent_tool_use_id":null,"message":{"id":"msg_%s","content":[
          {"type":"tool_use","id":"%s","name":"%s","input":%s}]}}
        """.formatted(id, id, name, input)));
  }

  /** A tool's result, with the structured result Claude adds beside it when {@code structured} isn't null. */
  private static void answer(ClaudeFrames frames, String id, String text, String structured) {
    frames.frame(JSON.readTree("""
        {"type":"user","parent_tool_use_id":null,"message":{"role":"user","content":[
          {"type":"tool_result","tool_use_id":"%s","content":"%s"}]}%s}
        """.formatted(id, text, structured == null ? "" : ",\"tool_use_result\":" + structured)));
  }

  /** A workflow's progress with the agents given as JSON, as Claude reports it for {@code toolu_w}. */
  private static void progress(ClaudeFrames frames, String agents) {
    frames.frame(JSON.readTree("""
        {"type":"system","subtype":"task_progress","task_id":"w1","tool_use_id":"toolu_w","workflow_progress":%s}
        """.formatted(agents)));
  }

  /** The statuses a call went through, in order. */
  private List<RunItem.ToolStatus> statuses(String itemId) {
    return calls().stream().filter(c -> itemId.equals(c.itemId())).map(RunItem.ToolCall::status)
        .filter(Objects::nonNull).toList();
  }

  /** Waits up to 10 seconds for what the session reports after a turn ended. */
  private static void eventually(java.util.function.BooleanSupplier condition) throws InterruptedException {
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
    while (!condition.getAsBoolean() && System.nanoTime() < until) {
      Thread.sleep(20);
    }
    assertThat(condition.getAsBoolean()).as("what the session reported in time").isTrue();
  }

  private List<RunItem.ToolCall> calls() {
    return sink.items().stream().filter(RunItem.ToolCall.class::isInstance).map(RunItem.ToolCall.class::cast)
        .toList();
  }

  /** The latest status of a call, with its output. */
  private RunItem.ToolCall last(String itemId) {
    return calls().stream().filter(c -> itemId.equals(c.itemId()) && c.status() != null)
        .reduce((a, b) -> b).orElseThrow();
  }

  /** Waits until the agent has said {@code text} in a message of its own. */
  private void awaitText(String text) throws InterruptedException {
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
    while (!sink.texts().containsValue(text) && System.nanoTime() < until) {
      Thread.sleep(20);
    }
    assertThat(sink.texts()).as("the agent said %s", text).containsValue(text);
  }

  /** Waits until the session has read Claude's result of a turn: its usage item. */
  private void awaitResult() throws InterruptedException {
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
    while (sink.items().stream().noneMatch(i -> i instanceof RunItem.Usage u && "usage".equals(u.itemId()))
        && System.nanoTime() < until) {
      Thread.sleep(20);
    }
    assertThat(sink.items()).as("Claude's result").anyMatch(i -> i instanceof RunItem.Usage u && "usage".equals(u.itemId()));
  }

  /** The subagent call, as its run item last said it. */
  private RunItem.ToolCall subagent() {
    return calls().stream().filter(c -> c.kind() == RunItem.ToolKind.AGENT).map(RunItem.ToolCall::itemId).findFirst()
        .map(this::last).orElseThrow();
  }

  @Test
  void aTurnStreamsTheAnswerAndEndsWithItsUsage() throws Exception {
    open(Mode.ASK);
    session.prompt(new Prompt("say Hello there\nsubagent\ntodo", List.of()));

    TurnEnd end = sink.turn();
    assertThat(end.stopReason()).isEqualTo("end_turn");
    assertThat(end.usage().inputTokens()).isEqualTo(10L);
    assertThat(end.usage().costUsd()).isEqualTo(0.0123);
    assertThat(sink.texts().values()).containsExactly("Hello there");
    assertThat(sink.items()).filteredOn(i -> i instanceof RunItem.AgentText t && t.done()).hasSize(1);
    // The subagent's text, the replayed message and the to-do tool are not the conversation's text.
    assertThat(sink.items()).noneMatch(i -> i.toString().contains("subagent text") || i.toString().contains("say "));
    assertThat(sink.items()).filteredOn(RunItem.ToolCall.class::isInstance).isEmpty();
    RunItem.Plan plan = (RunItem.Plan) sink.items().stream().filter(RunItem.Plan.class::isInstance).findFirst()
        .orElseThrow();
    assertThat(plan.steps()).extracting(RunItem.Plan.Step::text).containsExactly("Find the bug", "Fix it");
    assertThat(sink.items()).filteredOn(i -> i instanceof RunItem.Usage u && "rate-limit".equals(u.itemId()))
        .singleElement().satisfies(i -> assertThat(((RunItem.Usage) i).limit()).contains("five hour")
            .contains("42% used"));
    assertThat(session.alive()).isTrue();
  }

  @Test
  void modelCountersIncludeCacheAndKeepTheirIdentityAcrossResumeAndSparseErrors() {
    var usageSink = new FakeAgents.Sink();
    ClaudeFrames frames = new ClaudeFrames(usageSink, JSON, List.of());
    String session = "claude-session";
    JsonNode models = JSON.readTree("""
        {"session_id":"claude-session","modelUsage":{
          "sonnet":{"inputTokens":10,"outputTokens":20,"cacheReadInputTokens":60,"cacheCreationInputTokens":30,"costUSD":0.12},
          "haiku":{"inputTokens":5,"outputTokens":1,"costBasis":"unknown","costUSD":0}},
         "total_cost_usd":0.12}
        """);
    frames.opened(session, false);
    frames.meter(models, "first");
    frames.meter(JSON.readTree("""
        {"session_id":"claude-session","total_cost_usd":0.12,"usage":{"input_tokens":0,"output_tokens":0}}
        """), "error");
    frames.opened(session, true);
    frames.meter(models, "second");
    frames.meter(JSON.readTree("""
        {"session_id":"foreign-session","modelUsage":{"opus":{"inputTokens":300000}}}
        """), "foreign");
    frames.meter(JSON.readTree("""
        {"session_id":"claude-session","modelUsage":{"opus":{"inputTokens":15}}}
        """), "third");
    assertThat(usageSink.samples).isEmpty();
    assertThat(usageSink.counters).hasSize(5);
    assertThat(usageSink.counters.get(0).usage())
        .isEqualTo(new RunItem.ModelUsage("sonnet", 100L, 60L, 30L, 20L, 0.12));
    assertThat(usageSink.counters.get(1).usage().costUsd()).isNull();
    assertThat(usageSink.counters.get(2).id()).isEqualTo(usageSink.counters.get(0).id());
    assertThat(usageSink.counters.get(2).resumed()).isTrue();
    assertThat(usageSink.counters.get(4).usage().model()).isEqualTo("opus");
    assertThat(usageSink.counters.get(4).resumed()).isFalse();
    assertThat(usageSink.counters.get(1).id()).isNotEqualTo(usageSink.counters.get(0).id());
  }

  @Test
  void legacyClaudeCountsEachProgramsTotalsSeparatelyAndRejectsMalformedMeasurements() {
    var usageSink = new FakeAgents.Sink();
    var endpoint = AgentSession.Endpoint.tickets("https://example.invalid", "secret-model");
    ClaudeFrames frames = new ClaudeFrames(usageSink, JSON, List.of(endpoint));
    JsonNode legacy = JSON.readTree("""
        {"type":"system","subtype":"init","claude_code_version":"2.1.250"}
        """);
    JsonNode result = JSON.readTree("""
        {"session_id":"c1","uuid":"r1","total_cost_usd":0.03,"usage":{"input_tokens":5,"cache_read_input_tokens":6,
          "cache_creation_input_tokens":1,"output_tokens":3}}
        """);
    for (boolean resume : List.of(false, true)) {
      frames.opened("c1", resume);
      frames.frame(legacy);
      frames.meter(result.deepCopy(), "t1");
    }
    assertThat(usageSink.counters).hasSize(2);
    assertThat(usageSink.counters.get(1).id()).isNotEqualTo(usageSink.counters.get(0).id());
    assertThat(usageSink.counters.get(1).resumed()).isFalse();
    assertThat(usageSink.samples.get(0).usage()).isEqualTo(new RunItem.ModelUsage(null, 12L, 6L, 1L, 3L, null));
    assertThat(usageSink.samples.get(1).id()).isEqualTo(usageSink.samples.get(0).id());
    assertThat(SessionUsage.claudeResult(JSON.readTree("""
        {"modelUsage":{"secret-model":{"inputTokens":5},"haiku":{"inputTokens":9223372036854775807,
        "cacheReadInputTokens":1},"sonnet":{"outputTokens":-1,"inputTokens":"18","costUSD":-3}}}
        """), List.of(endpoint))).isEmpty();
  }

  @Test
  void readsContextAndPlanBeforeTheFirstReplyAndKeepsOtherWindowsOnALiveUpdate() throws Exception {
    session = new ClaudeStreamSession.Factory(launcher, true).create(spec(Mode.ASK, "meter-fixture", null), sink);
    session.open();
    FakeAgents.until("initial context and quota", () -> sink.items().contains(new RunItem.Context(123L, 200000L))
        && sink.items().stream().anyMatch(i -> i instanceof RunItem.Usage u && u.quota() != null));
    var initial = sink.items().stream().filter(RunItem.Usage.class::isInstance).map(RunItem.Usage.class::cast)
        .findFirst().orElseThrow();
    assertThat(initial.quota().plan()).isEqualTo("Max");
    assertThat(initial.quota().windows()).containsExactlyInAnyOrder(new RunItem.Window("5-hour limit", 0.5, null),
        new RunItem.Window("Weekly limit", 71, 1900000000L));
    assertThat(initial.status()).isNull();
    assertThat(initial.costUsd()).isNull();
    assertThat(sink.items().toString()).doesNotContain("/private/file");

    session.prompt(new Prompt("say Hello", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    FakeAgents.until("updated context", () -> sink.items().contains(new RunItem.Context(246L, 200000L)));
    var latest = sink.items().stream().filter(i -> i instanceof RunItem.Usage u && u.quota() != null)
        .map(RunItem.Usage.class::cast).toList().getLast();
    assertThat(latest.quota().plan()).isEqualTo("Max");
    assertThat(latest.quota().windows()).containsExactlyInAnyOrder(
        new RunItem.Window("5-hour limit", 42, 1900000000L), new RunItem.Window("Weekly limit", 71, 1900000000L));
    assertThat(lines("stdin.jsonl")).filteredOn(i -> "get_usage".equals(i.at("/request/subtype").asString("")))
        .hasSize(1);
  }

  @Test
  void liveUsageTakesPrecedenceOverAnEarlierRequestAndIgnoresOtherConversations() {
    var sink = new FakeAgents.Sink();
    var frames = new ClaudeFrames(sink, JSON, List.of());
    frames.opened("main", false);
    frames.contextUsage(JSON.readTree("""
        {"model":"opus","totalTokens":20,"maxTokens":200000}
        """));
    frames.requestingPlan();
    for (String id : List.of("main", "other")) {
      frames.frame(JSON.readTree("""
          {"type":"stream_event","session_id":"%s","event":{"type":"message_start","message":{"model":"opus",
            "usage":{"input_tokens":12,"cache_read_input_tokens":100,"output_tokens":1}}}}
          """.formatted(id)));
      frames.frame(JSON.readTree("""
          {"type":"rate_limit_event","session_id":"%s","rate_limit_info":{"rateLimitType":"five_hour",
           "status":"allowed","utilization":%s}}
          """.formatted(id, "main".equals(id) ? "0.42" : "0.94")));
    }
    frames.frame(JSON.readTree("""
        {"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour","status":"allowed","resetsAt":1900000000}}
        """));
    frames.planUsage(JSON.readTree("""
        {"rate_limits":{"five_hour":{"utilization":5},"seven_day":{"utilization":0}}}
        """));
    assertThat(sink.items(RunItem.Context.class)).containsExactly(new RunItem.Context(20L, 200000L),
        new RunItem.Context(113L, 200000L));
    assertThat(sink.items(RunItem.Usage.class).getLast().quota().windows()).containsExactly(
        new RunItem.Window("5-hour limit", 42, 1900000000L), new RunItem.Window("Weekly limit", 0, null));
    frames.requestingPlan();
    frames.planUsage(JSON.readTree("""
        {"rate_limits":{"five_hour":{"utilization":53}}}
        """));
    assertThat(sink.items(RunItem.Usage.class).getLast().quota().windows())
        .containsExactly(new RunItem.Window("5-hour limit", 53, null));
  }

  @Test
  void contextUsesTheLastMainReplyWithCacheAndItsOwnModelsWindow() {
    var sink = new FakeAgents.Sink();
    ClaudeFrames frames = new ClaudeFrames(sink, JSON, List.of());
    frames.opened("main", false);
    frames.frame(JSON.readTree("""
        {"type":"assistant","message":{"model":"opus","usage":{"input_tokens":10,"cache_read_input_tokens":100,
          "cache_creation_input_tokens":20,"output_tokens":5}}}
        """));
    frames.frame(JSON.readTree("""
        {"type":"assistant","parent_tool_use_id":"agent","message":{"model":"haiku","usage":{"input_tokens":555}}}
        """));
    frames.meter(JSON.readTree("""
        {"modelUsage":{"haiku":{"contextWindow":50000},"opus":{"inputTokens":999999,"contextWindow":200000}}}
        """), "first");
    assertThat(sink.items(RunItem.Context.class)).containsExactly(new RunItem.Context(135L, 200000L));
  }

  @Test
  void rateLimitEventsUpdateOneWindowAtATime() {
    var sink = new FakeAgents.Sink();
    ClaudeFrames frames = new ClaudeFrames(sink, JSON, List.of());
    for (String type : List.of("five_hour", "seven_day")) {
      frames.frame(JSON.readTree("""
          {"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"%s","status":"allowed",
            "utilization":0.42,"resetsAt":1900000000}}
          """.formatted(type)));
    }
    assertThat(sink.items(RunItem.Usage.class).getLast().quota().windows()).containsExactly(
        new RunItem.Window("5-hour limit", 42, 1900000000L), new RunItem.Window("Weekly limit", 42, 1900000000L));
  }

  @Test
  void rejectedAndRecoveredRateLimitEventsReportTheirStatusWithoutUsingTheRoundedPercentage() {
    ClaudeFrames frames = new ClaudeFrames(sink, JSON, List.of());
    for (String status : List.of("allowed_warning", "rejected", "allowed")) {
      frames.frame(JSON.readTree("""
          {"type":"rate_limit_event","rate_limit_info":{"status":"%s","utilization":0.999,"resetsAt":1900000000}}
          """.formatted(status)));
    }
    assertThat(sink.items()).map(i -> ((RunItem.Usage) i).status()).containsExactly(new RunItem.Limit(false, null),
        new RunItem.Limit(true, 1_900_000_000L), new RunItem.Limit(false, null));
  }

  @Test
  void onlyTheMainAssistantsTypedErrorIdentifiesALimitedTurn() {
    ClaudeFrames frames = new ClaudeFrames(sink, JSON, List.of());
    JsonNode failed = JSON.readTree("""
        {"type":"result","subtype":"error_during_execution","is_error":true,"result":"Token limit reached"}
        """);
    frames.frame(JSON.readTree("""
        {"type":"assistant","error":"rate_limit","parent_tool_use_id":"toolu_worker"}
        """));
    assertThat(frames.result(failed, false).stopReason()).isEqualTo("error");
    frames.frame(JSON.readTree("""
        {"type":"assistant","error":"rate_limit","parent_tool_use_id":null}
        """));
    assertThat(frames.result(failed, false).stopReason()).isEqualTo("usage_limit");
    assertThat(frames.result(failed, false).stopReason()).isEqualTo("error");
  }

  @Test
  void permissionsAreAnsweredOnceWithTheOptionsOfferedAndNeverWidened() throws Exception {
    sink.permission = a -> a.paths().contains("a.txt") ? PermissionDecision.allow("allow")
        : PermissionDecision.deny("deny", "nope");
    open(Mode.ASK);
    session.prompt(new Prompt("write a.txt hi\nwrite b.txt no\nread /etc/hosts\ngrep TODO", List.of()));
    sink.turn();

    assertThat(Files.readString(worktree.resolve("a.txt"))).isEqualTo("hi");
    assertThat(worktree.resolve("b.txt")).doesNotExist();
    assertThat(sink.asks).hasSize(4);
    PermissionAsk first = sink.asks.getFirst();
    assertThat(first.kind()).isEqualTo(RunItem.ToolKind.EDIT);
    assertThat(first.paths()).containsExactly("a.txt");
    assertThat(first.itemId()).startsWith("toolu_");
    assertThat(first.options()).extracting(PermissionOption::kind)
        .containsExactly(PermissionOption.Kind.ALLOW_ONCE, PermissionOption.Kind.REJECT_ONCE);
    assertThat(sink.asks.get(2).kind()).isEqualTo(RunItem.ToolKind.READ);
    assertThat(sink.asks.get(2).paths()).containsExactly("/etc/hosts");
    assertThat(sink.asks.get(2).wholeWorktree()).isFalse();
    assertThat(sink.asks.get(3).kind()).isEqualTo(RunItem.ToolKind.SEARCH);
    assertThat(sink.asks.get(3).paths()).isEmpty();
    assertThat(sink.asks.get(3).wholeWorktree()).as("a Grep without a path searches the worktree").isTrue();

    Map<String, RunItem.ToolStatus> statuses = sink.items().stream().filter(RunItem.ToolCall.class::isInstance)
        .map(RunItem.ToolCall.class::cast).filter(t -> t.status() != null)
        .collect(Collectors.toMap(RunItem.ToolCall::itemId, RunItem.ToolCall::status, (a, b) -> b));
    assertThat(statuses.get(first.itemId())).isEqualTo(RunItem.ToolStatus.COMPLETED);
    assertThat(statuses.get(sink.asks.get(1).itemId())).isEqualTo(RunItem.ToolStatus.FAILED);

    List<JsonNode> answers = lines("stdin.jsonl").stream().filter(l -> "control_response".equals(
        l.get("type").asString())).toList();
    assertThat(answers).hasSize(4);
    JsonNode allow = answers.getFirst().at("/response/response");
    assertThat(allow.get("behavior").asString()).isEqualTo("allow");
    assertThat(allow.get("updatedInput").get("file_path").asString()).isEqualTo("a.txt");
    assertThat(answers).allSatisfy(a -> assertThat(a.toString()).doesNotContain("updatedPermissions",
        "addDirectories", "addRules"));
    assertThat(answers.get(1).at("/response/response/behavior").asString()).isEqualTo("deny");
    assertThat(answers.get(1).at("/response/response/message").asString()).isEqualTo("nope");
  }

  @Test
  void claudesQuestionsReachThePersonAndTheirAnswersGoBack() throws Exception {
    sink.answer = q -> q.choices().contains("Yes") ? "Yes" : null;
    open(Mode.EDIT);
    session.prompt(new Prompt("ask Proceed with the refund?", List.of()));
    sink.turn();

    assertThat(sink.questions).singleElement().satisfies(q -> {
      assertThat(q.text()).isEqualTo("Proceed with the refund?");
      assertThat(q.choices()).containsExactly("Yes", "No");
      assertThat(q.descriptions()).as("what Claude says each choice means, in the choices' order")
          .containsExactly("Go on", "");
      assertThat(q.itemId()).endsWith(":q0");
    });
    assertThat(sink.asks).isEmpty();
    assertThat(sink.texts().values()).contains("answer: Yes");
  }

  @Test
  void aTurnClaudeTakesByItselfIsTheRunsTurnSoItsQuestionWaitsAsInAnyTurn() throws Exception {
    open(Mode.EDIT);
    session.prompt(new Prompt("background ask Commit it?\nsay Started the tests", List.of()));
    assertThat(sink.turn().stopReason()).as("the run's turn").isEqualTo("end_turn");

    // The command Claude left running in the background ends after its turn, and Claude goes on by itself: the run
    // hears that turn begin before its question, and end after the answer.
    assertThat(sink.turn().stopReason()).as("Claude's own turn").isEqualTo("end_turn");
    assertThat(sink.events()).containsExactly("ended end_turn", "started", "asked Commit it?", "ended end_turn");
    assertThat(sink.texts().values()).containsExactly("Started the tests", "answer: Yes");
    // No turn stays open after it: the run's next message starts one.
    session.prompt(new Prompt("say after", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    assertThat(sink.texts().values()).contains("after");
  }

  @Test
  void aTurnClaudeTakesByItselfThatTheRunDeclinesLeavesTheRunsMessageFree() throws Exception {
    // The run declines when it has just started a turn of its own, whose message is on its way to Claude.
    sink.takesTurns = false;
    open(Mode.EDIT);
    session.prompt(new Prompt("background wait\nsay Started the tests", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
    while (!sink.texts().containsValue("waiting") && System.nanoTime() < until) {
      Thread.sleep(20);
    }
    assertThat(sink.texts()).as("Claude went on by itself").containsValue("waiting");
    assertThat(sink.events()).as("the run was asked and declined").endsWith("started");

    // The session took no turn: the run's message isn't refused as one sent while Claude works on the last.
    session.prompt(new Prompt("say after", List.of()));
    session.cancel();

    // Claude's turn ends first, and with it the run's; Claude then answers the message in a turn of its own.
    assertThat(sink.turn().stopReason()).isEqualTo("cancelled");
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    assertThat(sink.texts().values()).contains("after");
  }

  @Test
  void workClaudeLeavesRunningInTheBackgroundIsHeardUntilItEndsAndClaudeGoesOn() throws Exception {
    Path hold = Files.createFile(claude.getParent().resolve("background.hold"));
    open(Mode.EDIT);
    session.prompt(new Prompt("background say The tests passed\nsay Started the tests", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");

    // Its turn ended with the tests still running: the run heard of them, and of no turn since.
    Thread.sleep(300);
    assertThat(sink.timeline()).containsExactly("background 1", "ended end_turn");
    String call = calls().getFirst().itemId();
    assertThat(last(call).status()).as("the command runs on").isEqualTo(RunItem.ToolStatus.PENDING);

    // They end: their call says how, and Claude goes on by itself. The run hears that nothing runs in the background
    // with Claude's first response, once that turn began: no pause that waits for the person comes in between.
    Files.delete(hold);
    assertThat(sink.turn().stopReason()).as("Claude's own turn").isEqualTo("end_turn");
    assertThat(sink.timeline()).containsExactly("background 1", "ended end_turn", "started", "background 0",
        "ended end_turn");
    assertThat(last(call).status()).isEqualTo(RunItem.ToolStatus.COMPLETED);
    assertThat(last(call).output()).isEqualTo("Background command \"Run the tests\" completed (exit code 0)");
    assertThat(sink.texts().values()).containsExactly("Started the tests", "The tests passed");
  }

  @Test
  void theBackgroundTasksAreClaudesListLessItsOwnOrTheBackgroundedTasksOfAProgramWithoutOne() {
    Sink heard = new Sink();
    ClaudeFrames frames = new ClaudeFrames(heard, JSON, List.of());
    frames.opened("5b0e4bd6-0f93-4a49-9b30-0c4b1c7e8f15", false);

    // A program without the list: a backgrounded task counts from its start to its notification.
    frames.frame(task("task_started", "b1", "local_bash", true));
    frames.frame(task("task_started", "a1", "local_agent", false));
    frames.frame(task("task_started", "a2", "local_agent", true));
    frames.frame(task("task_notification", "a1", null, false));
    frames.frame(task("task_notification", "b1", null, false));
    // The task that ended wakes Claude: the run hears of it with Claude's next response, in the turn it woke for.
    assertThat(heard.timeline()).containsExactly("background 1", "background 2");
    frames.frame(json("{\"type\": \"stream_event\", \"parent_tool_use_id\": null, \"event\": "
        + "{\"type\": \"message_start\", \"message\": {\"id\": \"msg_1\"}}}"));
    assertThat(heard.timeline()).containsExactly("background 1", "background 2", "background 1");

    // The list, once a program sends one, is all there is, less what Claude Code runs for itself.
    frames.frame(json("""
        {"type": "system", "subtype": "background_tasks_changed", "tasks": [
          {"task_id": "m1", "task_type": "monitor"}, {"task_id": "d1", "task_type": "dream"},
          {"task_id": "x1", "task_type": "local_bash", "ambient": true}, {"task_id": "b2", "task_type": "local_bash"},
          {"task_type": "local_bash"}, "b3"]}"""));
    assertThat(heard.timeline()).endsWith("background 1", "background 2");
    frames.frame(task("task_notification", "m1", null, false));
    frames.frame(task("task_started", "b4", "local_bash", true));
    frames.frame(json("{\"type\": \"system\", \"subtype\": \"background_tasks_changed\", \"tasks\": []}"));
    assertThat(heard.timeline()).as("only the next list and Claude's response say they ended").hasSize(4);
    // A turn that ends, or a notice that ended one without a response, says what still runs.
    frames.result(json("{\"type\": \"result\", \"subtype\": \"success\", \"is_error\": false, "
        + "\"stop_reason\": \"end_turn\"}"), false);
    assertThat(heard.timeline()).hasSize(5).endsWith("background 0");

    // A new program of the session starts with nothing in the background: the last one's tasks ended with it.
    frames.frame(json("{\"type\": \"system\", \"subtype\": \"background_tasks_changed\", \"tasks\": "
        + "[{\"task_id\": \"b5\", \"task_type\": \"local_bash\"}]}"));
    frames.opened("5b0e4bd6-0f93-4a49-9b30-0c4b1c7e8f15", true);
    frames.frame(task("task_started", "b6", "local_bash", true));
    assertThat(heard.timeline()).containsExactly("background 1", "background 2", "background 1", "background 2",
        "background 0", "background 1", "background 0", "background 1");
  }

  private static JsonNode task(String subtype, String id, String type, boolean backgrounded) {
    var f = JSON.createObjectNode().put("type", "system").put("subtype", subtype).put("task_id", id)
        .put("is_backgrounded", backgrounded);
    return type == null ? f.put("status", "completed") : f.put("task_type", type);
  }

  private static JsonNode json(String text) {
    return JSON.readTree(text);
  }

  @Test
  void aTurnClaudeTakesByItselfAfterAReviewedBranchActionIsNoPartOfIt() throws Exception {
    open(Mode.EDIT);
    session.prompt(new Prompt("background bash git status\nsay published", List.of(), "user-1", true));
    assertThat(sink.turn().stopReason()).as("the reviewed branch action's turn").isEqualTo("end_turn");
    assertThat(sink.turn().stopReason()).as("Claude's own turn").isEqualTo("end_turn");

    // The run's mode decides the command of Claude's own turn: no branch review applies to it.
    assertThat(sink.reviewedCommands).isZero();
    assertThat(sink.asks).singleElement().satisfies(a -> assertThat(a.command()).isEqualTo("git status"));
    assertThat(calls()).anySatisfy(c -> assertThat(c.output()).isEqualTo("ran git status"));
  }

  @Test
  void aTurnThatEndsWhileItsSubagentWorksInTheBackgroundGoesOnUntilClaudeHasNothingLeft() throws Exception {
    Path hold = Files.createFile(dir.resolve("bin/agent.hold"));
    open(Mode.EDIT);
    session.prompt(new Prompt("agentbg Review the diff\nsay Waiting for the review", List.of()));
    awaitResult();

    // Claude's turn ended, but its session runs on with the subagent it waits for: so does the run's turn, and the
    // person's messages go to Claude as in any turn.
    assertThat(sink.turns.poll(500, TimeUnit.MILLISECONDS)).as("the turn ended while the subagent worked").isNull();
    assertThat(session.supportsSteering()).isTrue();
    assertThat(subagent().status()).isEqualTo(RunItem.ToolStatus.PENDING);

    // The subagent ends, and Claude goes on with what it found in a turn of its own: its end is the run's.
    Files.delete(hold);
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    assertThat(sink.texts().values()).containsExactly("Waiting for the review", "Heard from Review the diff");
    assertThat(sink.events()).containsExactly("ended end_turn");
    assertThat(subagent().status()).isEqualTo(RunItem.ToolStatus.COMPLETED);
    assertThat(subagent().output()).isEqualTo("Reviewed Review the diff");
    // Nothing goes on after it: the run's next message starts a turn.
    session.prompt(new Prompt("say after", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
  }

  @Test
  void aMessageSentWhileClaudesSubagentWorksReachesClaudeAtOnce() throws Exception {
    Path hold = Files.createFile(dir.resolve("bin/agent.hold"));
    open(Mode.EDIT);
    session.prompt(new Prompt("agentbg Review the diff\nsay Waiting for the review", List.of()));
    awaitResult();

    // Claude reads it in a turn of its own while the subagent still works, and the run's turn goes on.
    assertThat(session.steer(new Prompt("say Anything yet?", List.of()))).isTrue();
    awaitText("Anything yet?");
    assertThat(sink.turns.poll(300, TimeUnit.MILLISECONDS)).as("the turn ended while the subagent worked").isNull();

    Files.delete(hold);
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    assertThat(sink.texts().values()).containsExactly("Waiting for the review", "Anything yet?",
        "Heard from Review the diff");
    assertThat(sink.events()).containsExactly("ended end_turn");
  }

  @Test
  void anInterruptWhileClaudesSubagentWorksStopsItAndEndsTheTurnAsInterrupted() throws Exception {
    Path hold = Files.createFile(dir.resolve("bin/agent.hold"));
    open(Mode.EDIT);
    session.prompt(new Prompt("agentbg Review the diff\nsay Waiting for the review", List.of()));
    awaitResult();

    session.cancel();

    // Claude stops what it waited for and has nothing left: the run waits for the person, and nothing follows.
    assertThat(sink.turn().stopReason()).isEqualTo("cancelled");
    assertThat(subagent().status()).isEqualTo(RunItem.ToolStatus.STOPPED);
    Files.delete(hold);
    assertThat(sink.turns.poll(300, TimeUnit.MILLISECONDS)).as("a turn after the interrupt").isNull();
    assertThat(sink.events()).containsExactly("ended cancelled");
    assertThat(sink.texts().values()).containsExactly("Waiting for the review");
  }

  @Test
  void aTurnGoesOnUntilTheLastSubagentInTheBackgroundIsDone() throws Exception {
    Path hold = Files.createFile(dir.resolve("bin/agent-B.hold"));
    open(Mode.EDIT);
    session.prompt(new Prompt("agentbg A\nagentbg B\nsay Waiting for both", List.of()));

    // A ends at once, and Claude goes on with what it found in a turn of its own while B works on: so does the run's.
    awaitText("Heard from A");
    assertThat(sink.turns.poll(500, TimeUnit.MILLISECONDS)).as("the turn ended while B worked").isNull();

    Files.delete(hold);
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    assertThat(sink.texts().values()).containsExactly("Waiting for both", "Heard from A", "Heard from B");
    assertThat(sink.events()).containsExactly("ended end_turn");
  }

  @Test
  void aMessageClaudeDropsInItsOwnTurnAfterItsSubagentDoesntEndTheRunsTurnTwice() throws Exception {
    Path hold = Files.createFile(dir.resolve("bin/agent.hold"));
    // Once the subagent ends, Claude's own turn takes a message and drops it.
    Files.writeString(dir.resolve("bin/agent.after"), "steer-discard");
    open(Mode.EDIT);
    session.prompt(new Prompt("agentbg Review the diff\nsay Waiting for the review", List.of()));
    awaitResult();
    Files.delete(hold);
    awaitText("Ready for input");

    assertThat(session.steer(new Prompt("say more", List.of()))).isTrue();

    // The run's turn ends once, with Claude's own turn: what ended before that turn doesn't end it early.
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    assertThat(sink.turns.poll(300, TimeUnit.MILLISECONDS)).as("a second end").isNull();
    assertThat(sink.events()).containsExactly("ended end_turn");
  }

  @Test
  void theResultOfATurnTheRunDeclinedIsntHeldForClaudesWorkInTheBackground() throws Exception {
    // The run declines Claude's own turns, as it does while a message of its own is on its way.
    sink.takesTurns = false;
    Path hold = Files.createFile(dir.resolve("bin/agent-B.hold"));
    open(Mode.EDIT);
    // A ends at once and Claude goes on by itself while B works on; the run's turn ended at the usage limit.
    session.prompt(new Prompt("agentbg A\nagentbg B\nlimit", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("usage_limit");

    // No turn of the run's is open when Claude's own turn ends: its end waits for nothing, where Claude being idle
    // later would end the run's next turn.
    TurnEnd own = sink.turns.poll(5, TimeUnit.SECONDS);
    assertThat(own).as("the end of Claude's own turn").isNotNull();
    assertThat(own.stopReason()).isEqualTo("end_turn");
    assertThat(sink.texts().values()).contains("Heard from A");
    Files.delete(hold);
  }

  @Test
  void aReviewedBranchActionEndsAtClaudesResultWhileASubagentStillWorks() throws Exception {
    Path hold = Files.createFile(dir.resolve("bin/agent.hold"));
    open(Mode.ASK);
    // A turn that ended at the usage limit left its subagent working in the background.
    session.prompt(new Prompt("agentbg Review the diff\nlimit", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("usage_limit");

    session.prompt(new Prompt("say published", List.of(), "user-2", true));

    // The action's authority ends with its turn: the turn Claude takes after the subagent is no part of it.
    TurnEnd reviewed = sink.turns.poll(5, TimeUnit.SECONDS);
    assertThat(reviewed).as("the reviewed branch action's turn ended").isNotNull();
    assertThat(reviewed.stopReason()).isEqualTo("end_turn");
    Files.delete(hold);
    assertThat(sink.turn().stopReason()).as("Claude's own turn").isEqualTo("end_turn");
    assertThat(sink.events()).containsExactly("ended usage_limit", "ended end_turn", "started", "ended end_turn");
  }

  @Test
  void aShellCommandClaudeLeftRunningInTheBackgroundDoesntHoldTheTurn() throws Exception {
    // Claude Code doesn't wait for a shell command, a build or a server: its session is idle, the person's turn.
    open(Mode.EDIT);
    session.prompt(new Prompt("background say Tests passed\nsay Started the tests", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");

    // When the command ends, Claude goes on in a turn of its own, as it does after a subagent.
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    assertThat(sink.events()).containsExactly("ended end_turn", "started", "ended end_turn");
    assertThat(sink.texts().values()).containsExactly("Started the tests", "Tests passed");
  }

  @Test
  void aClaudeCodeThatDoesntReportItsSessionStateEndsEachTurnAtItsResult() throws Exception {
    Path hold = Files.createFile(dir.resolve("bin/agent.hold"));
    session = new ClaudeStreamSession.Factory(launcher, true).create(spec(Mode.EDIT, null, null,
        Map.of("CLAUDE_CONFIG_DIR", account.toString())), sink);
    session.open();
    session.prompt(new Prompt("agentbg Review the diff\nsay Waiting for the review", List.of()));

    // Without its session's state, nothing says Claude waits for its subagent: the turn ends at Claude's result.
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    Files.delete(hold);
    assertThat(sink.turn().stopReason()).as("Claude's own turn").isEqualTo("end_turn");
    assertThat(sink.events()).containsExactly("ended end_turn", "started", "ended end_turn");
  }

  @Test
  void aFileChangeAsksWithTheChangeItWouldMake() throws Exception {
    sink.permission = a -> PermissionDecision.deny("deny", "Keep two as it is");
    open(Mode.ASK);
    session.prompt(new Prompt("edit notes.txt one\\ntwo\\nthree|one\\nTWO\\nthree\nwrite new.txt hello", List.of()));
    sink.turn();

    assertThat(sink.asks).hasSize(2);
    List<String> edit = sink.asks.getFirst().detail().lines().toList();
    assertThat(edit.getFirst()).startsWith("@@ ");
    assertThat(edit.subList(1, edit.size())).containsExactly(" one", "-two", "+TWO", " three");
    assertThat(sink.asks.get(1).detail().lines().skip(1).toList()).containsExactly("+hello");
    assertThat(lines("stdin.jsonl")).filteredOn(l -> "control_response".equals(l.get("type").asString()))
        .first().satisfies(r -> assertThat(r.at("/response/response/message").asString())
            .isEqualTo("Keep two as it is"));
  }

  @Test
  void approvingTheAgentsOwnPlanDoesNotChangePermissions() throws Exception {
    sink.permission = a -> PermissionDecision.deny("deny", "No");
    open(Mode.ASK);
    session.prompt(new Prompt("plan Edit everything", List.of()));
    sink.turn();

    PermissionAsk plan = sink.asks.getFirst();
    assertThat(plan.kind()).isEqualTo(RunItem.ToolKind.SWITCH_MODE);
    assertThat(plan.options()).extracting(PermissionOption::id).containsExactly("allow", "deny");
  }

  @Test
  void questionsAskedAtOnceKeepTheirHeadersAndDescriptionsAndPicksGoBackAsClaudeDesktopSendsThem()
      throws Exception {
    sink.answer = q -> q.multiple() ? "Lint\nTests\n" : "PostgreSQL";
    open(Mode.EDIT);
    session.prompt(new Prompt("survey", List.of()));
    sink.turn();

    assertThat(sink.questions).hasSize(2);
    Question db = sink.questions.getFirst();
    assertThat(db.header()).isEqualTo("Database");
    assertThat(db.choices()).containsExactly("PostgreSQL", "Redis");
    assertThat(db.descriptions()).containsExactly("Relational, durable", "In memory");
    assertThat(db.multiple()).isFalse();
    assertThat(List.of(db.position(), db.count())).containsExactly(1, 2);
    Question checks = sink.questions.get(1);
    assertThat(checks.multiple()).isTrue();
    assertThat(checks.descriptions()).containsExactly("", "");
    assertThat(List.of(checks.position(), checks.count())).containsExactly(2, 2);
    assertThat(checks.itemId()).isEqualTo(db.itemId().replace(":q0", ":q1"));
    assertThat(sink.texts().values()).contains(
        "answers: {\"Which database?\":\"PostgreSQL\",\"Which checks?\":\"Lint, Tests\"}");
  }

  @Test
  void cancelInterruptsTheTurn() throws Exception {
    open(Mode.ASK);
    session.prompt(new Prompt("wait", List.of()));
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
    while (!sink.texts().containsValue("waiting") && System.nanoTime() < until) {
      Thread.sleep(20);
    }

    session.cancel();

    assertThat(sink.turn().stopReason()).isEqualTo("cancelled");
    assertThat(lines("stdin.jsonl")).anyMatch(l -> "interrupt".equals(l.at("/request/subtype").asString()));
    assertThat(session.alive()).isTrue();
  }

  @Test
  void aRequestClaudeWithdrawsGetsNoAnswer() throws Exception {
    CountDownLatch never = new CountDownLatch(1);
    CompletableFuture<Boolean> interrupted = new CompletableFuture<>();
    CompletableFuture<Thread> asker = new CompletableFuture<>();
    sink.permission = a -> {
      asker.complete(Thread.currentThread());
      try {
        never.await();
        return PermissionDecision.allow("allow");
      } catch (InterruptedException e) {
        interrupted.complete(true);
        return PermissionDecision.deny("deny", "withdrawn");
      }
    };
    open(Mode.ASK);
    session.prompt(new Prompt("bash ls", List.of()));
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
    while (sink.asks.isEmpty() && System.nanoTime() < until) {
      Thread.sleep(20);
    }

    session.cancel();

    assertThat(sink.turn().stopReason()).isEqualTo("cancelled");
    assertThat(interrupted.get(10, TimeUnit.SECONDS)).isTrue();
    // The request's thread is done, and Claude has read everything written before the next turn.
    assertThat(asker.get(10, TimeUnit.SECONDS).join(Duration.ofSeconds(10))).isTrue();
    session.prompt(new Prompt("say after", List.of()));
    sink.turn();
    assertThat(lines("stdin.jsonl")).noneMatch(l -> "control_response".equals(l.get("type").asString()));
  }

  @Test
  void textLeftStreamingEndsWithItsTurnOrItsProgram() throws Exception {
    open(Mode.ASK);
    session.prompt(new Prompt("half Hello there", List.of()));
    assertThat(sink.turn().stopReason()).isEqualTo("end_turn");
    session.prompt(new Prompt("half Stopped mid\nhold", List.of()));
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
    while (!sink.texts().containsValue("Stopped mid") && System.nanoTime() < until) {
      Thread.sleep(20);
    }
    session.cancel();
    assertThat(sink.turn().stopReason()).isEqualTo("cancelled");
    session.prompt(new Prompt("half Ended with\ndie", List.of()));
    sink.turn();
    sink.exit.get(10, TimeUnit.SECONDS);

    assertThat(sink.texts().values()).containsExactly("Hello there", "Stopped mid", "Ended with");
    assertThat(sink.items()).filteredOn(i -> i instanceof RunItem.AgentText t && t.done())
        .extracting(RunItem::itemId).as("every text ends").containsExactlyInAnyOrderElementsOf(sink.texts().keySet());
  }

  @Test
  void aProgramThatClosesItsOutputButRunsOnIsStoppedBeforeItsEndIsReported() throws Exception {
    open(Mode.ASK);
    session.prompt(new Prompt("closeout", List.of()));

    assertThat(sink.turn().stopReason()).isEqualTo("error");
    sink.exit.get(20, TimeUnit.SECONDS);
    long pid = lines("launches.jsonl").getLast().get("pid").asLong();
    assertThat(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false)).as("the program still runs")
        .isFalse();
  }

  @Test
  void theProgramsDeathEndsTheTurnAndReportsItsLastLines() throws Exception {
    open(Mode.ASK);
    session.prompt(new Prompt("die", List.of()));

    TurnEnd end = sink.turn();
    assertThat(end.stopReason()).isEqualTo("error");
    assertThat(end.error()).contains("exit code 3");
    List<Object> exit = sink.exit.get(10, TimeUnit.SECONDS);
    assertThat(exit.getFirst()).isEqualTo(3);
    assertThat(exit.get(1)).asString().contains("fatal: boom");
    assertThat(session.alive()).isFalse();
    assertThatThrownBy(() -> session.prompt(new Prompt("say again", List.of())))
        .isInstanceOf(SessionException.class);
  }

  @Test
  void aNewModeOrModelAppliesFromTheNextTurn() throws Exception {
    open(Mode.ASK);
    session.prompt(new Prompt("say first", List.of()));
    sink.turn();

    // Reusing the same mode keeps the program and conversation.
    assertThat(session.configure(new Settings(Mode.ASK, null, null))).isTrue();
    session.prompt(new Prompt("mode", List.of()));
    sink.turn();
    assertThat(sink.texts().values()).contains("mode manual");
    assertThat(lines("launches.jsonl")).hasSize(1);

    // To Edit: the sandbox is fixed at launch, so Claude starts again on the same conversation.
    assertThat(session.configure(new Settings(Mode.EDIT, "sonnet", null))).isTrue();
    session.prompt(new Prompt("mode\nmodel", List.of()));
    sink.turn();
    assertThat(sink.texts().values()).contains("mode acceptEdits", "model sonnet");
    List<JsonNode> launches = lines("launches.jsonl");
    assertThat(launches).hasSize(2);
    String conversation = argv(launches.getFirst()).get(argv(launches.getFirst()).indexOf("--session-id") + 1);
    assertThat(argv(launches.get(1))).containsSubsequence("--resume", conversation)
        .doesNotContain("--session-id");
    assertThat(Files.readString(runDir.resolve("settings.json"))).contains("\"enabled\":true");
    assertThat(sink.exit).isNotDone();

    // A model Claude refuses fails the turn before it is sent.
    assertThat(session.configure(new Settings(Mode.EDIT, "broken", null))).isTrue();
    assertThatThrownBy(() -> session.prompt(new Prompt("say never", List.of())))
        .isInstanceOf(SessionException.class).hasMessageContaining("Unknown model broken");
  }

  @Test
  void ultracodeAndFastModeChangeIndependentlyOfEffortAndOnlyForThisSession() throws Exception {
    open(Mode.ASK);
    Path settings = runDir.resolve(ClaudeLaunch.SETTINGS);
    assertThat(JSON.readTree(Files.readString(settings)).has("ultracode")).isFalse();

    session.configure(new Settings(Mode.BYPASS, "opus", "low", false, false));
    session.prompt(new Prompt("say first", List.of()));
    sink.turn();
    JsonNode explicit = JSON.readTree(Files.readString(settings));
    assertThat(explicit.get("ultracode").booleanValue()).isFalse();
    assertThat(explicit.get("fastMode").booleanValue()).isFalse();
    assertAutoCompaction(explicit);
    assertThat(argv(lines("launches.jsonl").getLast())).containsSubsequence("--effort", "low");

    for (boolean enabled : List.of(true, false)) {
      session.configure(new Settings(Mode.BYPASS, "opus", "low", enabled, false));
      session.prompt(new Prompt("say next", List.of()));
      sink.turn();
    }
    for (boolean enabled : List.of(true, false)) {
      session.configure(new Settings(Mode.BYPASS, "opus", "low", false, enabled));
      session.prompt(new Prompt("say next", List.of()));
      sink.turn();
    }
    assertThat(lines("stdin.jsonl")).filteredOn(f -> "apply_flag_settings".equals(f.at("/request/subtype").asString()))
        .extracting(f -> f.at("/request/settings").toString()).containsExactly(
            "{\"ultracode\":true}", "{\"ultracode\":false}", "{\"fastMode\":true}", "{\"fastMode\":false}");
    assertThat(lines("launches.jsonl")).hasSize(2);

    session.configure(new Settings(Mode.BYPASS, "opus", "low", null));
    session.prompt(new Prompt("say inherit", List.of()));
    sink.turn();
    assertThat(argv(lines("launches.jsonl").getLast())).contains("--resume");
    JsonNode inherited = JSON.readTree(Files.readString(settings));
    assertThat(inherited.has("ultracode")).isFalse();
    assertThat(inherited.has("fastMode")).isFalse();
    assertAutoCompaction(inherited);
  }

  private static void assertAutoCompaction(JsonNode settings) {
    assertThat(settings.path("autoCompactEnabled").asBoolean(false)).isTrue();
    assertThat(settings.path("precomputeCompactionEnabled").asBoolean(false)).isTrue();
    assertThat(settings.at("/env/CLAUDE_CODE_AUTO_COMPACT_WINDOW").asString("")).isEqualTo("400000");
  }

  @Test
  void aRefusedUltracodeChangeHoldsTheTurnAndCanBeRetried() throws Exception {
    open(Mode.EDIT);
    session.configure(new Settings(Mode.EDIT, "opus", null, true));
    Path refused = Files.createFile(runDir.resolve("refuse-ultracode"));
    assertThatThrownBy(() -> session.prompt(new Prompt("say held", List.of())))
        .isInstanceOf(SessionException.class).hasMessageContaining("Ultracode refused");
    assertThat(lines("stdin.jsonl")).noneMatch(f -> "user".equals(f.path("type").asString()));
    Files.delete(refused);
    session.prompt(new Prompt("say retried", List.of()));
    sink.turn();
    assertThat(lines("stdin.jsonl")).filteredOn(f -> "set_model".equals(f.at("/request/subtype").asString())).hasSize(1);
    assertThat(lines("stdin.jsonl")).filteredOn(f -> "apply_flag_settings".equals(f.at("/request/subtype").asString())).hasSize(2);
  }

  @Test
  void closeStopsTheProgramWithoutAnExitCode() throws Exception {
    open(Mode.ASK);

    session.close();

    assertThat(session.alive()).isFalse();
    assertThat(sink.exit.get(10, TimeUnit.SECONDS).getFirst()).isNull();
  }

  @Test
  void aConversationIdToResumeMustBeOneClaudeMade() {
    session = new ClaudeStreamSession.Factory(launcher, true).create(spec(Mode.ASK, null, "--dangerous"), sink);

    assertThatThrownBy(session::open).isInstanceOf(SessionException.class);
    assertThat(runDir.resolve("launches.jsonl")).doesNotExist();
  }

  @Test
  void claudeDoesntStartWhereItsFolderIsSpelledAnotherWay() throws Exception {
    open(Mode.ASK);
    session.prompt(new Prompt("say first", List.of()));
    sink.turn();
    // A command in the sandbox can make .CLAUDE where there was no .claude: the sandbox guards the exact name only.
    Files.createDirectories(worktree.resolve(".CLAUDE"));
    assumeTrue(Files.exists(worktree.resolve(".claude")), "a disk that ignores case");
    String refused = "The worktree holds .CLAUDE, which Claude Code reads as its .claude folder of settings and "
        + "hooks, while its sandbox guards only the name .claude. Check what it holds, remove it or rename it "
        + ".claude, then continue the run.";

    // Edit starts Claude again, and so does a resume: neither with that folder there.
    assertThat(session.configure(new Settings(Mode.EDIT, null, null))).isTrue();
    assertThatThrownBy(() -> session.prompt(new Prompt("say never", List.of())))
        .isInstanceOf(SessionException.class).hasMessage(refused);
    session.close();
    session = new ClaudeStreamSession.Factory(launcher, true).create(spec(Mode.EDIT, null, null), sink);
    assertThatThrownBy(session::open).isInstanceOf(SessionException.class).hasMessage(refused);
    assertThat(lines("launches.jsonl")).hasSize(1);

    // Its usual spelling: the person's call, as with any .claude of theirs.
    Files.move(worktree.resolve(".CLAUDE"), worktree.resolve(".claude-renamed"));
    Files.move(worktree.resolve(".claude-renamed"), worktree.resolve(".claude"));
    session.close();
    open(Mode.EDIT);
    assertThat(lines("launches.jsonl")).hasSize(2);
  }
}
