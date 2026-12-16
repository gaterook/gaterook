package com.gaterook.core.development.internal.git;

import static com.gaterook.core.development.internal.git.TestRepos.GIT;
import static com.gaterook.core.development.internal.git.TestRepos.commit;
import static com.gaterook.core.development.internal.git.TestRepos.git;
import static com.gaterook.core.development.internal.git.TestRepos.head;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.development.internal.git.MergeWorkspace.Source;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

/** Real Git repositories and linked worktrees with independent indexes. */
@DisabledOnOs(OS.WINDOWS)
class MergeWorkspaceTest {

  @TempDir Path dir;
  private Path project;
  private Path scratch;
  private String base;
  private Source first;
  private Source second;

  @BeforeEach
  void setup() throws Exception {
    project = TestRepos.init(dir.resolve("repo")).toRealPath();
    git(project, "config", "user.name", "Test");
    git(project, "config", "user.email", "test@example.test");
    git(project, "config", "commit.gpgSign", "false");
    scratch = Files.createDirectory(dir.resolve("scratch")).toRealPath();
    base = head(project);
    first = task("one", "first.txt");
    second = task("two", "second.txt");
  }

  private Source task(String name, String file) throws Exception {
    String branch = "task/" + name;
    Path path = dir.resolve(name);
    git(project, "worktree", "add", "-b", branch, path.toString(), base);
    commit(path, file, name, "Change " + name);
    return new Source("PAY-" + name, branch, head(path));
  }

  private MergeWorkspace prepare() throws GitException {
    return MergeWorkspace.prepare(GIT, project, scratch, "main", base, List.of(first, second));
  }

  @Test
  void onlyTheCombinedCommitIsCheckedOutAndOnlyOneFastForwardLandsBoth() throws Exception {
    Path hook = project.resolve(".git/hooks/post-checkout");
    Files.createDirectories(hook.getParent());
    Files.writeString(hook, "#!/bin/sh\ntouch checkout-hook-ran\n");
    assertThat(hook.toFile().setExecutable(true)).isTrue();
    git(project, "tag", "task/one", base);
    git(project, "config", "branch.main.mergeOptions", "--squash");
    try (MergeWorkspace merge = prepare()) {
      assertThat(merge.current()).isTrue();
      assertThat(merge.landed()).isFalse();
      assertThat(head(project)).isEqualTo(base);
      assertThat(merge.path()).hasParent(scratch);
      assertThat(head(merge.path())).isEqualTo(merge.sha());
      assertThat(git(merge.path(), "branch", "--show-current")).isEmpty();
      assertThat(git(merge.path(), "rev-parse", "HEAD^1^1")).isEqualTo(base);
      assertThat(git(merge.path(), "rev-parse", "HEAD^1^2")).isEqualTo(first.sha());
      assertThat(git(merge.path(), "rev-parse", "HEAD^2")).isEqualTo(second.sha());
      assertThat(merge.path().resolve("first.txt")).hasContent("one");
      assertThat(merge.path().resolve("second.txt")).hasContent("two");
      assertThat(merge.path().resolve("checkout-hook-ran")).doesNotExist();
      Files.writeString(merge.path().resolve("test-output.txt"), "build output");
      assertThat(merge.current()).isTrue();
      merge.land();
      assertThat(head(project)).isEqualTo(merge.sha());
      assertThat(git(project, "diff", "--cached", "--name-only")).isEmpty();
      assertThat(merge.landed()).isTrue();
      assertThat(merge.current()).isFalse();
      commit(project, "later.txt", "later", "Another merge");
      assertThat(merge.landed()).isTrue();
    }
    assertClean();
  }

  @Test
  void failedChecksLeaveNeitherTheTemporaryIndexNorAnyChangesInTheOtherCheckouts() throws Exception {
    try (MergeWorkspace merge = prepare()) {
      Files.writeString(merge.path().resolve("README.md"), "test output");
      git(merge.path(), "add", "README.md");
      Files.writeString(merge.path().resolve("README.md"), "hello\n");
      assertThat(merge.current()).isFalse();
      assertThatThrownBy(merge::land).isInstanceOf(GitException.class);
      assertThat(merge.landed()).isFalse();
    }
    assertThat(head(project)).isEqualTo(base);
    assertClean();
  }

