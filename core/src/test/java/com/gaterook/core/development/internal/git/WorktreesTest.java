package com.gaterook.core.development.internal.git;

import static com.gaterook.core.development.internal.git.TestRepos.commit;
import static com.gaterook.core.development.internal.git.TestRepos.git;
import static com.gaterook.core.development.internal.git.TestRepos.head;
import static com.gaterook.core.development.internal.git.TestRepos.init;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.BranchTip;
import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.development.internal.run.RunWorkspace;
import com.gaterook.core.development.internal.tracker.TrackerScopes.Folder;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

/** Worktrees in real repositories: where they go, the branch, origin, the exclude file, collisions and removal. */
@DisabledOnOs(OS.WINDOWS)
class WorktreesTest {

  @TempDir
  Path dir;

  private static final String BRANCH = "gaterook/pay-311-a4k7";
  private Path project;
  private final Worktrees worktrees = new Worktrees(TestRepos.GIT);

  @BeforeEach
  void repo() throws Exception {
    project = init(dir.resolve("shop")).toRealPath();
  }

  @Test
  void creatingATaskCheckoutDoesNotExecuteAProjectHook() throws Exception {
    Path hook = project.resolve(".git/hooks/post-checkout");
    Files.writeString(hook, "#!/bin/sh\ntouch hook-ran\n");
    assertThat(hook.toFile().setExecutable(true)).isTrue();
    Worktrees.Created task = worktrees.create(project, "main", BRANCH);
    assertThat(task.worktree().resolve("hook-ran")).doesNotExist();
    assertThat(project.resolve("hook-ran")).doesNotExist();
  }

  @Test
  void refusesRedirectedReflogsAndProjectCommonDirectoryBeforeCreatingARef() throws Exception {
    Path outside = Files.createDirectory(dir.resolve("external-log"));
    Files.createSymbolicLink(project.resolve(".git/logs/refs/heads/gaterook"), outside);
    assertThatThrownBy(() -> worktrees.create(project, "main", BRANCH)).isInstanceOf(GitException.class)
        .hasMessageContaining("symbolic link");
    assertThat(outside).isEmptyDirectory();
    assertThat(git(project, "branch", "--list", BRANCH)).isEmpty();

    Path other = init(dir.resolve("other"));
    Files.writeString(project.resolve(".git/commondir"), other.resolve(".git").toString());
    assertThatThrownBy(() -> worktrees.create(project, "main", BRANCH)).isInstanceOf(GitException.class);
    assertThat(git(other, "branch", "--list", BRANCH)).isEmpty();
  }

  @Test
  void aWorktreeIsMadeUnderDotWorktreesOnItsOwnBranchFromTheLocalBaseWithoutOrigin() throws Exception {
    Worktrees.Created c = worktrees.create(project, "main", BRANCH);

    assertThat(c.worktree()).isEqualTo(project.resolve(".worktrees/pay-311-a4k7"));
    assertThat(c.branch()).isEqualTo(BRANCH);
    assertThat(c.baseSha()).isEqualTo(head(project));
    assertThat(git(c.worktree(), "symbolic-ref", "--short", "HEAD")).isEqualTo(BRANCH);
    assertThat(c.warnings()).isEmpty();
    assertThat(TestRepos.GIT.run(c.worktree(), "config", "branch." + BRANCH + ".merge").ok())
        .as("the run's branch tracks nothing").isFalse();
    assertThat(Files.readString(project.resolve(".git/info/exclude"))).contains(".worktrees/");
    assertThat(git(project, "status", "--porcelain")).as("the worktrees are not untracked files").isEmpty();
    assertThat(Files.exists(project.resolve(".gitignore"))).isFalse();
  }

  @Test
  void onlyTheCheckedOutTaskBranchesExplicitContainedLocalUpstreamIsAnAppliedBase() throws Exception {
    Path tree = worktrees.create(project, "main", BRANCH).worktree();
    git(project, "branch", "develop");
    assertThat(worktrees.appliedLocalUpstream(tree, BRANCH)).isNull();
    git(tree, "branch", "--set-upstream-to=develop");
    assertThat(worktrees.appliedLocalUpstream(tree, BRANCH))
        .isEqualTo(new BranchTip("develop", head(tree)));

    String future = git(project, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "New develop");
    git(project, "update-ref", "refs/heads/develop", future);
    assertThat(worktrees.appliedLocalUpstream(tree, BRANCH)).isNull();
    git(tree, "merge", "--ff-only", "develop");
    assertThat(worktrees.appliedLocalUpstream(tree, BRANCH).sha()).isEqualTo(future);
    git(tree, "switch", "--detach");
    assertThat(worktrees.appliedLocalUpstream(tree, BRANCH)).isNull();
    git(tree, "switch", BRANCH);
    git(project, "remote", "add", "origin", project.toString());
    git(project, "update-ref", "refs/remotes/origin/develop", future);
    git(tree, "branch", "--set-upstream-to=origin/develop");
    assertThat(worktrees.appliedLocalUpstream(tree, BRANCH)).isNull();
  }

