package com.gaterook.core.development.internal.git;

import static com.gaterook.core.development.internal.git.TestRepos.commit;
import static com.gaterook.core.development.internal.git.TestRepos.git;
import static com.gaterook.core.development.internal.git.TestRepos.init;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/** The review of a worktree, and the commit and push of a hand-off, in real repositories. */
@DisabledOnOs(OS.WINDOWS)
class ChangesTest {

  @TempDir
  Path dir;

  private static final String SECRET = "ghp_" + "Zq81LmN0pR4sT7uV2wX5yA9bC3dE6fG1hJ4k";

  private final Changes changes = new Changes(TestRepos.GIT);
  private Path project;
  private Path worktree;
  private Path scratch;
  private String base;
  private String branch;

  @BeforeEach
  void repo() throws Exception {
    project = init(dir.resolve("shop")).toRealPath();
    commit(project, "app.js", "one\ntwo\n", "app");
    commit(project, "old.txt", "a\nb\nc\nd\ne\n", "old");
    for (String[] c : new String[][] {{"user.name", "Test"}, {"user.email", "test@example.test"},
        {"commit.gpgsign", "false"}}) {
      git(project, "config", c[0], c[1]);
    }
    Worktrees.Created made = new Worktrees(TestRepos.GIT).create(project, "main", Worktrees.suggestBranch("PAY-311"));
    worktree = made.worktree();
    base = made.baseSha();
    branch = made.branch();
    scratch = Files.createDirectories(dir.resolve("run"));
  }

  @Test
  void nativeGitRequiresOrdinaryHistoryAndHooksOutsideEveryWritableRoot() throws Exception {
    List<Path> writable = List.of(worktree, scratch);
    changes.checkNativeGit(worktree, writable);
    git(project, "config", "core.hooksPath", scratch.toString());
    assertThatThrownBy(() -> changes.checkNativeGit(worktree, writable)).hasMessageContaining("hooks");
    git(project, "config", "--unset", "core.hooksPath");
    Path defaultHooks = project.resolve(".git/hooks");
    Files.createDirectories(defaultHooks);
    Files.createSymbolicLink(defaultHooks.resolve("post-merge"), Files.writeString(scratch.resolve("hook"), ""));
    assertThatThrownBy(() -> changes.checkNativeGit(worktree, writable)).hasMessageContaining("hooks");
    Files.delete(defaultHooks.resolve("post-merge"));
    Files.createFile(project.resolve(".git/info/grafts"));
    assertThatThrownBy(() -> changes.checkNativeGit(worktree, writable)).hasMessageContaining("grafted history");
  }

  @Test
  void aCommitContainsAnotherOnlyInItsRealHistory() throws Exception {
    String bound = TestRepos.head(project);
    String merged = git(project, "commit-tree", bound + "^{tree}", "-p", bound, "-m", "Merged meanwhile");
    String rewritten = git(project, "commit-tree", bound + "^{tree}", "-m", "Rewritten");
    assertThat(changes.contains(worktree, merged, bound)).isTrue();
    assertThat(changes.contains(worktree, bound, bound)).isTrue();
    assertThat(changes.contains(worktree, rewritten, bound)).isFalse();
    // Whoever can write the repository can add a graft or a replace ref; neither makes up a history.
    Path grafts = project.resolve(".git/info/grafts");
    Files.writeString(grafts, rewritten + " " + bound + "\n");
    assertThat(changes.contains(worktree, rewritten, bound)).as("a graft").isFalse();
    Files.delete(grafts);
    git(project, "replace", "--graft", rewritten, bound);
    assertThat(changes.contains(worktree, rewritten, bound)).as("a replace ref").isFalse();
  }