  @Test
  void onlyTheChosenUnboundTargetMovesToTheTestedCommit() throws Exception {
    git(project, "branch", "release", base);
    try (var merge = MergeWorkspace.prepare(GIT, project, scratch, "release", base, List.of(first, second))) {
      merge.land();
      assertThat(merge.landed()).isTrue();
      assertThat(git(project, "rev-parse", "refs/heads/release")).isEqualTo(merge.sha());
      assertThat(head(project)).isEqualTo(base);
    }
    assertClean();
  }

  @Test
  void aLinkedTargetsOwnHookConfigCannotRunCodeFromTheTestCheckout() throws Exception {
    Path release = dir.resolve("release");
    git(project, "config", "extensions.worktreeConfig", "true");
    git(project, "worktree", "add", "-b", "release", release.toString(), base);
    try (var merge = MergeWorkspace.prepare(GIT, project, scratch, "release", base, List.of(first, second))) {
      Path hook = merge.path().resolve("post-merge");
      Files.writeString(hook, "#!/bin/sh\ntouch hook-ran\n");
      assertThat(hook.toFile().setExecutable(true)).isTrue();
      git(release, "config", "--worktree", "core.hooksPath", merge.path().toString());
      assertThatThrownBy(merge::land).isInstanceOf(GitException.class).hasMessageContaining("hooks");
      assertThat(release.resolve("hook-ran")).doesNotExist();
      assertThat(head(release)).isEqualTo(base);
    }
    assertClean();
  }

  @Test
  void aTargetThatMovedWhileTestingRejectsTheWholeGroup() throws Exception {
    try (MergeWorkspace merge = prepare()) {
      commit(project, "outside.txt", "later", "Unrelated change");
      String advanced = head(project);
      assertThatThrownBy(merge::land).isInstanceOf(GitException.class);
      assertThat(head(project)).isEqualTo(advanced);
      assertThat(merge.landed()).isFalse();
    }
    assertClean();
  }

  @Test
  void stagedWorkThatArrivesWhileTestingIsPreserved() throws Exception {
    try (MergeWorkspace merge = prepare()) {
      Files.writeString(project.resolve("README.md"), "personal notes");
      git(project, "add", "README.md");
      assertThatThrownBy(merge::land).isInstanceOf(GitException.class);
      assertThat(git(project, "show", ":README.md")).isEqualTo("personal notes");
      assertThat(head(project)).isEqualTo(base);
    }
    assertThat(scratch).isEmptyDirectory();
  }

  @Test
  void aRebasingBranchIsNotAnUnboundTargetEvenThoughGitListsItsHeadAsDetached() throws Exception {
    commit(project, "first.txt", "different", "Unpublished commit");
    base = head(project);
    assertThat(GIT.run(project, "-c", "core.hooksPath=/dev/null", "rebase", first.sha()).exit()).isEqualTo(1);
    assertThat(git(project, "branch", "--show-current")).isEmpty();
    assertThatThrownBy(() -> new Worktrees(GIT).checkedOut(project, "main"))
        .isInstanceOf(GitException.class).hasMessageContaining("main").hasMessageContaining("rebase");
    assertThat(git(project, "rev-parse", "refs/heads/main")).isEqualTo(base);
    assertThat(git(project, "status", "--porcelain")).contains("first.txt");
    assertThat(scratch).isEmptyDirectory();
  }

  @Test
  void aCancelledWorkerStillCleansUpAndRestoresTheInterruptFlag() throws Exception {
    try (MergeWorkspace merge = prepare()) {
      assertThat(merge.path()).isDirectory();
      Thread.currentThread().interrupt();
    } finally {
      assertThat(Thread.interrupted()).isTrue();
    }
    assertClean();
  }

