package com.gaterook.core.development.internal.git;

import static com.gaterook.core.development.internal.git.TestRepos.commit;
import static com.gaterook.core.development.internal.git.TestRepos.git;
import static com.gaterook.core.development.internal.git.TestRepos.head;
import static com.gaterook.core.development.internal.git.TestRepos.init;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.development.internal.run.RunWorkspace;
import com.gaterook.core.development.internal.tracker.TrackerScopes.Folder;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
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

  private Path project;
  private final Worktrees worktrees = new Worktrees(TestRepos.GIT);

  @BeforeEach
  void repo() throws Exception {
    project = init(dir.resolve("shop")).toRealPath();
  }

  @Test
  void aWorktreeIsMadeUnderDotWorktreesOnItsOwnBranchFromTheLocalBaseWithoutOrigin() throws Exception {
    Worktrees.Created c = worktrees.create(project, "main", "pay-311");

    assertThat(c.worktree()).isEqualTo(project.resolve(".worktrees/pay-311"));
    assertThat(c.branch()).isEqualTo("gaterook/pay-311");
    assertThat(c.baseSha()).isEqualTo(head(project));
    assertThat(git(c.worktree(), "symbolic-ref", "--short", "HEAD")).isEqualTo("gaterook/pay-311");
    assertThat(c.warnings()).singleElement().asString().contains("no origin");
    assertThat(TestRepos.GIT.run(c.worktree(), "config", "branch.gaterook/pay-311.merge").ok())
        .as("the run's branch tracks nothing").isFalse();
    assertThat(Files.readString(project.resolve(".git/info/exclude"))).contains(".worktrees/");
    assertThat(git(project, "status", "--porcelain")).as("the worktrees are not untracked files").isEmpty();
    assertThat(Files.exists(project.resolve(".gitignore"))).isFalse();
  }

  @Test
  void takenNamesGetASuffixAndTheExcludeLineIsWrittenOnce() throws Exception {
    git(project, "branch", "gaterook/pay-311-2");

    Path first = worktrees.create(project, "main", "pay-311").worktree();
    Worktrees.Created third = worktrees.create(project, "main", "pay-311");

    assertThat(first.getFileName().toString()).isEqualTo("pay-311");
    assertThat(third.worktree().getFileName().toString()).isEqualTo("pay-311-3");
    assertThat(third.branch()).isEqualTo("gaterook/pay-311-3");
    assertThat(Files.readString(project.resolve(".git/info/exclude")).split("\\.worktrees/", -1)).hasSize(2);
  }

  @Test
  void originIsFetchedFirstAndAFailedFetchFallsBackToTheLocalBaseWithAWarning() throws Exception {
    Path origin = dir.resolve("origin.git");
    git(dir, "clone", "-q", "--bare", project.toString(), origin.toString());
    Path other = dir.resolve("other");
    git(dir, "clone", "-q", origin.toString(), other.toString());
    commit(other, "new.txt", "x\n", "on origin only");
    git(other, "push", "-q", "origin", "main");
    git(project, "remote", "add", "origin", origin.toString());

    Worktrees.Created fetched = worktrees.create(project, "main", "web-7");

    assertThat(fetched.baseSha()).isEqualTo(head(other)).isNotEqualTo(head(project));
    assertThat(fetched.warnings()).isEmpty();
    assertThat(Files.exists(fetched.worktree().resolve("new.txt"))).isTrue();

    git(project, "remote", "set-url", "origin", dir.resolve("gone.git").toString());
    Worktrees.Created local = worktrees.create(project, "main", "web-8");
    assertThat(local.baseSha()).isEqualTo(head(project));
    assertThat(local.warnings()).singleElement().asString().contains("could not fetch main");
  }

  @Test
  void theDefaultBranchIsOriginsThenTheCheckedOutOne() throws Exception {
    assertThat(worktrees.defaultBranch(project)).isEqualTo("main");
    git(project, "checkout", "-q", "-b", "develop");
    assertThat(worktrees.defaultBranch(project)).isEqualTo("develop");
  }

  @Test
  void branchChoicesPreferMainOrMasterAndIncludeOnlyDirectLocalAndOriginBranches() throws Exception {
    git(project, "checkout", "-q", "-b", "develop");
    git(project, "update-ref", "refs/remotes/origin/develop", "HEAD");
    git(project, "update-ref", "refs/remotes/origin/release/2.1", "HEAD");
    git(project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    git(project, "update-ref", "refs/remotes/other/unrelated", "HEAD");

    assertThat(worktrees.branches(project).branches()).containsExactly("develop", "main", "release/2.1");
    assertThat(worktrees.branches(project).defaultBranch()).isEqualTo("main");
    git(project, "branch", "-m", "main", "master");
    assertThat(worktrees.branches(project).defaultBranch()).isEqualTo("master");
    git(project, "branch", "-d", "master");
    assertThat(worktrees.branches(project).defaultBranch()).isEqualTo("develop");

    Path empty = Files.createDirectory(project.resolveSibling("empty"));
    git(empty, "init", "-q", "-b", "main");
    assertThat(worktrees.branches(empty).branches()).isEmpty();
    assertThat(worktrees.branches(empty).defaultBranch()).isNull();
  }

  @Test
  void aFailureInALaterRepositoryRemovesOnlyTheWorktreesAndBranchesCreatedByThisStart() throws Exception {
    Path frontend = init(project.resolveSibling("web"));
    git(project, "branch", "gaterook/pay-311");

    assertThatThrownBy(() -> RunWorkspace.create(worktrees, List.of(new Folder(project.toString(), "main"),
        new Folder(frontend.toString(), "missing")), "pay-311")).isInstanceOf(GitException.class)
        .hasMessageContaining("no branch missing");
    try (var files = Files.list(project.resolve(Worktrees.FOLDER))) {
      assertThat(files).isEmpty();
    }
    assertThat(TestRepos.GIT.run(project, "show-ref", "--verify", "refs/heads/gaterook/pay-311").ok()).isTrue();
    assertThat(TestRepos.GIT.run(project, "show-ref", "--verify", "refs/heads/gaterook/pay-311-2").ok()).isFalse();
  }

  @Test
  void aSwappedMemberOfASharedWorkspaceBlocksRemovalOfEveryMember() throws Exception {
    Path frontend = init(project.resolveSibling("web"));
    var created = RunWorkspace.create(worktrees, List.of(new Folder(project.toString(), "main"),
        new Folder(frontend.toString(), "main")), "pay-312");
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
        new Folder(frontend.toString(), "main")), "pay-313").repositories();
    Path workspace = RunWorkspace.workingDirectory(members);
    var second = members.getLast();
    worktrees.removeIn(frontend, Path.of(second.worktree()), workspace);
    assertThatThrownBy(() -> RunWorkspace.remove(worktrees, members, workspace)).hasMessageContaining("still exists");
    assertThat(Path.of(members.getFirst().worktree()).resolve(".git")).exists();
    assertThat(worktrees.branchExists(frontend, second.branch())).isTrue();
    worktrees.deleteBranch(frontend, second.branch());
    RunWorkspace.remove(worktrees, members, workspace);
    RunWorkspace.remove(worktrees, members, workspace);
    assertThat(workspace).doesNotExist();
  }

  @Test
  void aMissingBaseBranchOrAnOptionLikeNameIsRefused() {
    assertThatThrownBy(() -> worktrees.create(project, "release", "pay-1")).isInstanceOf(GitException.class)
        .hasMessageContaining("no branch release");
    for (String bad : new String[] {"--upload-pack=x", "a..b", "-x", "a b", ".hidden", "x.lock", "a/", "a//b"}) {
      assertThat(Worktrees.validBranch(bad)).as(bad).isFalse();
      assertThatThrownBy(() -> worktrees.create(project, bad, "pay-1")).isInstanceOf(GitException.class);
    }
    assertThatThrownBy(() -> worktrees.create(project, "main", "../x")).isInstanceOf(GitException.class);
    assertThat(Files.exists(project.resolve(".worktrees/pay-1"))).isFalse();
  }

  @Test
  void aSymlinkedWorktreesFolderIsRefused() throws Exception {
    Path elsewhere = Files.createDirectory(dir.resolve("elsewhere"));
    Files.createSymbolicLink(project.resolve(".worktrees"), elsewhere);

    assertThatThrownBy(() -> worktrees.create(project, "main", "pay-311")).isInstanceOf(GitException.class)
        .hasMessageContaining("is a link");
    try (var listed = Files.list(elsewhere)) {
      assertThat(listed).isEmpty();
    }
  }

  @Test
  void aWorktreesLinkTheRepositoryTracksIsRefusedBeforeAndAfterTheWorktreeIsMade() throws Exception {
    Worktrees.Created c = worktrees.create(project, "main", "pay-311");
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
    assertThatThrownBy(() -> worktrees.create(project, "main", "web-7")).isInstanceOf(GitException.class)
        .hasMessageContaining("is a link");
    assertThatThrownBy(() -> worktrees.remove(project, c.worktree())).isInstanceOf(GitException.class);
    assertThat(elsewhere.resolve("real/pay-311")).isDirectory();
  }

  @Test
  void aWorktreeAtAnotherPathThanTheRecordedOneIsRefused() throws Exception {
    Worktrees.Created c = worktrees.create(project, "main", "pay-311");
    Path renamed = c.worktree().resolveSibling("PAY-311");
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
    Path wt = worktrees.create(project, "main", "pay-311").worktree();
    Files.writeString(wt.resolve("change.txt"), "unsaved work\n");

    // Paths that are not one of the project's worktrees.
    assertThatThrownBy(() -> worktrees.remove(project, project)).isInstanceOf(GitException.class);
    assertThatThrownBy(() -> worktrees.remove(project, project.resolve(".worktrees/../README.md")))
        .isInstanceOf(GitException.class);
    assertThatThrownBy(() -> worktrees.remove(project, dir.resolve("other/.worktrees/pay-311")))
        .isInstanceOf(GitException.class);

    // A worktree of another repository moved under .worktrees.
    Path other = init(dir.resolve("other"));
    Path foreign = worktrees.create(other, "main", "web-1").worktree();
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
  void aDiscardDeletesOnlyARunsBranch() throws Exception {
    Worktrees.Created c = worktrees.create(project, "main", "pay-311");
    git(project, "branch", "feature");

    // Checked out in the run's worktree: git refuses until the worktree is gone.
    assertThatThrownBy(() -> worktrees.deleteBranch(project, c.branch())).isInstanceOf(GitException.class);
    worktrees.remove(project, c.worktree());
    worktrees.deleteBranch(project, c.branch());

    assertThat(git(project, "branch", "--list", c.branch())).isEmpty();
    worktrees.deleteBranch(project, c.branch());
    for (String other : new String[] {"feature", "main", "gaterook/", "-D", "gaterook/../main"}) {
      assertThatThrownBy(() -> worktrees.deleteBranch(project, other)).isInstanceOf(GitException.class)
          .hasMessageContaining("leaves it alone");
    }
    assertThat(git(project, "branch", "--list", "feature")).contains("feature");
  }

  @Test
  void beforeAGitWriteTheWorktreeMustStillBeTheRunsOnItsBranch() throws Exception {
    Worktrees.Created c = worktrees.create(project, "main", "pay-311");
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
    Path foreign = worktrees.create(other, "main", "web-1").worktree();
    String original = Files.readString(wt.resolve(".git"));
    Files.writeString(wt.resolve(".git"), Files.readString(foreign.resolve(".git")));
    assertThatThrownBy(() -> worktrees.check(project, wt, c.branch())).isInstanceOf(GitException.class)
        .hasMessageContaining(".git now points at").hasMessageContaining("not at a worktree of " + project);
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
  void slugsArePlainNames() {
    assertThat(Worktrees.slug("PAY-311")).isEqualTo("pay-311");
    assertThat(Worktrees.slug("acme/api#12")).isEqualTo("acme-api-12");
    assertThat(Worktrees.slug("../../etc")).isEqualTo("etc");
    assertThat(Worktrees.slug("###")).isEqualTo("issue");
    assertThat(Worktrees.slug("x".repeat(100))).hasSize(60);
  }
}