  @Test
  void aReviewListsTheChangesAsACommitWouldWithoutStagingAnything() throws Exception {
    Files.writeString(worktree.resolve("app.js"), "one\n2\nthree\n");
    Files.writeString(worktree.resolve("new.md"), "new notes\n");
    Files.write(worktree.resolve("logo.bin"), new byte[] {0, 1, 2, 0, 3});
    Files.move(worktree.resolve("old.txt"), worktree.resolve("renamed.txt"));
    Files.delete(worktree.resolve("README.md"));
    String status = git(worktree, "status", "--porcelain");

    Changes.Review r = changes.review(worktree, base, scratch);

    assertThat(r.headSha()).isEqualTo(base);
    assertThat(r.uncommitted()).isTrue();
    assertThat(r.files()).extracting(Changes.File::path, Changes.File::status).containsExactlyInAnyOrder(
        org.assertj.core.groups.Tuple.tuple("app.js", "modified"), org.assertj.core.groups.Tuple.tuple("new.md",
            "added"), org.assertj.core.groups.Tuple.tuple("logo.bin", "added"),
        org.assertj.core.groups.Tuple.tuple("renamed.txt", "renamed"), org.assertj.core.groups.Tuple.tuple(
            "README.md", "deleted"));
    Changes.File app = r.files().stream().filter(f -> f.path().equals("app.js")).findFirst().orElseThrow();
    assertThat(app.insertions()).isEqualTo(2);
    assertThat(app.deletions()).isEqualTo(1);
    assertThat(r.files().stream().filter(f -> f.path().equals("renamed.txt")).findFirst().orElseThrow().from())
        .isEqualTo("old.txt");
    assertThat(r.files().stream().filter(f -> f.path().equals("logo.bin")).findFirst().orElseThrow().binary())
        .isTrue();
    assertThat(r.diff()).contains("+three").contains("+new notes");
    assertThat(r.commitsAhead()).isZero();
    // Nothing was staged, and the review left no index copy behind.
    assertThat(git(worktree, "status", "--porcelain")).isEqualTo(status);
    assertThat(scratch).isEmptyDirectory();
    // Nothing changed: the tree is the last commit's.
    git(worktree, "checkout", "-q", "--", ".");
    git(worktree, "clean", "-qfd");
    assertThat(changes.review(worktree, base, scratch).uncommitted()).isFalse();
  }

  @Test
  void aSelectedFileGetsItsOwnOutputLimitAndLiteralRenamePaths() throws Exception {
    Files.writeString(worktree.resolve("app.js"), "very long change\n".repeat(300));
    String name = "report [v2]\tΩ.txt";
    Files.move(worktree.resolve("old.txt"), worktree.resolve(name));
    Files.writeString(worktree.resolve(name), "a\nb\nc\nd\ne\nnew line\n");
    Changes capped = new Changes(TestRepos.GIT.withMaxOutput(600));
    assertThat(capped.review(worktree, base, scratch).diff()).doesNotContain("+new line");

    Changes.Review selected = capped.review(worktree, base, scratch, name);
    assertThat(selected.files()).extracting(Changes.File::path).containsExactly(name);
    assertThat(selected.files().getFirst().from()).isEqualTo("old.txt");
    assertThat(selected.diff()).contains("rename from old.txt", "+new line").doesNotContain("very long change");
    assertThat(selected.truncated()).isFalse();
    assertThat(capped.review(worktree, base, scratch, "app.js").truncated()).isTrue();
    assertThat(capped.review(worktree, base, scratch, ":(glob)**").files()).isEmpty();
  }

  @Test
  void aReviewedFileComesFromItsImmutableTreeEvenIfTheWorktreeAndGitReplacementsChange() throws Exception {
    Files.writeString(worktree.resolve("app.js"), "reviewed\n");
    Changes.Review before = changes.review(worktree, base, scratch);
    Files.writeString(worktree.resolve("app.js"), "changed since\n");
    Changes.Review after = changes.review(worktree, base, scratch);
    git(worktree, "replace", before.treeSha(), after.treeSha());
    Changes.Patch patch = changes.patch(worktree, base, before.treeSha(), before.files().getFirst());
    assertThat(patch.text()).contains("+reviewed").doesNotContain("changed since");
    assertThat(patch.truncated()).isFalse();
  }

  @Test
  void selectingAFileReplacedByAFolderDoesNotIncludeItsNewDescendants() throws Exception {
    Files.delete(worktree.resolve("app.js"));
    Files.writeString(Files.createDirectory(worktree.resolve("app.js")).resolve("nested"), "another change\n");
    Changes.Review selected = changes.review(worktree, base, scratch, "app.js");
    assertThat(selected.diff()).contains("-one").doesNotContain("nested", "another change");
    assertThat(selected.truncated()).isFalse();
  }

