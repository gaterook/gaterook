package com.gaterook.core.development.internal.broker;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.broker.PathPolicy.Place;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.RunItem.ToolKind;
import com.gaterook.core.development.internal.session.SessionSink.PermissionAsk;
import com.gaterook.core.development.internal.session.SessionSink.PermissionDecision;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption.Kind;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

/** What each mode answers alone, where paths really are, and the person's answers: once, offered options only. */
@DisabledOnOs(OS.WINDOWS)
class PermissionBrokerTest {

  private static final List<PermissionOption> OPTIONS = List.of(
      new PermissionOption("allow", "Allow", Kind.ALLOW_ONCE),
      new PermissionOption("always", "Always allow", Kind.ALLOW_ALWAYS),
      new PermissionOption("deny", "Deny", Kind.REJECT_ONCE));

  @TempDir
  Path dir;

  private Path worktree;
  private Path attached;
  private Path outside;
  private PathPolicy paths;

  @BeforeEach
  void folders() throws Exception {
    Path root = dir.toRealPath();
    worktree = Files.createDirectories(root.resolve("shop/.worktrees/pay-311"));
    Files.writeString(worktree.resolve("app.js"), "x");
    Files.writeString(worktree.resolve(".git"), "gitdir: elsewhere\n");
    attached = Files.createDirectories(root.resolve("specs"));
    Files.writeString(attached.resolve("spec.md"), "x");
    outside = Files.createDirectories(root.resolve("home"));
    Files.writeString(outside.resolve("secrets.env"), "x");
    paths = new PathPolicy(worktree, List.of(attached));
  }

  @Test
  void aSharedWorkspaceProtectsEveryRepositoryAndDoesNotGrantItsContainerForEdits() throws Exception {
    Path api = Files.createDirectory(worktree.resolve("server"));
    Path web = Files.createDirectory(worktree.resolve("client"));
    var shared = new PathPolicy(worktree, List.of(attached), List.of(api, web));
    assertThat(shared.place("server/new-file")).isEqualTo(Place.WORKTREE);
    assertThat(shared.place("client/src/component")).isEqualTo(Place.WORKTREE);
    assertThat(shared.place("server/.git")).isEqualTo(Place.PROTECTED);
    assertThat(shared.place("client/.github/workflows/build")).isEqualTo(Place.PROTECTED);
    assertThat(shared.place("extra/settings")).isEqualTo(Place.READ_ONLY);
    Files.createSymbolicLink(web.resolve("redirect"), outside);
    assertThat(shared.place("client/redirect/secrets.env")).isEqualTo(Place.OUTSIDE);
  }

  private static PermissionAsk ask(ToolKind kind, String... paths) {
    return new PermissionAsk("toolu_1", kind, "title", kind == ToolKind.EXECUTE ? "ls" : null, List.of(paths),
        OPTIONS);
  }

  /** Claude's own search of its working folder: no path, the whole worktree. */
  private static PermissionAsk wholeWorktree(ToolKind kind) {
    return new PermissionAsk("toolu_1", kind, "title", null, List.of(), OPTIONS, true);
  }

  private Optional<PermissionDecision> auto(Mode mode, PermissionAsk ask) {
    return new PermissionBroker(mode, paths).auto(ask);
  }

  // ── Where a path is ─────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void pathsAreResolvedAgainstTheWorktreeAndLinksAreFollowed() throws Exception {
    Files.createSymbolicLink(worktree.resolve("escape"), outside);
    Files.createSymbolicLink(worktree.resolve("dangling"), outside.resolve("not-yet"));
    Files.createSymbolicLink(worktree.resolve("inner"), Files.createDirectory(worktree.resolve("src-real")));