  @Test
  void aConflictOnTheSecondMergeLeavesNoCheckedOutIntermediateResult() throws Exception {
    second = task("conflict", "first.txt");
    assertThatThrownBy(this::prepare).isInstanceOf(Changes.Conflict.class)
        .hasMessageContaining("first.txt").hasMessageContaining(second.branch());
    assertThat(git(dir.resolve("conflict"), "status", "--porcelain")).isEmpty();
    assertThat(head(project)).isEqualTo(base);
    assertClean();
  }

  @Test
  void rejectsAStagedTargetAndAnUnfinishedMergeWithoutChangingEither() throws Exception {
    Path readme = project.resolve("README.md");
    Files.writeString(readme, "person's work");
    git(project, "add", "README.md");
    Files.writeString(readme, "hello\n");
    String before = git(project, "status", "--porcelain");
    assertThatThrownBy(this::prepare).isInstanceOf(GitException.class).hasMessageContaining("main");
    assertThat(git(project, "status", "--porcelain")).isEqualTo(before);
    assertThat(git(project, "show", ":README.md")).isEqualTo("person's work");
    git(project, "add", "README.md");
    Path pending = Files.writeString(project.resolve(".git/MERGE_HEAD"), first.sha() + "\n");
    assertThatThrownBy(this::prepare).isInstanceOf(GitException.class).hasMessageContaining("main");
    assertThat(pending).exists();
    assertThat(head(project)).isEqualTo(base);
    assertThat(scratch).isEmptyDirectory();
  }

  @Test
  void refusesToMoveABranchWithTwoCheckoutsWhichWouldLeaveTheOtherIndexBehind() throws Exception {
    Path extra = dir.resolve("extra");
    git(project, "worktree", "add", "--force", extra.toString(), "main");
    Worktrees trees = new Worktrees(GIT);
    assertThatThrownBy(() -> trees.checkedOut(project, "main")).isInstanceOf(GitException.class)
        .hasMessageContaining("main").hasMessageContaining("multiple worktrees");
    assertThatThrownBy(this::prepare).isInstanceOf(GitException.class).hasMessageContaining("multiple worktrees");
    assertThat(git(extra, "status", "--porcelain")).isEmpty();
    assertThat(head(project)).isEqualTo(base);
    assertClean();
  }

  @Test
  void refusesAChangedParticipantBeforeAndDuringChecks() throws Exception {
    try (MergeWorkspace merge = prepare()) {
      commit(dir.resolve("two"), "extra.txt", "later", "New work");
      assertThat(merge.current()).isFalse();
      assertThatThrownBy(merge::land).isInstanceOf(GitException.class);
    }
    assertThatThrownBy(this::prepare).isInstanceOf(GitException.class);
    assertThat(head(project)).isEqualTo(base);
    assertClean();
  }

  @Test
  void aReplacedCheckoutCannotAuthorizeDeletingAnotherFolder() throws Exception {
    MergeWorkspace merge = prepare();
    Path origin = Files.move(merge.path(), scratch.resolve("original"));
    Path substitute = Files.createDirectory(merge.path());
    Files.copy(origin.resolve(".git"), substitute.resolve(".git"));
    Path preserve = Files.writeString(substitute.resolve("work"), "unrelated");
    assertThatThrownBy(merge::close).isInstanceOf(GitException.class);
    assertThat(preserve).hasContent("unrelated");
    Files.move(substitute, dir.resolve("preserved"));
    Files.move(origin, merge.path());
    merge.close();
    assertClean();
  }

  private void assertClean() throws Exception {
    assertThat(scratch).isEmptyDirectory();
    assertThat(GIT.run(project, "worktree", "list", "--porcelain").out()).doesNotContain(scratch.toString());
    for (Path checkout : List.of(project, dir.resolve("one"), dir.resolve("two"))) {
      assertThat(git(checkout, "status", "--porcelain")).isEmpty();
    }
  }
}