  @Test
  void aReviewOfMoreChangedFilesThanGitsOutputHoldsSaysSoInsteadOfListingSome() throws Exception {
    for (int i = 0; i < 20; i++) {
      Files.writeString(worktree.resolve("generated-bundle-with-a-long-name-" + i + ".js"), "x\n");
    }
    Changes capped = new Changes(TestRepos.GIT.withMaxOutput(300));

    assertThatThrownBy(() -> capped.review(worktree, base, scratch)).isInstanceOf(GitRunner.GitException.class)
        .hasMessageContaining("Too many changed files to review").hasMessageContaining(".gitignore");
    assertThat(changes.review(worktree, base, scratch).files()).hasSize(20);
  }

  @Test
  void aHandOffPushesOnlyTheReviewedTreeAsOneCommitOnItsParent() throws Exception {
    Path remote = origin();
    // The agent commits a secret and removes it again in a later commit: neither commit leaves this computer.
    Files.writeString(worktree.resolve("config.txt"), "token=" + SECRET + "\n");
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", "wip");
    String secretBlob = git(worktree, "rev-parse", "HEAD:config.txt");
    Files.delete(worktree.resolve("config.txt"));
    Files.writeString(worktree.resolve("app.js"), "fixed\n");
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", "clean up");
    Files.writeString(worktree.resolve("notes.md"), "not committed by the agent\n");
    Changes.Review r = changes.review(worktree, base, scratch);
    Path message = Files.writeString(scratch.resolve("message"), Changes.message("PAY-311: Round refunds half up  "
        + "\n\n\n\nDetails.\n\n"));

    String sha = changes.handOff(worktree, branch, r, base, base, message);

    assertThat(git(worktree, "rev-parse", sha + "^{tree}")).isEqualTo(r.treeSha());
    assertThat(git(worktree, "rev-parse", sha + "^@")).as("the run's base is its only parent").isEqualTo(base);
    assertThat(TestRepos.GIT.run(worktree, "log", "-1", "--format=%B", sha).out())
        .isEqualTo("PAY-311: Round refunds half up\n\nDetails.\n\n");
    assertThat(changes.sha(worktree, "HEAD")).isEqualTo(sha);
    assertThat(git(worktree, "status", "--porcelain")).as("the index follows the new commit").isEmpty();
    assertThat(git(remote, "rev-parse", "refs/heads/" + branch)).isEqualTo(sha);
    assertThat(git(worktree, "rev-parse", "--abbrev-ref", branch + "@{upstream}"))
        .isEqualTo("origin/" + branch);
    assertThat(TestRepos.GIT.run(remote, "rev-list", "--objects", "--all").out()).doesNotContain(secretBlob);
    assertThat(TestRepos.GIT.run(remote, "cat-file", "-e", secretBlob).ok()).isFalse();
    assertThat(changes.review(worktree, base, scratch).commitsAhead()).isEqualTo(1);

    // Resumed, the agent changes more: the next hand-off builds on the last one and pushes a fast-forward.
    Files.writeString(worktree.resolve("app.js"), "fixed twice\n");
    Changes.Review again = changes.review(worktree, base, scratch);
    String next = changes.handOff(worktree, branch, again, base, sha, message);

    assertThat(git(worktree, "rev-parse", next + "^@")).isEqualTo(sha);
    assertThat(git(remote, "rev-parse", "refs/heads/" + branch)).isEqualTo(next);
  }

  @Test
  void aHandOffOnlyCreatesTheRemoteBranchOrAdvancesItsOwnLastPush() throws Exception {
    Path remote = origin();
    String ref = "refs/heads/" + branch;
    git(worktree, "push", "origin", base + ":refs/heads/main");
    git(remote, "update-ref", ref, base);
    // Another user created this branch. The local clone has never fetched it.
    Files.writeString(worktree.resolve("app.js"), "first fix\n");
    Path message = Files.writeString(scratch.resolve("message"), "Fix\n");
    Changes.Review first = changes.review(worktree, base, scratch);
    String sha = changes.commit(worktree, branch, first, base, message);

    assertThatThrownBy(() -> changes.push(worktree, branch, sha, base))
        .isInstanceOf(GitRunner.GitException.class).hasMessageContaining("remote branch already exists");
    assertThat(git(remote, "rev-parse", ref)).isEqualTo(base);
    git(remote, "update-ref", "-d", ref);
    changes.push(worktree, branch, sha, base);
    changes.push(worktree, branch, sha, base); // A retry after the remote accepted the first push.
    assertThat(git(remote, "rev-parse", ref)).isEqualTo(sha);

    Files.writeString(worktree.resolve("app.js"), "second fix\n");
    Changes.Review second = changes.review(worktree, base, scratch);
    String next = changes.commit(worktree, branch, second, sha, message);
    // Even a fast-forward is refused when someone else moved the branch, with a fresh tracking ref.
    git(remote, "update-ref", ref, base, sha);
    git(worktree, "fetch", "origin");
    assertThatThrownBy(() -> changes.push(worktree, branch, next, base))
        .isInstanceOf(GitRunner.GitException.class).hasMessageContaining("remote branch changed since the last hand-off");
    assertThat(git(remote, "rev-parse", ref)).isEqualTo(base);
    git(remote, "update-ref", ref, sha, base);
    changes.push(worktree, branch, next, base);
    changes.push(worktree, branch, next, base);
    assertThat(git(remote, "rev-parse", ref)).isEqualTo(next);
  }