    assertThat(paths.place("app.js")).isEqualTo(Place.WORKTREE);
    assertThat(paths.place(worktree.resolve("src/new/file.js").toString())).as("a new file").isEqualTo(Place.WORKTREE);
    assertThat(paths.place("inner/new.js")).as("a link that stays inside").isEqualTo(Place.WORKTREE);
    assertThat(paths.place(attached.resolve("spec.md").toString())).isEqualTo(Place.READ_ONLY);
    assertThat(paths.place(outside.resolve("secrets.env").toString())).isEqualTo(Place.OUTSIDE);
    assertThat(paths.place("escape/secrets.env")).as("a link out").isEqualTo(Place.OUTSIDE);
    assertThat(paths.place("escape/new.txt")).isEqualTo(Place.OUTSIDE);
    assertThat(paths.place("dangling")).as("a dangling link").isEqualTo(Place.OUTSIDE);
    assertThat(paths.place("../../../home/secrets.env")).isEqualTo(Place.OUTSIDE);
    assertThat(paths.place("missing/../../../home/x")).as(".. after a missing folder").isEqualTo(Place.OUTSIDE);
    assertThat(paths.place(".git")).as("the worktree's .git file").isEqualTo(Place.PROTECTED);
    assertThat(paths.place("")).isEqualTo(Place.OUTSIDE);
    assertThat(paths.place("a\0b")).isEqualTo(Place.OUTSIDE);
    assertThat(paths.place(worktree + "-other/x")).as("a sibling sharing the prefix").isEqualTo(Place.OUTSIDE);
  }

  @Test
  void whatConfiguresGitAndTheAgentsIsProtectedInAnyCaseAndThroughLinks() throws Exception {
    Files.createDirectories(worktree.resolve(".claude/hooks"));
    Files.writeString(worktree.resolve(".claude/settings.json"), "{}");
    Files.createDirectories(worktree.resolve(".github/workflows"));
    Files.createDirectories(worktree.resolve("src"));
    Files.createSymbolicLink(worktree.resolve("settings-link"), worktree.resolve(".claude"));
    Files.createSymbolicLink(worktree.resolve("git-link"), worktree.resolve(".git"));
    Files.createSymbolicLink(worktree.resolve("hooks"), worktree.resolve(".claude/hooks"));

    for (String p : List.of(".git", ".claude/settings.json", ".claude/hooks/new.sh", ".mcp.json", ".cursor/cli.json",
        ".codex/config.toml", ".gemini/settings.json", ".agents/hooks.json", ".agent/workflows/ship.md",
        ".github/copilot/settings.json", ".github/agents/fix.md", ".github/hooks/hooks.json",
        ".github/skills/x/SKILL.md", ".CLAUDE/settings.json", ".Cursor/cli.json", "settings-link/settings.json",
        "git-link", "hooks/pre-tool.sh", "src/../.mcp.json", worktree.resolve(".mcp.json").toString(),
        ".vscode/tasks.json", ".idea/workspace.xml", ".windsurf/rules/style.md", ".zed/tasks.json",
        ".devcontainer/devcontainer.json", ".husky/pre-commit", ".githooks/pre-push", ".envrc", ".VSCode/launch.json",
        ".envrc.", ".github/workflows/ci.yml", ".github/actions/setup/action.yml", ".circleci/config.yml",
        ".buildkite/pipeline.yml", ".gitlab-ci.yml", "Jenkinsfile", "azure-pipelines.yml", "bitbucket-pipelines.yml",
        ".travis.yml", ".drone.yml", ".GitHub/Workflows/release.yml", "jenkinsfile", "JENKINSFILE. ")) {
      assertThat(paths.place(p)).as(p).isEqualTo(Place.PROTECTED);
    }
    assertThat(paths.place(".github/CODEOWNERS")).isEqualTo(Place.WORKTREE);
    assertThat(paths.place("ci/Jenkinsfile")).as("a root file only at the top").isEqualTo(Place.WORKTREE);
    assertThat(paths.place(".gitlab-ci.yml.bak")).isEqualTo(Place.WORKTREE);
    assertThat(paths.place(".claudette/notes.md")).isEqualTo(Place.WORKTREE);
    assertThat(paths.place("src/.claude/settings.json")).as("only the worktree's top folder").isEqualTo(
        Place.WORKTREE);
    assertThat(PathPolicy.guarded(Path.of(".claude. "))).as("a name Windows trims").isTrue();
  }

  @Test
  void aChangeOfWhatConfiguresGitOrAnAgentIsAskedInEditAndRefusedInPlan() throws Exception {
    Files.createDirectories(worktree.resolve(".claude"));
    Files.createSymbolicLink(worktree.resolve("agent-settings"), worktree.resolve(".claude"));
    PermissionBroker edit = new PermissionBroker(Mode.EDIT, paths);
    for (String p : List.of(".claude/settings.json", ".mcp.json", ".git", "agent-settings/settings.local.json",
        ".cursor/cli.json", ".github/hooks/hooks.json")) {
      PermissionAsk change = ask(ToolKind.EDIT, p);
      assertThat(edit.auto(change)).as(p).isEmpty();
      assertThat(edit.reason(change)).as(p).contains(p).contains("never allows that on its own");
      assertThat(auto(Mode.PLAN, change)).as(p).hasValueSatisfying(d -> assertThat(d.allowed()).isFalse());
      assertThat(new PermissionBroker(Mode.ASK, paths).reason(change)).as(p).contains(p);
    }
    assertThat(edit.auto(ask(ToolKind.DELETE, ".mcp.json"))).isEmpty();
    PermissionAsk move = ask(ToolKind.MOVE, "app.js", ".claude/settings.json");
    assertThat(edit.auto(move)).isEmpty();
    assertThat(edit.reason(move)).contains(".claude/settings.json").doesNotContain("app.js");
    // Reading them is as free as reading the rest of the worktree.
    assertThat(edit.auto(ask(ToolKind.READ, ".claude/settings.json"))).contains(PermissionDecision.allow("allow"));
    assertThat(auto(Mode.PLAN, ask(ToolKind.READ, ".git"))).contains(PermissionDecision.allow("allow"));
    // An ordinary change says nothing; Bypass permissions, chosen explicitly, allows it like everything else.
    assertThat(edit.reason(ask(ToolKind.EDIT, "app.js"))).isNull();
    assertThat(edit.reason(ask(ToolKind.EDIT, outside.resolve("x").toString()))).isNull();
    assertThat(auto(Mode.BYPASS, ask(ToolKind.EDIT, ".mcp.json"))).contains(PermissionDecision.allow("allow"));
  }

  @Test
  void whatRunsCodeWhenTheFolderIsOpenedBuiltOrCommittedIsAskedInEditAndRefusedInPlan() {
    PermissionBroker edit = new PermissionBroker(Mode.EDIT, paths);
    for (String p : List.of(".vscode/tasks.json", ".idea/workspace.xml", ".windsurf/rules/style.md",
        ".zed/tasks.json", ".devcontainer/devcontainer.json", ".husky/pre-commit", ".githooks/pre-push", ".envrc",
        ".github/workflows/ci.yml", "Jenkinsfile", ".gitlab-ci.yml")) {
      PermissionAsk change = ask(ToolKind.EDIT, p);
      assertThat(edit.auto(change)).as(p).isEmpty();
      assertThat(edit.reason(change)).as(p).contains(p).contains("can run code").contains("never allows that on "
          + "its own");
      assertThat(auto(Mode.PLAN, change)).as(p).hasValueSatisfying(d -> assertThat(d.allowed()).isFalse());
    }
  }

  @Test
  void aFolderAttachedLaterIsReadOnlyFromThen() throws Exception {
    Path later = Files.createDirectories(dir.toRealPath().resolve("docs"));
    Files.writeString(later.resolve("guide.md"), "x");
    PermissionBroker broker = new PermissionBroker(Mode.EDIT, paths);
    assertThat(broker.auto(ask(ToolKind.READ, later.resolve("guide.md").toString()))).isEmpty();

    broker.paths().attach(later);

    assertThat(paths.place(later.resolve("guide.md").toString())).isEqualTo(Place.READ_ONLY);
    assertThat(broker.auto(ask(ToolKind.READ, later.resolve("guide.md").toString())))
        .contains(PermissionDecision.allow("allow"));
    assertThat(broker.auto(ask(ToolKind.EDIT, later.resolve("guide.md").toString())).orElseThrow().allowed())
        .isFalse();
    assertThat(paths.readOnly()).containsExactly(attached, later);
  }

  // ── Modes ───────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void planOnlyReadsHereRefusesChangesAndCommandsAndAsksTheRest() {
    assertThat(auto(Mode.PLAN, ask(ToolKind.READ, "app.js"))).contains(PermissionDecision.allow("allow"));
    assertThat(auto(Mode.PLAN, wholeWorktree(ToolKind.SEARCH))).as("a search of the working folder")
        .contains(PermissionDecision.allow("allow"));
    assertThat(auto(Mode.PLAN, ask(ToolKind.READ, attached.resolve("spec.md").toString())))
        .contains(PermissionDecision.allow("allow"));
    assertThat(auto(Mode.PLAN, ask(ToolKind.EDIT, "app.js"))).hasValueSatisfying(d -> {
      assertThat(d.allowed()).isFalse();
      assertThat(d.optionId()).isEqualTo("deny");
      assertThat(d.message()).contains("Plan only");
    });
    assertThat(auto(Mode.PLAN, ask(ToolKind.EXECUTE)).orElseThrow().allowed()).isFalse();
    assertThat(auto(Mode.PLAN, ask(ToolKind.READ, outside.resolve("secrets.env").toString()))).isEmpty();
    assertThat(auto(Mode.PLAN, ask(ToolKind.FETCH))).isEmpty();
  }

  @Test
  void aPlanWaitsForThePersonShortOfBypass() {
    assertThat(auto(Mode.PLAN, ask(ToolKind.SWITCH_MODE))).as("Plan only shows the plan, never refuses it").isEmpty();
    assertThat(auto(Mode.ASK, ask(ToolKind.SWITCH_MODE))).isEmpty();
    assertThat(auto(Mode.EDIT, ask(ToolKind.SWITCH_MODE))).isEmpty();
    assertThat(auto(Mode.BYPASS, ask(ToolKind.SWITCH_MODE))).contains(PermissionDecision.allow("allow"));
  }

  @Test
  void whileARunPlansThroughItsStagesItsPlanGoesToGateRookAndNeverLeavesPlanOnly() {
    PermissionBroker broker = new PermissionBroker(Mode.PLAN, paths);
    PermissionAsk plan = new PermissionAsk("toolu_p", ToolKind.SWITCH_MODE, "Plan", null, List.of(), List.of(
        new PermissionOption("approve-edit", "Approve, edit in its worktree", Kind.ALLOW_ONCE, Mode.EDIT),
        new PermissionOption("keep-planning", "Keep planning", Kind.REJECT_ONCE)));
    broker.stagedPlanning(true);

    PermissionDecision refused = broker.auto(plan).orElseThrow();
    assertThat(refused.allowed()).isFalse();
    assertThat(refused.optionId()).isEqualTo("keep-planning");
    assertThat(refused.message()).isEqualTo(PermissionBroker.STAGED_PLAN).contains("report_plan");
    assertThat(broker.auto(ask(ToolKind.EDIT, "src/app.js")).orElseThrow().allowed())
        .as("Plan only still refuses edits of its own").isFalse();

    broker.stagedPlanning(false);
    assertThat(broker.auto(plan)).as("once the plan is through, a plan asks the person again").isEmpty();
  }

  @Test
  void aReadOrSearchThatNamesNoPathIsAskedUnlessItIsASearchOfTheWholeWorktree() {
    for (Mode mode : List.of(Mode.PLAN, Mode.EDIT)) {
      assertThat(auto(mode, ask(ToolKind.READ))).as(mode + ": a read without paths").isEmpty();
      assertThat(auto(mode, ask(ToolKind.SEARCH))).as(mode + ": a search without paths").isEmpty();
      assertThat(auto(mode, ask(ToolKind.READ, outside.resolve("secrets.env").toString()))).as(mode
          + ": a path the agent's raw input named").isEmpty();
      assertThat(auto(mode, wholeWorktree(ToolKind.SEARCH))).as(mode + ": Claude's Grep without a path")
          .contains(PermissionDecision.allow("allow"));
    }
    assertThat(auto(Mode.ASK, wholeWorktree(ToolKind.SEARCH))).isEmpty();
  }

  @Test
  void askMeAsksForEverything() {
    for (ToolKind kind : ToolKind.values()) {
      assertThat(auto(Mode.ASK, ask(kind, "app.js"))).as(kind.name()).isEmpty();
    }
  }

  @Test
  void editIsFreeInsideTheWorktreeAndAsksForTheRest() {
    assertThat(auto(Mode.EDIT, ask(ToolKind.EDIT, "app.js", "src/new.js"))).contains(PermissionDecision.allow("allow"));
    assertThat(auto(Mode.EDIT, ask(ToolKind.DELETE, "app.js"))).contains(PermissionDecision.allow("allow"));
    assertThat(auto(Mode.EDIT, ask(ToolKind.READ, attached.resolve("spec.md").toString())))
        .contains(PermissionDecision.allow("allow"));
    assertThat(auto(Mode.EDIT, ask(ToolKind.EDIT, "app.js", outside.resolve("x").toString())))
        .as("one path outside").isEmpty();
    assertThat(auto(Mode.EDIT, ask(ToolKind.EDIT))).as("no path named").isEmpty();
    assertThat(auto(Mode.EDIT, ask(ToolKind.EDIT, ".git"))).isEmpty();
    assertThat(auto(Mode.EDIT, ask(ToolKind.EXECUTE))).as("a command the sandbox did not take").isEmpty();
    assertThat(auto(Mode.EDIT, ask(ToolKind.MCP))).isEmpty();
    assertThat(auto(Mode.EDIT, ask(ToolKind.READ, outside.resolve("secrets.env").toString()))).isEmpty();
  }

  @Test
  void theScratchpadIsDecidedAsTheWorktree() throws Exception {
    Path scratch = Files.createDirectories(dir.toRealPath().resolve("tmp/gaterook-501/dr_1"));
    Files.createSymbolicLink(scratch.resolve("escape"), outside);
    paths = new PathPolicy(worktree, List.of(attached), List.of(worktree), scratch);
    String notes = scratch.resolve("notes/plan.md").toString();
    assertThat(paths.scratch()).isEqualTo(scratch);
    assertThat(paths.place(notes)).isEqualTo(Place.WORKTREE);
    assertThat(paths.place(scratch.resolve(".git/config").toString())).as("not a repository").isEqualTo(Place.WORKTREE);
    assertThat(paths.place(scratch.resolve("escape/secrets.env").toString())).as("a link out").isEqualTo(Place.OUTSIDE);
    assertThat(paths.place(scratch + "-other/x")).as("a sibling sharing the prefix").isEqualTo(Place.OUTSIDE);
    assertThat(auto(Mode.EDIT, ask(ToolKind.EDIT, notes))).contains(PermissionDecision.allow("allow"));
    assertThat(auto(Mode.PLAN, ask(ToolKind.READ, notes))).contains(PermissionDecision.allow("allow"));
    assertThat(auto(Mode.PLAN, ask(ToolKind.EDIT, notes)).orElseThrow().allowed()).isFalse();
    assertThat(auto(Mode.ASK, ask(ToolKind.EDIT, notes))).isEmpty();
  }

  @Test
  void attachedFoldersAreReadOnly() {
    assertThat(auto(Mode.EDIT, ask(ToolKind.EDIT, attached.resolve("spec.md").toString()))).hasValueSatisfying(d -> {
      assertThat(d.allowed()).isFalse();
      assertThat(d.message()).contains("read only");
    });
    assertThat(auto(Mode.EDIT, ask(ToolKind.MOVE, "app.js", attached.resolve("moved.js").toString())).orElseThrow()
        .allowed()).isFalse();
  }

  @Test
  void aSymlinkOutOfTheWorktreeIsOutside() throws Exception {
    Files.createSymbolicLink(worktree.resolve("config"), outside);

    assertThat(auto(Mode.EDIT, ask(ToolKind.EDIT, "config/secrets.env"))).isEmpty();
    assertThat(auto(Mode.PLAN, ask(ToolKind.READ, "config/secrets.env"))).isEmpty();
  }

  @Test
  void anInterruptionDuringRegistrationLeavesNoStalePermissionToApprove() {
    PermissionBroker broker = new PermissionBroker(Mode.ASK, paths);
    long generation = broker.waitGeneration();
    broker.endAll("The person interrupted the turn.");
    var answer = broker.await("comment-1", ask(ToolKind.MCP), generation,
        () -> { throw new AssertionError("A withdrawn request was announced."); });
    assertThat(answer.decision().allowed()).isFalse();
    assertThat(broker.anyWaiting()).isFalse();
  }

  @Test
  void bypassAllowsEverythingButNeverPicksAnAlwaysOption() {
    for (ToolKind kind : ToolKind.values()) {
      assertThat(auto(Mode.BYPASS, ask(kind, outside.resolve("x").toString()))).as(kind.name())
          .contains(PermissionDecision.allow("allow"));
    }
    PermissionAsk onlyAlways = new PermissionAsk("t", ToolKind.EDIT, "t", null, List.of("app.js"),
        List.of(new PermissionOption("always", "Always", Kind.ALLOW_ALWAYS),
            new PermissionOption("never", "Never", Kind.REJECT_ALWAYS)));
    assertThat(auto(Mode.BYPASS, onlyAlways)).as("left to the person").isEmpty();
    assertThat(auto(Mode.EDIT, onlyAlways)).isEmpty();
    assertThat(auto(Mode.PLAN, new PermissionAsk("t", ToolKind.EDIT, "t", null, List.of("app.js"),
        onlyAlways.options()))).isEmpty();
  }

  @Test
  void aModeChangeAppliesToTheNextRequest() {
    PermissionBroker broker = new PermissionBroker(Mode.ASK, paths);
    assertThat(broker.auto(ask(ToolKind.EDIT, "app.js"))).isEmpty();
    broker.mode(Mode.EDIT);
    assertThat(broker.auto(ask(ToolKind.EDIT, "app.js"))).isPresent();
  }

  // ── The person's answers ────────────────────────────────────────────────────────────────────────────────────

  @Test
  void thePersonAnswersOnceWithAnOfferedOption() throws Exception {
    PermissionBroker broker = new PermissionBroker(Mode.ASK, paths);
    CompletableFuture<PermissionBroker.Answer> waited = CompletableFuture.supplyAsync(
        () -> broker.await("ask-1", ask(ToolKind.EXECUTE)));
    awaitWaiting(broker, "ask-1");

    assertThatThrownBy(() -> broker.answer("ask-1", "rm -rf /")).isInstanceOfSatisfying(ProblemException.class,
        e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.UNPROCESSABLE));
    assertThatThrownBy(() -> broker.answer("ask-9", "allow")).isInstanceOfSatisfying(ProblemException.class,
        e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.NOT_FOUND));
    broker.answer("ask-1", "deny");

    PermissionBroker.Answer answer = waited.get(5, TimeUnit.SECONDS);
    assertThat(answer.byPerson()).isTrue();
    assertThat(answer.decision().allowed()).isFalse();
    assertThat(answer.decision().optionId()).isEqualTo("deny");
    assertThatThrownBy(() -> broker.answer("ask-1", "allow")).as("a stale answer")
        .isInstanceOfSatisfying(ProblemException.class,
            e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.CONFLICT));
  }

  @Test
  void aRefusalTakesThePersonsNoteToTheAgentAndOnlyARefusalDoes() throws Exception {
    PermissionBroker broker = new PermissionBroker(Mode.PLAN, paths);
    PermissionAsk plan = new PermissionAsk("toolu_p", ToolKind.SWITCH_MODE, "Plan", null, List.of(), List.of(
        new PermissionOption("approve-edit", "Approve, edit in its worktree", Kind.ALLOW_ONCE, Mode.EDIT),
        new PermissionOption("keep-planning", "Keep planning", Kind.REJECT_ONCE)));
    CompletableFuture<PermissionBroker.Answer> waited = CompletableFuture.supplyAsync(
        () -> broker.await("perm-1", plan));
    awaitWaiting(broker, "perm-1");
    List<PermissionOption> chosen = new java.util.concurrent.CopyOnWriteArrayList<>();

    assertThatThrownBy(() -> broker.answer("perm-1", "approve-edit", "and add tests", chosen::add))
        .as("a note with an allow").isInstanceOfSatisfying(ProblemException.class,
            e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.UNPROCESSABLE));
    assertThat(chosen).as("nothing runs for an answer that isn't taken").isEmpty();
    assertThat(broker.waiting("perm-1")).isTrue();
    broker.answer("perm-1", "keep-planning", "Split the migration first", chosen::add);

    PermissionBroker.Answer answer = waited.get(5, TimeUnit.SECONDS);
    assertThat(answer.decision().allowed()).isFalse();
    assertThat(answer.decision().message()).isEqualTo("The person refused this and wrote: Split the migration first");
    assertThat(answer.note()).isEqualTo("Split the migration first");
    assertThat(answer.optionLabel()).isEqualTo("Keep planning");
    assertThat(chosen).extracting(PermissionOption::id).containsExactly("keep-planning");
  }

  @Test
  void whatAnAnswerDoesRunsOnlyForTheAnswerThatWinsAndAFailureRefusesTheAgent() throws Exception {
    PermissionBroker broker = new PermissionBroker(Mode.PLAN, paths);
    PermissionAsk plan = new PermissionAsk("toolu_p", ToolKind.SWITCH_MODE, "Plan", null, List.of(), List.of(
        new PermissionOption("approve-edit", "Approve, edit in its worktree", Kind.ALLOW_ONCE, Mode.EDIT),
        new PermissionOption("keep-planning", "Keep planning", Kind.REJECT_ONCE)));
    List<Mode> switched = new java.util.concurrent.CopyOnWriteArrayList<>();
    CompletableFuture<PermissionBroker.Answer> first = CompletableFuture.supplyAsync(() -> broker.await("p-1", plan));
    awaitWaiting(broker, "p-1");

    broker.answer("p-1", "approve-edit", null, o -> switched.add(o.mode()));
    assertThatThrownBy(() -> broker.answer("p-1", "approve-edit", null, o -> switched.add(o.mode())))
        .isInstanceOfSatisfying(ProblemException.class,
            e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.CONFLICT));
    assertThat(first.get(5, TimeUnit.SECONDS).decision().allowed()).isTrue();
    assertThat(switched).as("the late answer switches nothing").containsExactly(Mode.EDIT);

    CompletableFuture<PermissionBroker.Answer> second = CompletableFuture.supplyAsync(() -> broker.await("p-2", plan));
    awaitWaiting(broker, "p-2");
    assertThatThrownBy(() -> broker.answer("p-2", "approve-edit", null, o -> {
      throw ProblemException.conflict("Can't change now", "This agent can't take that change now.");
    })).isInstanceOfSatisfying(ProblemException.class,
        e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.CONFLICT));
    PermissionBroker.Answer refused = second.get(5, TimeUnit.SECONDS);
    assertThat(refused.decision().allowed()).as("the agent doesn't go on as if the mode had changed").isFalse();
    assertThat(refused.byPerson()).isFalse();
    assertThat(broker.waiting("p-2")).isFalse();
  }

  @Test
  void anEndedRequestIsRefusedAndALateAnswerIsAConflict() throws Exception {
    PermissionBroker broker = new PermissionBroker(Mode.ASK, paths);
    CompletableFuture<PermissionBroker.Answer> waited = CompletableFuture.supplyAsync(
        () -> broker.await("ask-1", ask(ToolKind.EDIT, "app.js")));
    awaitWaiting(broker, "ask-1");

    broker.endAll("The run stopped.");

    PermissionBroker.Answer answer = waited.get(5, TimeUnit.SECONDS);
    assertThat(answer.byPerson()).isFalse();
    assertThat(answer.decision()).isEqualTo(PermissionDecision.deny("deny", "The run stopped."));
    assertThat(broker.anyWaiting()).isFalse();
    assertThatThrownBy(() -> broker.answer("ask-1", "allow")).isInstanceOfSatisfying(ProblemException.class,
        e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.CONFLICT));
  }

  @Test
  void aWithdrawnRequestEndsWhenItsWaitIsInterrupted() throws Exception {
    PermissionBroker broker = new PermissionBroker(Mode.ASK, paths);
    CompletableFuture<PermissionBroker.Answer> waited = new CompletableFuture<>();
    Thread t = Thread.ofVirtual().start(() -> waited.complete(broker.await("ask-1", ask(ToolKind.EXECUTE))));
    awaitWaiting(broker, "ask-1");

    t.interrupt();

    assertThat(waited.get(5, TimeUnit.SECONDS).decision().allowed()).isFalse();
    assertThatThrownBy(() -> broker.answer("ask-1", "allow")).isInstanceOf(ProblemException.class);
  }

  private static void awaitWaiting(PermissionBroker broker, String id) throws InterruptedException {
    for (int i = 0; i < 200 && !broker.waiting(id); i++) {
      Thread.sleep(10);
    }
    assertThat(broker.waiting(id)).isTrue();
  }
}