  @Test
  void explicitWorktreeRefsOverrideUpstreamsOnlyForTheirOwnCheckoutAndVerifyRealHistory() throws Exception {
    Path tree = worktrees.create(project, "main", BRANCH).worktree();
    Path sibling = worktrees.create(project, "main", "gaterook/pay-312-r3v1").worktree();
    git(project, "branch", "develop");
    git(tree, "branch", "--set-upstream-to=main");
    git(tree, "symbolic-ref", Worktrees.BASE_REF, "refs/heads/develop");
    assertThat(worktrees.appliedLocalUpstream(tree, BRANCH)).isEqualTo(new BranchTip("develop", head(tree)));
    assertThat(worktrees.appliedLocalUpstream(sibling, "gaterook/pay-312-r3v1")).isNull();

    String future = git(project, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Future");
    git(project, "update-ref", "refs/heads/develop", future);
    assertThat(worktrees.appliedLocalUpstream(tree, BRANCH)).isNull();
    String unrelated = git(project, "commit-tree", "HEAD^{tree}", "-m", "Unrelated");
    git(project, "update-ref", "refs/heads/develop", unrelated);
    Path graft = project.resolve(".git/info/grafts");
    Files.writeString(graft, head(tree) + " " + unrelated + "\n");
    try {
      assertThat(worktrees.appliedLocalUpstream(tree, BRANCH)).isNull();
    } finally {
      Files.delete(graft);
    }
    git(tree, "symbolic-ref", Worktrees.BASE_REF, "refs/heads/main");
    assertThat(worktrees.appliedLocalUpstream(tree, BRANCH)).isEqualTo(new BranchTip("main", head(tree)));
    git(tree, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
    for (String invalid : List.of("refs/heads/alias", "refs/heads/missing", "refs/remotes/origin/main", "refs/heads/" + BRANCH)) {
      git(tree, "symbolic-ref", Worktrees.BASE_REF, invalid);
      assertThat(worktrees.appliedLocalUpstream(tree, BRANCH)).as(invalid).isNull();
    }
    git(tree, "update-ref", "--no-deref", Worktrees.BASE_REF, head(tree));
    assertThat(worktrees.appliedLocalUpstream(tree, BRANCH)).isNull();
    git(tree, "update-ref", "-d", Worktrees.BASE_REF);
    assertThat(worktrees.appliedLocalUpstream(tree, BRANCH)).isEqualTo(new BranchTip("main", head(tree)));
  }

  @Test
  void takenNamesGetASuffixAndTheExcludeLineIsWrittenOnce() throws Exception {
    String proposal = Worktrees.suggestBranch("PAY-311");
    String name = proposal.substring("gaterook/".length());
    assertThat(name).matches("pay-311-[a-z0-9]{4}");
    // A branch on its own and a folder on its own are both occupied.
    git(project, "branch", proposal);
    List<Folder> single = List.of(new Folder(project.toString(), "main"));
    var afterBranch = RunWorkspace.create(worktrees, single, proposal).repositories().getFirst();
    assertThat(afterBranch.branch()).matches("gaterook/pay-311-[a-z0-9]{4}").isNotEqualTo(proposal);
    assertThat(afterBranch.branch()).isEqualTo("gaterook/" + Path.of(afterBranch.worktree()).getFileName());
    git(project, "branch", "-d", proposal);
    Path occupied = Files.createDirectory(project.resolve(".worktrees").resolve(name));
    var afterFolder = RunWorkspace.create(worktrees, single, proposal).repositories().getFirst();
    assertThat(afterFolder.branch()).matches("gaterook/pay-311-[a-z0-9]{4}").isNotIn(proposal, afterBranch.branch());
    assertThat(afterFolder.branch()).isEqualTo("gaterook/" + Path.of(afterFolder.worktree()).getFileName());
    assertThat(occupied).isEmptyDirectory();
    var custom = RunWorkspace.create(worktrees, single, proposal, "feature/refund").repositories().getFirst();
    assertThat(custom.branch()).isEqualTo("feature/refund");
    assertThat(Path.of(custom.worktree())).isNotEqualTo(occupied).isDirectory();
    assertThat(Files.readString(project.resolve(".git/info/exclude")).split("\\.worktrees/", -1)).hasSize(2);
  }

  @Test
  void theLocalBaseIsTakenAsItStandsAndOriginOnlyForABranchMissingHere() throws Exception {
    Path origin = dir.resolve("origin.git");
    git(dir, "clone", "-q", "--bare", project.toString(), origin.toString());
    Path other = dir.resolve("other");
    git(dir, "clone", "-q", origin.toString(), other.toString());
    commit(other, "new.txt", "x\n", "on origin only");
    git(other, "push", "-q", "origin", "main", "main:release");
    git(project, "remote", "add", "origin", origin.toString());

    Worktrees.Created local = worktrees.create(project, "main", "gaterook/web-7-a4k7");
    assertThat(local.baseSha()).as("origin's newer main is not taken").isEqualTo(head(project));
    assertThat(local.warnings()).isEmpty();
    assertThat(Files.exists(local.worktree().resolve("new.txt"))).isFalse();

    Worktrees.Created fetched = worktrees.create(project, "release", "gaterook/web-8-a4k7");
    assertThat(fetched.baseSha()).isEqualTo(head(other));
    assertThat(fetched.warnings()).isEmpty();

    git(project, "remote", "set-url", "origin", dir.resolve("gone.git").toString());
    Worktrees.Created stale = worktrees.create(project, "release", "gaterook/web-9-a4k7");
    assertThat(stale.baseSha()).isEqualTo(head(other));
    assertThat(stale.warnings()).singleElement().asString().contains("could not fetch release");
    assertThatThrownBy(() -> worktrees.create(project, "nowhere", "gaterook/web-10-a4k7"))
        .hasMessageContaining("no branch nowhere");
  }

  @Test
  void claudeCodesEmptyStagingFolderAtTheWorkspaceRootIsNoLooseFile() throws Exception {
    Path frontend = init(project.resolveSibling("web"));
    var members = RunWorkspace.create(worktrees, List.of(new Folder(project.toString(), "main"),
        new Folder(frontend.toString(), "main")), Worktrees.suggestBranch("PAY-314")).repositories();
    Path workspace = RunWorkspace.workingDirectory(members);
    Path staging = Files.createDirectories(workspace.resolve(".claude/.cc-writes"));
    RunWorkspace.checkLayout(members, RunWorkspace.Scope.ENTIRE_WORKSPACE);

    Path file = Files.writeString(staging.resolve("settings.local.json.tmp.0a1b2c3d"), "{}");
    assertThatThrownBy(() -> RunWorkspace.checkLayout(members, RunWorkspace.Scope.ENTIRE_WORKSPACE))
        .hasMessageContaining("outside its repository folders");
    assertThatThrownBy(() -> RunWorkspace.remove(worktrees, members, workspace)).isInstanceOf(GitException.class);
    assertThat(file).exists();
    Files.delete(file);
    Path link = Files.createSymbolicLink(staging.resolve("link"), project);
    assertThatThrownBy(() -> RunWorkspace.checkLayout(members, RunWorkspace.Scope.ENTIRE_WORKSPACE))
        .hasMessageContaining("outside its repository folders");
    Files.delete(link);

    RunWorkspace.remove(worktrees, members, workspace);
    assertThat(workspace).doesNotExist();
    assertThat(project.resolve(".git")).exists();
  }

  /**
   * GR-53: Claude Code takes its scheduler lock in its working folder, the workspace root, when the agent schedules a
   * wake-up or a task, and deletes it only when it exits; until then every message to the run was refused.
   */
  @Test
  void claudeCodesSchedulerLockAtTheWorkspaceRootIsNoLooseFile() throws Exception {
    Path frontend = init(project.resolveSibling("web"));
    var members = RunWorkspace.create(worktrees, List.of(new Folder(project.toString(), "main"),
        new Folder(frontend.toString(), "main")), Worktrees.suggestBranch("PAY-315")).repositories();
    Path workspace = RunWorkspace.workingDirectory(members);
    Path claude = Files.createDirectories(workspace.resolve(".claude"));
    Path lock = Files.writeString(claude.resolve("scheduled_tasks.lock"), "{\"sessionId\":\"946e5ca2-b905-4eb6-8287-"
        + "8eea55c2823e\",\"pid\":4242,\"acquiredAt\":1765483695979}");
    Files.createDirectories(claude.resolve(".cc-writes"));
    RunWorkspace.checkLayout(members, RunWorkspace.Scope.ENTIRE_WORKSPACE);

    // Only that file where Claude Code keeps it: a file beside it, the name elsewhere or a link is loose.
    Path settings = Files.writeString(claude.resolve("settings.json"), "{}");
    assertThatThrownBy(() -> RunWorkspace.checkLayout(members, RunWorkspace.Scope.ENTIRE_WORKSPACE))
        .hasMessage("The workspace " + workspace + " contains files outside its repository folders: "
            + Path.of(".claude", "settings.json") + ". Move those files into a repository or out of the workspace "
            + "before continuing.");
    Files.delete(settings);
    for (Path elsewhere : List.of(workspace.resolve("scheduled_tasks.lock"),
        claude.resolve(".cc-writes").resolve("scheduled_tasks.lock"))) {
      Files.writeString(elsewhere, "{}");
      assertThatThrownBy(() -> RunWorkspace.checkLayout(members, RunWorkspace.Scope.ENTIRE_WORKSPACE))
          .hasMessageContaining("outside its repository folders: " + workspace.relativize(elsewhere) + ".");
      Files.delete(elsewhere);
    }
    Files.delete(lock);
    Files.createSymbolicLink(lock, project.resolve(".git"));
    assertThatThrownBy(() -> RunWorkspace.checkLayout(members, RunWorkspace.Scope.ENTIRE_WORKSPACE))
        .hasMessageContaining("outside its repository folders: " + workspace.relativize(lock) + ".");
    assertThatThrownBy(() -> RunWorkspace.remove(worktrees, members, workspace)).isInstanceOf(GitException.class);
    assertThat(project.resolve(".git")).isDirectory();
    Files.delete(lock);
    // A .claude that is a link is no folder of the workspace, whatever it holds, and a discard doesn't follow it.
    Path outside = Files.createDirectories(dir.resolve("outside"));
    Path outsideLock = Files.writeString(outside.resolve("scheduled_tasks.lock"), "{}");
    Files.delete(claude.resolve(".cc-writes"));
    Files.delete(claude);
    Files.createSymbolicLink(claude, outside);
    assertThatThrownBy(() -> RunWorkspace.checkLayout(members, RunWorkspace.Scope.ENTIRE_WORKSPACE))
        .hasMessageContaining("outside its repository folders: .claude.");
    assertThatThrownBy(() -> RunWorkspace.remove(worktrees, members, workspace)).isInstanceOf(GitException.class);
    assertThat(outsideLock).exists();
    Files.delete(claude);
    Files.createDirectory(claude);

    // A lock the stopped program left behind goes with the workspace, as its empty folders do.
    Files.writeString(lock, "{}");
    RunWorkspace.remove(worktrees, members, workspace);
    assertThat(workspace).doesNotExist();
    assertThat(project.resolve(".git")).exists();
  }

  @Test
  void aRefusedWorkspaceNamesItsLooseFilesReadablyAndAtMostThree() throws Exception {
    Path frontend = init(project.resolveSibling("web"));
    var members = RunWorkspace.create(worktrees, List.of(new Folder(project.toString(), "main"),
        new Folder(frontend.toString(), "main")), Worktrees.suggestBranch("PAY-316")).repositories();
    Path workspace = RunWorkspace.workingDirectory(members);
    Files.writeString(workspace.resolve("a.txt"), "a");
    Files.writeString(workspace.resolve("b\u202Etxt\u2028.md"), "b");
    assertThatThrownBy(() -> RunWorkspace.checkLayout(members, RunWorkspace.Scope.ENTIRE_WORKSPACE))
        .hasMessageContaining("outside its repository folders: a.txt, b\uFFFDtxt\uFFFD.md. Move those files");
    Files.writeString(Files.createDirectories(workspace.resolve("c")).resolve("c.txt"), "c");
    Files.writeString(workspace.resolve("d.txt"), "d");
    assertThatThrownBy(() -> RunWorkspace.checkLayout(members, RunWorkspace.Scope.ENTIRE_WORKSPACE))
        .hasMessageContaining("outside its repository folders: a.txt, b\uFFFDtxt\uFFFD.md, " + Path.of("c", "c.txt")
            + " and more. Move those files");
    assertThatThrownBy(() -> RunWorkspace.remove(worktrees, members, workspace)).isInstanceOf(GitException.class);
    assertThat(workspace.resolve("d.txt")).hasContent("d");
  }

  @Test
  void aLocalBaseAheadOfOriginKeepsItsUnpublishedCommitsOutOfTheTaskDiff() throws Exception {
    Path origin = dir.resolve("origin.git");
    git(dir, "clone", "-q", "--bare", project.toString(), origin.toString());
    git(project, "remote", "add", "origin", origin.toString());
    commit(project, "local.txt", "local change\n", "local feature");

    Worktrees.Created created = worktrees.create(project, "main", BRANCH);

    assertThat(created.warnings()).isEmpty();
    assertThat(created.baseSha()).isEqualTo(head(project)).isEqualTo(head(created.worktree()));
    assertThat(Files.readString(created.worktree().resolve("local.txt"))).isEqualTo("local change\n");
    assertThat(TestRepos.GIT.run(project, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/main").ok())
        .as("a local base is not fetched").isFalse();
  }

  @Test
  void theDefaultBranchIsTheOneTheBranchListProposes() throws Exception {
    git(project, "checkout", "-q", "-b", "feature/refunds");
    assertThat(worktrees.defaultBranch(project)).as("main beats the branch checked out").isEqualTo("main");
    git(project, "branch", "develop");
    assertThat(worktrees.defaultBranch(project)).isEqualTo("develop")
        .isEqualTo(worktrees.branches(project).defaultBranch());
  }

  @Test
  void reviewOnlyOffersExistingOriginBranchesForTheReportedPreview() throws Exception {
    git(project, "update-ref", "refs/remotes/origin/master", "HEAD");
    git(project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
    git(project, "update-ref", "refs/remotes/origin/demo", "HEAD");
    git(project, "branch", "local-only");
    git(project, "update-ref", "refs/remotes/another/stage", "HEAD");
    git(project, "symbolic-ref", "refs/remotes/origin/alias", "refs/remotes/origin/demo");
    git(project, "update-ref", "refs/remotes/origin/task", "HEAD");
    git(project, "update-ref", "refs/remotes/origin/release/next", "HEAD");
    assertThat(worktrees.reviewBranches(project, "task"))
        .containsOnlyKeys("master").containsEntry("master", head(project));
  }

  @Test
  void pullRequestReviewUsesOnlyDirectMainOrMasterAndPrefersAnEligibleOriginHead() throws Exception {
    String prefix = "refs/remotes/origin/";
    git(project, "update-ref", prefix + "develop", "HEAD");
    git(project, "update-ref", prefix + "main/next", "HEAD");
    git(project, "symbolic-ref", prefix + "HEAD", prefix + "develop");
    assertThat(worktrees.reviewBranches(project, "task")).isEmpty();
    git(project, "update-ref", prefix + "master", "HEAD");
    assertThat(worktrees.reviewBranches(project, "task")).containsOnlyKeys("master");
    git(project, "update-ref", "-d", prefix + "main/next");
    git(project, "update-ref", prefix + "main", "HEAD");
    assertThat(worktrees.reviewBranches(project, "task")).containsOnlyKeys("main");
    git(project, "symbolic-ref", prefix + "HEAD", prefix + "master");
    assertThat(worktrees.reviewBranches(project, "task")).containsOnlyKeys("master");
    assertThat(worktrees.reviewBranches(project, "master")).containsOnlyKeys("main");
    git(project, "symbolic-ref", prefix + "HEAD", prefix + "main");
    assertThat(worktrees.reviewBranches(project, "task")).containsOnlyKeys("main");
    git(project, "symbolic-ref", "--delete", prefix + "HEAD");
    assertThat(worktrees.reviewBranches(project, "task")).containsOnlyKeys("main");
    git(project, "symbolic-ref", prefix + "HEAD", prefix + "master");
    git(project, "update-ref", "-d", prefix + "master");
    assertThat(worktrees.reviewBranches(project, "task")).containsOnlyKeys("main");
    git(project, "symbolic-ref", prefix + "main", prefix + "develop");
    assertThat(worktrees.reviewBranches(project, "task")).isEmpty();
  }

  @Test
  void mergeReviewOffersDirectLocalTipsEvenWhenOriginIsMissingOrDiverges() throws Exception {
    Worktrees.Created task = worktrees.create(project, "main", BRANCH);
    git(project, "branch", "release/next");
    git(project, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
    assertThat(worktrees.localReviewBranches(task.worktree(), BRANCH)).containsOnlyKeys("main", "release/next");

    git(project, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(project, "update-ref", "refs/remotes/origin/remote-only", "HEAD");
    commit(project, "local.txt", "local change\n", "advance local main");
    assertThat(worktrees.localReviewBranches(task.worktree(), BRANCH))
        .containsOnlyKeys("main", "release/next")
        .containsEntry("main", head(project)).containsEntry("release/next", task.baseSha());
    assertThat(worktrees.reviewBranches(task.worktree(), BRANCH))
        .containsOnlyKeys("main").containsEntry("main", task.baseSha());
  }

  @Test
  void reviewOrdersUnprefixedTargetsFirstThenEachGroupByTipCommitterDateAndName() throws Exception {
    String early = "2001-01-01T00:00:00Z";
    String late = "2002-01-01T00:00:00Z";
    String old = commitWithDates(early, late);
    String recent = commitWithDates(late, early);
    for (String prefix : List.of("refs/heads/", "refs/remotes/origin/")) {
      git(project, "update-ref", prefix + "100", old);
      git(project, "update-ref", prefix + "develop", recent);
      git(project, "update-ref", prefix + "feature/a", old);
      git(project, "update-ref", prefix + "feature/b", old);
      git(project, "update-ref", prefix + "feature/z", recent);
    }
    var targets = worktrees.localReviewBranches(project, "main");
    assertThat(targets.keySet()).containsExactly("develop", "100", "feature/z", "feature/a", "feature/b");
    assertThat(targets).containsEntry("100", old).containsEntry("feature/z", recent);
    assertThat(worktrees.reviewBranches(project, "main")).isEmpty();
  }

  private String commitWithDates(String committed, String authored) throws GitException {
    var result = TestRepos.GIT.run(project, GitRunner.TIMEOUT,
        Map.of("GIT_COMMITTER_DATE", committed, "GIT_AUTHOR_DATE", authored),
        "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit-tree", "HEAD^{tree}", "-m", "Branch tip");
    assertThat(result.ok()).as(result.err()).isTrue();
    return result.line();
  }

  @Test
  void branchChoicesProposeDevelopThenOriginsDefaultThenMainOrMasterAndIncludeOnlyDirectLocalAndOriginBranches()
      throws Exception {
    git(project, "checkout", "-q", "-b", "work/refunds");
    git(project, "update-ref", "refs/remotes/origin/develop", "HEAD");
    git(project, "update-ref", "refs/remotes/origin/trunk", "HEAD");
    git(project, "update-ref", "refs/remotes/origin/release/2.1", "HEAD");
    git(project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    git(project, "update-ref", "refs/remotes/other/unrelated", "HEAD");

    var choices = worktrees.branches(project);
    assertThat(choices.branches()).containsExactly("develop", "trunk", "main", "release/2.1", "work/refunds");
    assertThat(choices.defaultBranch()).as("git-flow's develop, on origin only").isEqualTo("develop");
    git(project, "update-ref", "-d", "refs/remotes/origin/develop");
    assertThat(worktrees.branches(project).defaultBranch()).isEqualTo("trunk");
    git(project, "symbolic-ref", "-d", "refs/remotes/origin/HEAD");
    assertThat(worktrees.branches(project).defaultBranch()).isEqualTo("main");
    git(project, "branch", "-m", "main", "master");
    assertThat(worktrees.branches(project).defaultBranch()).isEqualTo("master");
    git(project, "branch", "-D", "master");
    assertThat(worktrees.branches(project).defaultBranch()).isEqualTo("work/refunds");

    Path empty = Files.createDirectory(project.resolveSibling("empty"));
    git(empty, "init", "-q", "-b", "main");
    assertThat(worktrees.branches(empty).branches()).isEmpty();
    assertThat(worktrees.branches(empty).defaultBranch()).isNull();
  }

  @Test
  void baseBranchesListEachPrimaryOnceBeforeDependencyUpdates() throws Exception {
    git(project, "branch", "master");
    git(project, "branch", "develop");
    git(project, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(project, "update-ref", "refs/remotes/origin/dependabot/npm/package", "HEAD");
    git(project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    assertThat(worktrees.branches(project).branches())
        .containsExactly("develop", "main", "master", "dependabot/npm/package");

    git(project, "branch", "-d", "develop");
    git(project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/dependabot/npm/package");
    var choices = worktrees.branches(project);
    assertThat(choices.branches()).containsExactly("main", "master", "dependabot/npm/package");
    assertThat(choices.defaultBranch()).isEqualTo("dependabot/npm/package");
  }

  @Test
  void baseBranchesRankByNewestCommitDayThenLengthThenNameWithoutChangingTheFallback() throws Exception {
    String early = "2001-01-01T10:01:00Z";
    String late = "2002-01-01T10:01:00Z";
    String old = commitWithDates(early, late);
    String recent = commitWithDates(late, early);
    String sameDay = commitWithDates("2002-01-01T10:10:00Z", early);
    git(project, "update-ref", "refs/heads/main", old);
    git(project, "update-ref", "refs/heads/a", old);
    git(project, "update-ref", "refs/heads/fix/z", old);
    git(project, "update-ref", "refs/remotes/origin/fix/z", recent);
    git(project, "update-ref", "refs/heads/fix/b", recent);
    git(project, "update-ref", "refs/remotes/origin/fix/b", old);
    git(project, "update-ref", "refs/heads/fix/long", sameDay);

    assertThat(worktrees.branches(project).branches()).containsExactly("main", "fix/b", "fix/z", "fix/long", "a");
    git(project, "checkout", "-q", "--detach");
    git(project, "branch", "-D", "main");
    var choices = worktrees.branches(project);
    assertThat(choices.branches()).containsExactly("fix/b", "fix/z", "fix/long", "a");
    assertThat(choices.defaultBranch()).isEqualTo("a");
  }

  @Test
  void baseBranchesRemainAvailableWhenOnlyTheNamesFitTheOutputLimit() throws Exception {
    String name = "feature/" + "a".repeat(215);
    git(project, "branch", name);
    Worktrees limited = new Worktrees(TestRepos.GIT.withMaxOutput(256));
    assertThat(limited.branches(project).branches()).containsExactly("main", name);
  }

  @Test
  void aFailureInALaterRepositoryRemovesOnlyTheWorktreesAndBranchesCreatedByThisStart() throws Exception {
    Path frontend = init(project.resolveSibling("web"));
    git(project, "branch", BRANCH);

    assertThatThrownBy(() -> RunWorkspace.create(worktrees, List.of(new Folder(project.toString(), "main"),
        new Folder(frontend.toString(), "missing")), BRANCH)).isInstanceOf(GitException.class)
        .hasMessageContaining("no branch missing");
    try (var files = Files.list(project.resolve(Worktrees.FOLDER))) {
      assertThat(files).isEmpty();
    }
    assertThat(git(project, "branch", "--list", "gaterook/*").strip()).isEqualTo(BRANCH);
  }

  @Test
  void linkedCheckoutsOfOneRepositoryKeepTheTaskSuffixOnSeparateBranches() throws Exception {
    Path linked = project.resolveSibling("linked");
    git(project, "worktree", "add", "-b", "feature", linked.toString(), "main");
    var created = RunWorkspace.create(worktrees, List.of(new Folder(project.toString(), "main"),
        new Folder(linked.toString(), "feature")), BRANCH);
    var members = created.repositories();
    assertThat(members.getFirst().branch()).isEqualTo(BRANCH);
    assertThat(members.getLast().branch()).isEqualTo("gaterook/pay-311-2-a4k7");
    assertThat(git(Path.of(members.getLast().worktree()), "symbolic-ref", "--short", "HEAD"))
        .isEqualTo(members.getLast().branch());
    RunWorkspace.remove(worktrees, members, RunWorkspace.workingDirectory(members));
    assertThat(git(linked, "symbolic-ref", "--short", "HEAD")).isEqualTo("feature");
    var custom = RunWorkspace.create(worktrees, List.of(new Folder(project.toString(), "main"),
        new Folder(linked.toString(), "feature")), BRANCH, "fix/refund-v2").repositories();
    assertThat(custom).extracting(r -> r.branch()).containsExactly("fix/refund-v2", "fix/refund-v2-2");
    RunWorkspace.remove(worktrees, custom, RunWorkspace.workingDirectory(custom));
  }

  @Test
  void aSwappedMemberOfASharedWorkspaceBlocksRemovalOfEveryMember() throws Exception {
    Path frontend = init(project.resolveSibling("web"));
    var created = RunWorkspace.create(worktrees, List.of(new Folder(project.toString(), "main"),
        new Folder(frontend.toString(), "main")), Worktrees.suggestBranch("PAY-312"));
    var members = created.repositories();
    Path workspace = RunWorkspace.workingDirectory(members);
    Path first = Path.of(members.getFirst().worktree());
    Path second = Path.of(members.getLast().worktree());
    Path moved = Files.move(second, project.resolveSibling("held"));
    Files.createSymbolicLink(second, moved);
    try {
      assertThatThrownBy(() -> RunWorkspace.remove(worktrees, members, workspace)).isInstanceOf(GitException.class);
      assertThat(first.resolve(".git")).exists();
      assertThat(moved.resolve(".git")).exists();
    } finally {
      Files.delete(second);
      Files.move(moved, second);
      RunWorkspace.remove(worktrees, members, workspace);
    }
    assertThat(workspace).doesNotExist();
  }

  @Test
  void aMissingMemberLeavesAnySurvivingBranchUntouchedAndAFinishedDiscardCanBeRetried() throws Exception {
    Path frontend = init(project.resolveSibling("web"));
    var members = RunWorkspace.create(worktrees, List.of(new Folder(project.toString(), "main"),
        new Folder(frontend.toString(), "main")), Worktrees.suggestBranch("PAY-313")).repositories();
    Path workspace = RunWorkspace.workingDirectory(members);
    var second = members.getLast();
    worktrees.removeIn(frontend, Path.of(second.worktree()), workspace);
    assertThatThrownBy(() -> RunWorkspace.remove(worktrees, members, workspace)).hasMessageContaining("still exists");
    assertThat(Path.of(members.getFirst().worktree()).resolve(".git")).exists();
    assertThat(worktrees.branchExists(frontend, second.branch())).isTrue();
    git(frontend, "branch", "-D", second.branch());
    RunWorkspace.remove(worktrees, members, workspace);
    RunWorkspace.remove(worktrees, members, workspace);
    assertThat(workspace).doesNotExist();
  }

  @Test
  void aMissingBaseBranchOrAnOptionLikeNameIsRefused() {
    assertThatThrownBy(() -> worktrees.create(project, "release", "gaterook/pay-1-a4k7")).isInstanceOf(GitException.class)
        .hasMessageContaining("no branch release");
    for (String bad : new String[] {"--upload-pack=x", "a..b", "-x", "a b", ".hidden", "x.lock", "a/", "a//b"}) {
      assertThat(Worktrees.validBranch(bad)).as(bad).isFalse();
      assertThatThrownBy(() -> worktrees.create(project, bad, "gaterook/pay-1-a4k7")).isInstanceOf(GitException.class);
    }
    assertThatThrownBy(() -> worktrees.create(project, "main", "../x")).isInstanceOf(GitException.class);
    assertThat(Files.exists(project.resolve(".worktrees/pay-1-a4k7"))).isFalse();
  }

  @Test
  void aSymlinkedWorktreesFolderIsRefused() throws Exception {
    Path elsewhere = Files.createDirectory(dir.resolve("elsewhere"));
    Files.createSymbolicLink(project.resolve(".worktrees"), elsewhere);

    assertThatThrownBy(() -> worktrees.create(project, "main", BRANCH)).isInstanceOf(GitException.class)
        .hasMessageContaining("is a link");
    try (var listed = Files.list(elsewhere)) {
      assertThat(listed).isEmpty();
    }
  }

  @Test
  void aWorktreesLinkTheRepositoryTracksIsRefusedBeforeAndAfterTheWorktreeIsMade() throws Exception {
    Worktrees.Created c = worktrees.create(project, "main", BRANCH);
    worktrees.check(project, c.worktree(), c.branch());
    // A branch that tracks .worktrees as a link to a folder elsewhere, with a copy of the run's worktree there.
    Path elsewhere = Files.createDirectory(dir.resolve("elsewhere"));
    Files.move(project.resolve(".worktrees"), elsewhere.resolve("real"));
    Files.createSymbolicLink(project.resolve(".worktrees"), elsewhere.resolve("real"));
    git(project, "add", "-f", ".worktrees");
    git(project, "commit", "-q", "-m", "link the worktrees elsewhere");
    assertThat(git(project, "ls-files", "-s", ".worktrees")).startsWith("120000");

    assertThatThrownBy(() -> worktrees.check(project, c.worktree(), c.branch())).isInstanceOf(GitException.class)
        .hasMessageContaining("no longer a folder in");
    assertThatThrownBy(() -> worktrees.create(project, "main", "gaterook/web-7-a4k7")).isInstanceOf(GitException.class)
        .hasMessageContaining("is a link");
    assertThatThrownBy(() -> worktrees.remove(project, c.worktree())).isInstanceOf(GitException.class);
    assertThat(elsewhere.resolve("real/pay-311-a4k7")).isDirectory();
  }

  @Test
  void aWorktreeAtAnotherPathThanTheRecordedOneIsRefused() throws Exception {
    Worktrees.Created c = worktrees.create(project, "main", BRANCH);
    Path renamed = c.worktree().resolveSibling("PAY-311-A4K7");
    // On a file system that ignores case this is the same folder under another name.
    if (Files.exists(renamed)) {
      assertThatThrownBy(() -> worktrees.check(project, renamed, null)).isInstanceOf(GitException.class);
    }
    worktrees.check(project, c.worktree(), null);
  }

  @Test
  void aFolderMustBeTheTopOfARepository() throws Exception {
    Path sub = Files.createDirectory(project.resolve("sub"));
    Path plain = Files.createDirectory(dir.resolve("plain")).toRealPath();

    assertThatThrownBy(() -> worktrees.project(sub)).isInstanceOf(GitException.class).hasMessageContaining("top folder");
    assertThatThrownBy(() -> worktrees.project(plain)).isInstanceOf(GitException.class)
        .hasMessageContaining("not a git repository");
    assertThatThrownBy(() -> worktrees.project(dir.resolve("missing"))).isInstanceOf(GitException.class);
  }

  @Test
  void removeTakesOnlyThisProjectsWorktreeUnderDotWorktrees() throws Exception {
    Path wt = worktrees.create(project, "main", BRANCH).worktree();
    Files.writeString(wt.resolve("change.txt"), "unsaved work\n");

    // Paths that are not one of the project's worktrees.
    assertThatThrownBy(() -> worktrees.remove(project, project)).isInstanceOf(GitException.class);
    assertThatThrownBy(() -> worktrees.remove(project, project.resolve(".worktrees/../README.md")))
        .isInstanceOf(GitException.class);
    assertThatThrownBy(() -> worktrees.remove(project, dir.resolve("other/.worktrees/pay-311")))
        .isInstanceOf(GitException.class);

    // A worktree of another repository moved under .worktrees.
    Path other = init(dir.resolve("other"));
    Path foreign = worktrees.create(other, "main", "gaterook/web-1-a4k7").worktree();
    Path moved = project.resolve(".worktrees/web-1");
    Files.move(foreign, moved);
    assertThatThrownBy(() -> worktrees.remove(project, moved)).isInstanceOf(GitException.class)
        .hasMessageContaining("not a worktree of");
    assertThat(Files.exists(moved)).isTrue();

    // A forged .git file and a link.
    Path forged = Files.createDirectory(project.resolve(".worktrees/forged"));
    Files.writeString(forged.resolve(".git"), "gitdir: " + project.resolve(".git") + "\n");
    assertThatThrownBy(() -> worktrees.remove(project, forged)).isInstanceOf(GitException.class);
    Path link = Files.createSymbolicLink(project.resolve(".worktrees/link"), wt);
    assertThatThrownBy(() -> worktrees.remove(project, link)).isInstanceOf(GitException.class);
    assertThat(Files.exists(wt.resolve("change.txt"))).isTrue();

    worktrees.remove(project, wt);

    assertThat(Files.exists(wt)).isFalse();
    assertThat(git(project, "worktree", "list", "--porcelain")).doesNotContain("pay-311");
    assertThat(Files.exists(forged)).isTrue();
  }

  @Test
  void aCustomBranchUsesTheGeneratedDirectoryAndDiscardRequiresItsRecordedCheckout() throws Exception {
    String custom = "feature/payments/v2";
    var members = RunWorkspace.create(worktrees, List.of(new Folder(project.toString(), "main")), BRANCH, custom)
        .repositories();
    Path checkout = Path.of(members.getFirst().worktree());
    assertThat(checkout).isEqualTo(project.resolve(".worktrees/pay-311-a4k7"));
    assertThat(git(checkout, "symbolic-ref", "--short", "HEAD")).isEqualTo(custom);
    git(checkout, "switch", "-c", "other");
    assertThatThrownBy(() -> RunWorkspace.remove(worktrees, members, null)).hasMessageContaining("on other");
    assertThat(checkout).isDirectory();
    assertThat(worktrees.branchExists(project, custom)).isTrue();
    git(checkout, "switch", custom);
    RunWorkspace.remove(worktrees, members, null);
    RunWorkspace.remove(worktrees, members, null);
    assertThat(checkout).doesNotExist();
    assertThat(worktrees.branchExists(project, custom)).isFalse();
    git(project, "branch", custom);
    assertThatThrownBy(() -> RunWorkspace.remove(worktrees, members, null)).hasMessageContaining("still exists");
    assertThat(worktrees.branchExists(project, custom)).isTrue();
    assertThat(worktrees.branchExists(project, "other")).isTrue();
  }

  @Test
  void customNamesCannotReplaceAnotherRepositoriesBranchOrFollowAUserSuppliedPath() throws Exception {
    Path second = init(project.resolveSibling("other"));
    var folders = List.of(new Folder(project.toString(), "main"), new Folder(second.toString(), "main"));
    String custom = "feature/payments/v2";
    for (String bad : new String[] {"../outside", "-d", "x//y", "a.lock/b", "HEAD", "refs/heads/main", " "}) {
      assertThatThrownBy(() -> RunWorkspace.create(worktrees, folders, BRANCH, bad))
          .isInstanceOf(GitException.class).hasMessageContaining("valid");
    }
    for (String ref : List.of("refs/heads/", "refs/remotes/origin/")) {
      git(second, "update-ref", ref + custom, "HEAD");
      assertThatThrownBy(() -> RunWorkspace.create(worktrees, folders, BRANCH, custom))
          .isInstanceOf(Worktrees.NameTaken.class);
      assertThat(worktrees.branchExists(project, custom)).isFalse();
      assertThat(git(second, "rev-parse", ref + custom)).isEqualTo(head(second));
      assertThat(project.resolve(".worktrees/pay-311-a4k7")).doesNotExist();
      git(second, "update-ref", "-d", ref + custom);
    }
    var members = RunWorkspace.create(worktrees, folders, BRANCH, custom).repositories();
    assertThat(members).allMatch(member -> member.branch().equals(custom));
    RunWorkspace.remove(worktrees, members, RunWorkspace.workingDirectory(members));
  }

  @Test
  void worktreeChecksVerifyRegistrationAndOptionallyTheCheckedOutBranch() throws Exception {
    Worktrees.Created c = worktrees.create(project, "main", BRANCH);
    Path wt = c.worktree();
    worktrees.check(project, wt, c.branch());
    worktrees.check(project, wt, null);

    // The agent switched branches.
    git(wt, "switch", "-q", "-c", "other");
    assertThatThrownBy(() -> worktrees.check(project, wt, c.branch())).isInstanceOf(GitException.class)
        .hasMessageContaining("on other now").hasMessageContaining(c.branch());
    worktrees.check(project, wt, null);
    git(wt, "switch", "-q", c.branch());
    git(wt, "switch", "-q", "--detach");
    assertThatThrownBy(() -> worktrees.check(project, wt, c.branch())).hasMessageContaining("detached");
    git(wt, "switch", "-q", c.branch());

    // .git now names another repository's worktree record.
    Path other = init(dir.resolve("other"));
    Path foreign = worktrees.create(other, "main", "gaterook/web-1-a4k7").worktree();
    String original = Files.readString(wt.resolve(".git"));
    Files.writeString(wt.resolve(".git"), Files.readString(foreign.resolve(".git")));
    assertThatThrownBy(() -> worktrees.check(project, wt, c.branch())).isInstanceOf(GitException.class)
        .hasMessageContaining(".git now points at").hasMessageContaining("not at a worktree of " + project);
    assertThatThrownBy(() -> worktrees.checkIn(project, wt, wt.getParent(), null))
        .isInstanceOf(GitException.class).hasMessageContaining(".git now points at");
    // … or the main repository itself, or nothing git reads.
    Files.writeString(wt.resolve(".git"), "gitdir: " + project.resolve(".git") + "\n");
    assertThatThrownBy(() -> worktrees.check(project, wt, null)).hasMessageContaining(".git now points at");
    Files.delete(wt.resolve(".git"));
    Files.createDirectory(wt.resolve(".git"));
    assertThatThrownBy(() -> worktrees.check(project, wt, null)).hasMessageContaining("no longer the file git made");
    Files.delete(wt.resolve(".git"));
    Files.writeString(wt.resolve(".git"), original);
    worktrees.check(project, wt, c.branch());

    // The record names another repository, or belongs to another worktree.
    Path record = Path.of(git(wt, "rev-parse", "--path-format=absolute", "--git-dir"));
    String commondir = Files.readString(record.resolve("commondir"));
    Files.writeString(record.resolve("commondir"), other.resolve(".git") + "\n");
    assertThatThrownBy(() -> worktrees.check(project, wt, null)).hasMessageContaining("as its repository");
    Files.writeString(record.resolve("commondir"), commondir);
    String gitdir = Files.readString(record.resolve("gitdir"));
    Files.writeString(record.resolve("gitdir"), foreign.resolve(".git") + "\n");
    assertThatThrownBy(() -> worktrees.check(project, wt, null)).hasMessageContaining("belongs to " + foreign);
    Files.writeString(record.resolve("gitdir"), gitdir);
    worktrees.check(project, wt, c.branch());

    // Not a worktree folder under .worktrees.
    assertThatThrownBy(() -> worktrees.check(project, project, null)).hasMessageContaining("no longer a folder in");
    Path link = Files.createSymbolicLink(project.resolve(".worktrees/link"), wt);
    assertThatThrownBy(() -> worktrees.check(project, link, null)).hasMessageContaining("no longer a folder in");
  }

  @Test
  void worktreeRegistrationSurvivesBranchChangesAndDetachedCommits() throws Exception {
    Path tree = worktrees.create(project, "main", BRANCH).worktree();
    Path folder = tree.getParent();
    worktrees.checkIn(project, tree, folder, null);
    commit(tree, "task.txt", "pending work\n", "task");

    git(tree, "switch", "--detach");
    worktrees.checkIn(project, tree, folder, null);
    assertThat(TestRepos.GIT.run(tree, "symbolic-ref", "-q", "HEAD").exit()).isEqualTo(1);
    assertThatThrownBy(() -> worktrees.checkIn(project, tree, folder, BRANCH)).isInstanceOf(GitException.class);

    git(tree, "switch", "-c", "other");
    worktrees.checkIn(project, tree, folder, null);
    git(tree, "switch", "--detach", "main");
    worktrees.checkIn(project, tree, folder, null);
  }

  @Test
  void anAgentCanContinueAConflictedMergeOfTheExactTaskTipWithoutChangingIt() throws Exception {
    Path tree = worktrees.create(project, "main", BRANCH).worktree();
    Path folder = tree.getParent();
    commit(tree, "README.md", "task version\n", "task");
    String tip = head(tree);
    commit(project, "README.md", "base version\n", "base");
    git(tree, "switch", "--detach", "main");
    assertThat(TestRepos.GIT.run(tree, "-c", "user.name=Test", "-c", "user.email=test@example.test",
        "merge", "--no-commit", BRANCH).exit()).isEqualTo(1);
    String conflicts = git(tree, "ls-files", "--unmerged");
    assertThat(conflicts).contains("README.md");
    Path record = Path.of(git(tree, "rev-parse", "--absolute-git-dir"));
    Path mergeHead = record.resolve("MERGE_HEAD");

    worktrees.checkIn(project, tree, folder, null);
    assertThatThrownBy(() -> worktrees.discard(project, tree, folder, BRANCH)).isInstanceOf(GitException.class);
    assertThat(git(tree, "ls-files", "--unmerged")).isEqualTo(conflicts);
    assertThat(head(tree)).isEqualTo(head(project));
    assertThat(Files.readString(mergeHead).strip()).isEqualTo(tip);
  }

  @Test
  void slugsArePlainNames() {
    assertThat(Worktrees.slug("PAY-311")).isEqualTo("pay-311");
    assertThat(Worktrees.slug("acme/api#12")).isEqualTo("acme-api-12");
    assertThat(Worktrees.slug("../../etc")).isEqualTo("etc");
    assertThat(Worktrees.slug("###")).isEqualTo("issue");
    assertThat(Worktrees.slug("x".repeat(100))).hasSize(60);
  }
}