  @Test
  void aHandOffIsRefusedWhenTheBranchMovedSinceTheReview() throws Exception {
    Path remote = origin();
    Files.writeString(worktree.resolve("app.js"), "fixed\n");
    Changes.Review r = changes.review(worktree, base, scratch);
    Path message = Files.writeString(scratch.resolve("message"), "PAY-311: Fix\n");
    // The agent commits after the person reviewed.
    Files.writeString(worktree.resolve("late.txt"), "late\n");
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", "late");
    String moved = changes.sha(worktree, "HEAD");

    assertThatThrownBy(() -> changes.handOff(worktree, branch, r, base, base, message))
        .isInstanceOf(Changes.Stale.class);
    assertThat(changes.sha(worktree, "HEAD")).isEqualTo(moved);
    assertThat(TestRepos.GIT.run(remote, "rev-parse", "--verify", "--quiet", "refs/heads/" + branch).ok())
        .isFalse();
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void aHandOffFromAnotherCheckoutPreservesBothIndexesAndPublishesOnlyTheSnapshot(boolean detached) throws Exception {
    Path remote = origin();
    git(worktree, "switch", "-c", "topic");
    commit(worktree, "topic.txt", "Topic work\n", "Topic commit");
    if (detached) git(worktree, "switch", "--detach");
    String head = TestRepos.head(worktree);
    Path elsewhere = dir.resolve("another-checkout");
    git(worktree, "worktree", "add", elsewhere.toString(), branch);
    Files.writeString(elsewhere.resolve("notes"), "Staged in the other checkout\n");
    git(elsewhere, "add", "notes");
    Files.writeString(worktree.resolve("app.js"), "staged\n");
    git(worktree, "add", "app.js");
    Files.writeString(worktree.resolve("app.js"), "reviewed\n");
    String index = git(worktree, "write-tree");
    String otherIndex = git(elsewhere, "write-tree");
    Changes.Review review = changes.review(worktree, base, scratch);
    Path message = Files.writeString(scratch.resolve("message"), "Hand off the reviewed snapshot\n");

    String sha = changes.commit(worktree, branch, review, base, message);
    changes.push(worktree, branch, sha, base);
    changes.push(worktree, branch, sha, base);

    assertThat(git(remote, "rev-parse", "refs/heads/" + branch)).isEqualTo(sha);
    assertThat(git(remote, "rev-parse", sha + "^{tree}")).isEqualTo(review.treeSha());
    assertThat(git(remote, "rev-parse", sha + "^@")).isEqualTo(base);
    assertThat(TestRepos.head(worktree)).isEqualTo(head);
    assertThat(git(worktree, "branch", "--show-current")).isEqualTo(detached ? "" : "topic");
    assertThat(git(worktree, "write-tree")).isEqualTo(index);
    assertThat(TestRepos.head(elsewhere)).isEqualTo(base);
    assertThat(git(elsewhere, "write-tree")).isEqualTo(otherIndex);
    assertThat(TestRepos.GIT.run(elsewhere, "config", "--get", "branch." + branch + ".remote").ok()).isFalse();
  }

  @Test
  void changingTheCheckoutAtTheSameCommitInvalidatesTheReview() throws Exception {
    Changes.Review review = changes.review(worktree, base, scratch);
    Path message = Files.writeString(scratch.resolve("message"), "Fix\n");
    git(worktree, "switch", "--detach");
    assertThatThrownBy(() -> changes.commit(worktree, branch, review, base, message)).isInstanceOf(Changes.Stale.class);
    assertThat(TestRepos.head(worktree)).isEqualTo(base);
  }

  @Test
  void aCompetingCheckoutLockKeepsTheOriginalBranchAndIndex() throws Exception {
    Files.writeString(worktree.resolve("app.js"), "local edit\n");
    Changes.Review review = changes.review(worktree, base, scratch);
    Path message = Files.writeString(scratch.resolve("message"), "Fix\n");
    Path index = Path.of(git(worktree, "rev-parse", "--path-format=absolute", "--git-path", "index"));
    byte[] before = Files.readAllBytes(index);
    Path lock = Files.writeString(index.resolveSibling("index.lock"), "held by another git command");
    assertThatThrownBy(() -> changes.commit(worktree, branch, review, base, message)).isInstanceOf(GitRunner.GitException.class)
        .hasMessageContaining("index lock");
    assertThat(TestRepos.head(worktree)).isEqualTo(base);
    assertThat(Files.readAllBytes(index)).isEqualTo(before);
    assertThat(lock).hasContent("held by another git command");
  }

  @Test
  void aHandOffKeepsPartiallyStagedWorkEvenWhenOnlyTheIndexChangedAfterReview() throws Exception {
    Path remote = origin();
    Path file = worktree.resolve("app.js");
    Path message = Files.writeString(scratch.resolve("message"), "Fix\n");
    Files.writeString(file, "reviewed\n");
    Changes.Review review = changes.review(worktree, base, scratch);
    Files.writeString(file, "staged version\n");
    git(worktree, "add", "app.js");
    Files.writeString(file, "reviewed\n");
    assertThatThrownBy(() -> changes.handOff(worktree, branch, review, base, base, message))
        .hasMessageContaining("staged changes differ");
    assertThat(git(worktree, "show", ":app.js")).isEqualTo("staged version");
    assertThat(Files.readString(file)).isEqualTo("reviewed\n");
    assertThat(TestRepos.head(worktree)).isEqualTo(base);
    assertThat(TestRepos.GIT.run(remote, "rev-parse", "--verify", "refs/heads/" + branch).ok()).isFalse();

    git(worktree, "add", "app.js");
    String commit = changes.commit(worktree, branch, review, base, message);
    assertThat(git(worktree, "show", commit + ":app.js")).isEqualTo("reviewed");
  }

  @Test
  void aHandOffLeavesTheNativeMergesAutostashAndIndexAvailableToGit() throws Exception {
    commit(project, "new.txt", "from main\n", "advance main");
    Files.writeString(worktree.resolve("app.js"), "work before the merge\n");
    git(worktree, "merge", "--autostash", "--no-ff", "--no-commit", "main");
    String stash = git(worktree, "rev-parse", "MERGE_AUTOSTASH");
    String index = git(worktree, "write-tree");
    Changes.Review review = changes.review(worktree, base, scratch);
    Path message = Files.writeString(scratch.resolve("message"), "Finish merge\n");

    assertThatThrownBy(() -> changes.commit(worktree, branch, review, base, message)).hasMessageContaining("autostash");
    assertThat(TestRepos.head(worktree)).isEqualTo(base);
    assertThat(git(worktree, "rev-parse", "MERGE_AUTOSTASH")).isEqualTo(stash);
    assertThat(git(worktree, "write-tree")).isEqualTo(index);
    git(worktree, "merge", "--abort");
    assertThat(Files.readString(worktree.resolve("app.js"))).isEqualTo("work before the merge\n");
  }

  @Test
  void hooksTheAgentCouldHaveChangedNeverRunWhileTheRepositorysOwnDo() throws Exception {
    origin();
    Path marks = dir.resolve("marks.txt");
    for (String h : List.of("pre-commit", "commit-msg", "post-commit", "pre-push", "reference-transaction",
        "post-index-change")) {
      hook(worktree.resolve(".husky"), h, "husky " + h, marks);
    }
    Path common = Path.of(git(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    hook(common.resolve("hooks"), "pre-push", "own pre-push", marks);
    git(worktree, "config", "core.hooksPath", ".husky");
    Files.writeString(worktree.resolve("app.js"), "fixed\n");
    Path message = Files.writeString(scratch.resolve("message"), "PAY-311: Fix\n");

    Changes.Review r = changes.review(worktree, base, scratch);
    assertThat(r.hooks()).isEqualTo(worktree.resolve(".husky"));
    String sha = changes.handOff(worktree, branch, r, base, base, message);

    assertThat(Files.readAllLines(marks)).as("the worktree's hooks never ran, not even in the review")
        .containsExactly("own pre-push");

    // Hooks from outside the worktree are the person's own: git runs them as it always does.
    Files.delete(marks);
    Path mine = dir.resolve("my-hooks");
    hook(mine, "pre-push", "my pre-push", marks);
    git(worktree, "config", "core.hooksPath", mine.toString());
    Files.writeString(worktree.resolve("app.js"), "fixed twice\n");
    Changes.Review again = changes.review(worktree, base, scratch);
    assertThat(again.hooks()).isNull();
    changes.handOff(worktree, branch, again, base, sha, message);
    assertThat(Files.readAllLines(marks)).containsExactly("my pre-push");
  }

  @Test
  void hooksInsideTheWorktreeAreNamedAndAFailedPushSaysWhy() throws Exception {
    assertThat(changes.review(worktree, base, scratch).hooks()).isNull();
    git(worktree, "config", "core.hooksPath", ".husky/_");
    assertThat(changes.review(worktree, base, scratch).hooks()).isEqualTo(worktree.resolve(".husky/_"));
    git(worktree, "config", "core.hooksPath", dir.resolve("hooks").toString());
    assertThat(changes.review(worktree, base, scratch).hooks()).isNull();
    git(worktree, "config", "--unset", "core.hooksPath");

    Files.writeString(worktree.resolve("app.js"), "fixed\n");
    Changes.Review r = changes.review(worktree, base, scratch);
    Path message = Files.writeString(scratch.resolve("message"), "PAY-311: Fix\n");
    assertThatThrownBy(() -> changes.handOff(worktree, branch, r, base, base, message))
        .isInstanceOf(GitRunner.GitException.class).hasMessageContaining("could not push");
    assertThatThrownBy(() -> changes.handOff(worktree, "--force", r, base, base, message))
        .hasMessageContaining("not a branch name");
  }

  @Test
  void aMergeIntoABranchCheckedOutElsewhereFastForwardsThatCheckoutAndKeepsItsUncommittedWork() throws Exception {
    commit(project, "other.txt", "main moved on\n", "main moves on");
    String target = TestRepos.head(project);
    Files.writeString(project.resolve("README.md"), "my unsaved notes\n");
    Files.writeString(project.resolve("scratch.txt"), "untracked\n");
    String commit = reviewedCommit("app.js", "fixed\n");

    Changes.Merged m = changes.mergeInto(worktree, branch, commit, "main", target);

    assertThat(m.checkout()).isEqualTo(project);
    assertThat(TestRepos.head(project)).isEqualTo(m.sha());
    assertThat(git(project, "rev-list", "--parents", "-n", "1", m.sha())).isEqualTo(m.sha() + " " + target + " " + commit);
    assertThat(git(project, "log", "-1", "--format=%s", m.sha())).isEqualTo("Merge " + branch + " into main");
    assertThat(Files.readString(project.resolve("app.js"))).isEqualTo("fixed\n");
    assertThat(TestRepos.GIT.run(project, "status", "--porcelain").out()).as("the checkout keeps its own work, and only that")
        .isEqualTo(" M README.md\n?? scratch.txt\n");
    assertThat(TestRepos.head(worktree)).isEqualTo(commit);
    assertThatThrownBy(() -> changes.mergeInto(worktree, branch, commit, "main", m.sha()))
        .hasMessageContaining("has these changes already");
  }

  @Test
  void aMergeIntoABranchNobodyHasCheckedOutMovesThatBranchOnly() throws Exception {
    git(project, "branch", "release", base);
    String main = TestRepos.head(project);
    String commit = reviewedCommit("app.js", "fixed\n");

    Changes.Merged m = changes.mergeInto(worktree, branch, commit, "release", base);

    assertThat(m.checkout()).isNull();
    assertThat(git(project, "rev-parse", "release")).isEqualTo(m.sha());
    assertThat(git(project, "show", "release:app.js")).isEqualTo("fixed");
    assertThat(TestRepos.head(project)).isEqualTo(main);
    assertThat(git(project, "status", "--porcelain")).isEmpty();
  }

  @Test
  void aMergeChangesNothingWhenTheTargetMovedConflictsOrWouldOverwriteWorkInItsCheckout() throws Exception {
    String commit = reviewedCommit("app.js", "fixed\n");
    commit(project, "other.txt", "main moved on\n", "main moves on");
    String target = TestRepos.head(project);
    git(project, "branch", "release", base);
    git(project, "update-ref", "refs/heads/release", target, base);
    assertThatThrownBy(() -> changes.mergeInto(worktree, branch, commit, "release", base))
        .isInstanceOf(Changes.Stale.class);
    assertThat(git(project, "rev-parse", "release")).isEqualTo(target);

    Files.writeString(project.resolve("app.js"), "my own edit\n");
    assertThatThrownBy(() -> changes.mergeInto(worktree, branch, commit, "main", target))
        .hasMessageContaining("could not update main");
    assertThat(Files.readString(project.resolve("app.js"))).isEqualTo("my own edit\n");
    assertThat(TestRepos.head(project)).isEqualTo(target);

    commit(project, "app.js", "someone else's fix\n", "competing fix");
    String moved = TestRepos.head(project);
    assertThatThrownBy(() -> changes.mergeInto(worktree, branch, commit, "main", moved))
        .isInstanceOf(Changes.Conflict.class).hasMessageContaining("conflict with main in app.js")
        .satisfies(e -> assertThat(((Changes.Conflict) e).files()).containsExactly("app.js"));
    assertThat(TestRepos.head(project)).isEqualTo(moved);
    assertThatThrownBy(() -> changes.mergeInto(worktree, branch, commit, branch, commit))
        .hasMessageContaining("git doesn't take");
  }

  @Test
  void hooksInsideTheTargetsCheckoutNeverRunWhenGateRookMergesIntoIt() throws Exception {
    Path marks = dir.resolve("marks.txt");
    for (String h : List.of("post-merge", "reference-transaction", "post-checkout")) {
      hook(project.resolve(".husky"), h, "husky " + h, marks);
    }
    git(project, "config", "core.hooksPath", ".husky");
    String commit = reviewedCommit("app.js", "fixed\n");
    String target = TestRepos.head(project);

    changes.mergeInto(worktree, branch, commit, "main", target);

    assertThat(Files.exists(marks)).isFalse();
    assertThat(Files.readString(project.resolve("app.js"))).isEqualTo("fixed\n");
  }

  @Test
  void bringingInABranchThatMergesCleanlyCommitsTheMergeAndChecksItOut() throws Exception {
    String commit = reviewedCommit("app.js", "fixed\n");
    commit(project, "other.txt", "main moved on\n", "main moves on");
    String target = TestRepos.head(project);

    Changes.Brought b = changes.bringIn(worktree, branch, commit, "main", target);

    assertThat(b.conflicts()).isEmpty();
    assertThat(TestRepos.head(worktree)).isEqualTo(b.sha());
    assertThat(git(worktree, "rev-list", "--parents", "-n", "1", b.sha())).isEqualTo(b.sha() + " " + commit + " " + target);
    assertThat(git(worktree, "log", "-1", "--format=%s", b.sha())).isEqualTo("Merge main into " + branch);
    assertThat(Files.readString(worktree.resolve("other.txt"))).isEqualTo("main moved on\n");
    assertThat(TestRepos.GIT.run(worktree, "status", "--porcelain").out()).isEmpty();
    assertThat(changes.bringIn(worktree, branch, b.sha(), "main", target).sha()).as("it has main already")
        .isEqualTo(b.sha());
  }

  @Test
  void aBranchBroughtInWithConflictsWaitsForTheirMarkersToGoAndBecomesTheNextCommitsSecondParent() throws Exception {
    String commit = reviewedCommit("app.js", "task fix\n");
    commit(project, "app.js", "main fix\n", "competing fix");
    String target = TestRepos.head(project);

    Changes.Brought b = changes.bringIn(worktree, branch, commit, "main", target);

    assertThat(b.sha()).isNull();
    assertThat(b.conflicts()).containsExactly("app.js");
    assertThat(changes.mergingFrom(worktree)).isEqualTo(target);
    assertThat(Files.readString(worktree.resolve("app.js"))).contains("<<<<<<< HEAD", ">>>>>>> refs/heads/main");
    assertThatThrownBy(() -> changes.bringIn(worktree, branch, commit, "main", target))
        .hasMessageContaining("already waiting");
    Path message = Files.writeString(scratch.resolve("message"), "PAY-311: Fix\n");
    Changes.Review marked = changes.review(worktree, target, scratch);
    assertThatThrownBy(() -> changes.commit(worktree, branch, marked, List.of(commit, target), message))
        .hasMessageContaining("Conflict markers are still in app.js:1");

    Files.writeString(worktree.resolve("app.js"), "both fixes\n");
    Changes.Review resolved = changes.review(worktree, target, scratch);
    assertThatThrownBy(() -> changes.commit(worktree, branch, resolved, List.of(commit, target), message))
        .hasMessageContaining("stage each resolution");
    assertThat(changes.mergingFrom(worktree)).isEqualTo(target);
    git(worktree, "add", "app.js");
    String merge = changes.commit(worktree, branch, resolved, List.of(commit, target), message);

    assertThat(git(worktree, "rev-list", "--parents", "-n", "1", merge)).isEqualTo(merge + " " + commit + " " + target);
    assertThat(changes.mergingFrom(worktree)).isNull();
    assertThat(TestRepos.GIT.run(worktree, "status", "--porcelain").out()).isEmpty();
  }

  @Test
  void aBranchBroughtInWithConflictsCanBeCancelledAndAMovedBranchIsNotBroughtIn() throws Exception {
    String commit = reviewedCommit("app.js", "task fix\n");
    commit(project, "app.js", "main fix\n", "competing fix");
    String target = TestRepos.head(project);
    assertThatThrownBy(() -> changes.bringIn(worktree, branch, commit, "main", base)).isInstanceOf(Changes.Stale.class);
    assertThat(changes.mergingFrom(worktree)).isNull();

    changes.bringIn(worktree, branch, commit, "main", target);
    changes.abortBringIn(worktree, branch);

    assertThat(changes.mergingFrom(worktree)).isNull();
    assertThat(TestRepos.head(worktree)).isEqualTo(commit);
    assertThat(Files.readString(worktree.resolve("app.js"))).isEqualTo("task fix\n");
    assertThatThrownBy(() -> changes.abortBringIn(worktree, branch)).hasMessageContaining("No merge");
  }

  @Test
  void aHandOffThatTookInTheMovedBaseBranchAdvancesTheRemoteFromItsLastPush() throws Exception {
    Path remote = origin();
    Files.writeString(worktree.resolve("app.js"), "fixed\n");
    Changes.Review first = changes.review(worktree, base, scratch);
    Path message = Files.writeString(scratch.resolve("message"), "PAY-311: Fix\n");
    String pushed = changes.handOff(worktree, branch, first, base, base, message);
    commit(project, "other.txt", "main moved on\n", "main moves on");
    String target = TestRepos.head(project);
    changes.bringIn(worktree, branch, pushed, "main", target);

    Changes.Review again = changes.review(worktree, target, scratch);
    String next = changes.commit(worktree, branch, again, List.of(pushed, target), message);
    changes.push(worktree, branch, next, target);

    assertThat(git(remote, "rev-parse", branch)).isEqualTo(next);
    assertThat(git(remote, "rev-list", "--parents", "-n", "1", next)).isEqualTo(next + " " + pushed + " " + target);
  }

  /** The worktree's change to {@code file}, committed on the run's branch as a hand-off would. */
  private String reviewedCommit(String file, String text) throws Exception {
    Files.writeString(worktree.resolve(file), text);
    Changes.Review r = changes.review(worktree, base, scratch);
    Path message = Files.writeString(scratch.resolve("message"), "PAY-311: Fix\n");
    return changes.commit(worktree, branch, r, r.headSha(), message);
  }

  private Path origin() throws Exception {
    Path remote = Files.createDirectories(dir.resolve("remote.git"));
    git(remote, "init", "-q", "--bare");
    git(worktree, "remote", "add", "origin", remote.toString());
    return remote;
  }

  /** A hook that adds {@code mark} to {@code marks} when git runs it. */
  private static void hook(Path folder, String name, String mark, Path marks) throws Exception {
    Files.createDirectories(folder);
    Path hook = Files.writeString(folder.resolve(name), "#!/bin/sh\necho '" + mark + "' >> '" + marks + "'\n");
    assertThat(hook.toFile().setExecutable(true)).isTrue();
  }
}
