package com.gaterook.core.development.internal.git;

import static com.gaterook.core.development.internal.git.TestRepos.commit;
import static com.gaterook.core.development.internal.git.TestRepos.git;
import static com.gaterook.core.development.internal.git.TestRepos.head;
import static com.gaterook.core.development.internal.git.TestRepos.init;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.RunRepository;
import com.gaterook.core.development.internal.git.GitRunner.GitException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.UUID;
import java.util.concurrent.Executors;
import javax.tools.ToolProvider;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

@DisabledOnOs(OS.WINDOWS)
class TurboWorktreesTest {

  private static final String RUN = "dr_abcd1234efgh";
  private final String job = UUID.randomUUID().toString();
  private final TurboWorktrees workers = new TurboWorktrees(TestRepos.GIT);
  private final Worktrees trees = new Worktrees(TestRepos.GIT);
  @TempDir Path dir;
  private Path project;
  private Path parent;
  private RunRepository repository;

  @BeforeEach
  void prepare() throws Exception {
    project = init(dir.resolve("source")).toRealPath();
    Worktrees.Created task = trees.create(project, "main", "gaterook/example-1234");
    parent = task.worktree();
    repository = new RunRepository("1-source", project.toString(), parent.toString(), task.branch(), "main", task.baseSha());
  }

  @Test
  void workersStartAtTheCommittedTaskHeadAndKeepTestedChangesThroughExplicitAcknowledgment() throws Exception {
    commit(parent, "dependency", "needed by worker", "Prepare dependency");
    String base = head(parent);
    Files.writeString(parent.resolve("in-progress"), "private parent edit");
    Path sentinel = dir.resolve("hook-ran");
    Path hook = project.resolve(".git/hooks/post-checkout");
    Files.writeString(hook, "#!/bin/sh\ntouch '" + sentinel + "'\n");
    assertThat(hook.toFile().setExecutable(true)).isTrue();
    assertThat(workers.inspectIfPresent(RUN, job, repository)).isNull();

    TurboWorktrees.Created created = workers.provision(RUN, job, repository);
    Path checkout = created.worktree();
    assertThat(created.baseSha()).isEqualTo(base);
    assertThat(checkout.resolve("dependency")).hasContent("needed by worker");
    assertThat(checkout.resolve("in-progress")).doesNotExist();
    assertThat(sentinel).doesNotExist();
    assertThatThrownBy(() -> workers.provision(RUN, job, repository)).isInstanceOf(GitException.class);
    Files.setLastModifiedTime(checkout, FileTime.fromMillis(1_600_000_000_000L));
    Files.setLastModifiedTime(checkout.resolve(".git"), FileTime.fromMillis(1_600_000_000_000L));
    assertThat(workers.inspect(RUN, job, repository)).isEqualTo(created);

    commit(checkout, "worker-code", "first worker change", "Implement first part");
    Files.writeString(checkout.resolve("README.md"), "updated\n");
    Files.delete(checkout.resolve("dependency"));
    Files.writeString(checkout.resolve("added"), "new file");
    git(checkout, "add", "added");
    Files.writeString(checkout.resolve(".gitignore"), "build/\n");
    Files.createDirectory(checkout.resolve("build"));
    Path source = Files.writeString(checkout.resolve("WorkerPart.java"), "class WorkerPart { int result() { return 2; } }");
    assertThat(ToolProvider.getSystemJavaCompiler().run(null, null, null, "-d", checkout.resolve("build").toString(),
        source.toString())).isZero();
    TurboWorktrees.Checkpoint verified = workers.checkpoint(RUN, job, repository, base);
    assertThat(verified.diff()).contains("worker-code", "updated", "new file", "deleted file mode", "WorkerPart.java")
        .doesNotContain("WorkerPart.class");
    assertThat(verified.headSha()).isEqualTo(head(checkout)).isNotEqualTo(base);
    assertThat(workers.checkpoint(RUN, job, repository, base)).isEqualTo(verified);
    assertThat(checkout.resolve("build/WorkerPart.class")).isRegularFile();
    assertThat(head(parent)).isEqualTo(base);
    assertThat(parent.resolve("in-progress")).hasContent("private parent edit");
    assertThat(parent.resolve("added")).doesNotExist();

    assertThatThrownBy(() -> workers.dispose(RUN, job, repository, base)).isInstanceOf(GitException.class);
    Files.writeString(checkout.resolve("later"), "keep me");
    assertThatThrownBy(() -> workers.dispose(RUN, job, repository, verified.headSha())).isInstanceOf(GitException.class);
    assertThat(checkout.resolve("later")).hasContent("keep me");
    TurboWorktrees.Checkpoint last = workers.checkpoint(RUN, job, repository, base);
    workers.dispose(RUN, job, repository, last.headSha());
    workers.dispose(RUN, job, repository, last.headSha());
    assertThat(checkout).doesNotExist();
    assertThat(workers.inspectIfPresent(RUN, job, repository)).isNull();
    assertThat(git(project, "branch", "--list", verified.branch())).isEmpty();
    assertThat(parent.resolve("in-progress")).hasContent("private parent edit");
  }

  @Test
  void independentChecksUseTheExactRetainedImplementationBeforeItIsIntegrated() throws Exception {
    String checkJob = UUID.randomUUID().toString();
    String base = workers.coordinatorHead(RUN, job, repository);
    commit(parent, "later", "unrelated change", "Advance coordinator");
    var implement = workers.provisionAtCoordinatorCommit(RUN, job, repository, base);
    assertThat(implement.worktree().resolve("later")).doesNotExist();
    Files.writeString(implement.worktree().resolve("candidate"), "independent work");
    assertThatThrownBy(() -> workers.provisionFromCheckpoint(RUN, checkJob, repository, job, base))
        .isInstanceOf(GitException.class);
    var candidate = workers.checkpoint(RUN, job, repository, base);
    assertThatThrownBy(() -> workers.provisionAtCoordinatorCommit(RUN, checkJob, repository, candidate.headSha()))
        .hasMessageContaining("coordinator branch");
    assertThatThrownBy(() -> workers.provisionAtCoordinatorCommit(RUN, checkJob, repository, "HEAD"))
        .hasMessageContaining("coordinator branch");
    assertThatThrownBy(() -> workers.provisionFromCheckpoint(RUN, checkJob, repository, job, base))
        .hasMessageContaining("retained checkpoint changed");
    var review = workers.provisionFromCheckpoint(RUN, checkJob, repository, job, candidate.headSha());
    assertThat(review.baseSha()).isEqualTo(candidate.headSha());
    assertThat(review.worktree().resolve("candidate")).hasContent("independent work");
    assertThat(parent.resolve("candidate")).doesNotExist();
    var verified = workers.checkpointReadOnly(RUN, checkJob, repository, review.baseSha());
    assertThat(verified.headSha()).isEqualTo(candidate.headSha());
    assertThat(verified.diff()).isEmpty();
    assertThat(workers.checkpointReadOnly(RUN, checkJob, repository, review.baseSha())).isEqualTo(verified);
    workers.dispose(RUN, checkJob, repository, verified.headSha());
    assertThat(implement.worktree()).isDirectory();
    String correctionJob = UUID.randomUUID().toString();
    var correction = workers.provisionFromCheckpoint(RUN, correctionJob, repository, job, candidate.headSha());
    Files.writeString(correction.worktree().resolve("followup"), "second change");
    var corrected = workers.checkpoint(RUN, correctionJob, repository, correction.baseSha());
    assertThat(corrected.diff()).contains("followup").doesNotContain("independent work");
    var cumulative = workers.reviewRange(RUN, correctionJob, repository, base, corrected.headSha());
    assertThat(cumulative.diff()).contains("followup", "independent work");
    assertThat(cumulative.baseSha()).isEqualTo(base);
    assertThat(cumulative.headSha()).isEqualTo(corrected.headSha());
    assertThatThrownBy(() -> workers.reviewRange(RUN, correctionJob, repository, head(parent), corrected.headSha()))
        .hasMessageContaining("review range does not match");
    assertThatThrownBy(() -> workers.reviewRange(RUN, correctionJob, repository, base, candidate.headSha()))
        .hasMessageContaining("review range does not match");
    commit(implement.worktree(), "edited", "candidate advanced", "Advance implementation");
    assertThatThrownBy(() -> workers.provisionFromCheckpoint(RUN, checkJob, repository, job, candidate.headSha()))
        .hasMessageContaining("retained checkpoint changed");
  }

  @Test
  void readOnlyCheckpointRefusesSourceChangesAndIgnoredArtifactsWithoutStagingThem() throws Exception {
    commit(parent, ".gitignore", "out/\n", "Ignore build output");
    var assigned = workers.provision(RUN, job, repository);
    Path checkout = assigned.worktree();
    Path output = Files.createDirectory(checkout.resolve("out")).resolve("compiled");
    Files.writeString(output, "private compiler output");
    assertThatThrownBy(() -> workers.checkpointReadOnly(RUN, job, repository, assigned.baseSha()))
        .hasMessageContaining("read-only worker checkout changed");
    Files.delete(output);
    Files.delete(output.getParent());
    Files.writeString(checkout.resolve("README.md"), "edited");
    assertThatThrownBy(() -> workers.checkpointReadOnly(RUN, job, repository, assigned.baseSha()))
        .hasMessageContaining("read-only worker checkout changed");
    assertThat(git(checkout, "diff", "--cached", "--name-only")).isEmpty();
    assertThat(head(checkout)).isEqualTo(assigned.baseSha());
  }

  @Test
  void integratedRequiresTheExactCheckpointInTheTaskBranchEvenWhenThePatchWasAppliedManually() throws Exception {
    var worker = workers.provision(RUN, job, repository);
    Files.writeString(worker.worktree().resolve("worker.txt"), "worker code");
    var checkpoint = workers.checkpoint(RUN, job, repository, worker.baseSha());
    commit(parent, "worker.txt", "worker code", "Apply the change manually");
    assertThatThrownBy(() -> workers.requireIntegrated(RUN, job, repository, checkpoint.headSha()))
        .isInstanceOf(GitException.class).hasMessageContaining("Merge the exact worker checkpoint");
    assertThat(worker.worktree()).isDirectory();
    String parentHead = head(parent);
    git(parent, "replace", "--graft", parentHead, checkpoint.headSha());
    try {
      assertThatThrownBy(() -> workers.requireIntegrated(RUN, job, repository, checkpoint.headSha()))
          .isInstanceOf(GitException.class).hasMessageContaining("Merge the exact worker checkpoint");
    } finally {
      git(parent, "replace", "-d", parentHead);
    }
    git(parent, "merge", "--no-ff", "-m", "Merge worker checkpoint", worker.branch());
    assertThatThrownBy(() -> workers.requireIntegrated(RUN, job, repository, worker.baseSha()))
        .isInstanceOf(GitException.class).hasMessageContaining("current worker checkpoint");
    workers.requireIntegrated(RUN, job, repository, checkpoint.headSha());
    workers.dispose(RUN, job, repository, checkpoint.headSha());
    assertThat(worker.worktree()).doesNotExist();
    assertThat(parent.resolve("worker.txt")).hasContent("worker code");
  }

  @Test
  void concurrentWorkersHaveIndependentBranchesAndCollidingJobsCannotAdoptThem() throws Exception {
    String other = UUID.randomUUID().toString();
    try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
      var first = pool.submit(() -> workers.provision(RUN, job, repository));
      var second = pool.submit(() -> workers.provision(RUN, other, repository));
      var a = first.get();
      var b = second.get();
      assertThat(a.worktree()).isNotEqualTo(b.worktree());
      assertThat(a.branch()).isNotEqualTo(b.branch());
      Files.writeString(a.worktree().resolve("my-file"), "worker A");
      assertThat(b.worktree().resolve("my-file")).doesNotExist();
      assertThat(workers.inspectIfPresent("dr_efgh1234abcd", job, repository)).isNull();
      assertThatThrownBy(() -> workers.checkpoint(RUN, other, repository, "0".repeat(40))).isInstanceOf(GitException.class);
      assertThatThrownBy(() -> workers.provision(RUN, "../invalid", repository)).isInstanceOf(GitException.class);
    }
  }

  @Test
  void refusesToRemoveOrWriteThroughAReplacedCheckoutOrRef() throws Exception {
    var a = workers.provision(RUN, job, repository);
    var reviewed = workers.checkpoint(RUN, job, repository, a.baseSha());
    Path moved = dir.resolve("original-checkout");
    Files.move(a.worktree(), moved);
    Path external = Files.createDirectory(dir.resolve("sentinel"));
    Path keep = Files.writeString(external.resolve("keep"), "survives");
    Files.createSymbolicLink(a.worktree(), external);
    assertThatThrownBy(() -> workers.inspect(RUN, job, repository)).isInstanceOf(GitException.class);
    assertThatThrownBy(() -> workers.dispose(RUN, job, repository, reviewed.headSha())).isInstanceOf(GitException.class);
    assertThat(keep).hasContent("survives");
    Files.delete(a.worktree());
    Files.createDirectory(a.worktree());
    Files.copy(moved.resolve(".git"), a.worktree().resolve(".git"));
    Path unrelated = Files.writeString(a.worktree().resolve("unrelated"), "private user data");
    assertThatThrownBy(() -> workers.dispose(RUN, job, repository, reviewed.headSha())).isInstanceOf(GitException.class);
    assertThat(unrelated).hasContent("private user data");
    Files.delete(unrelated);
    Files.delete(a.worktree().resolve(".git"));
    Files.delete(a.worktree());
    Files.move(moved, a.worktree());
    git(project, "symbolic-ref", "refs/heads/" + a.branch(), "refs/heads/main");
    assertThatThrownBy(() -> workers.checkpoint(RUN, job, repository, a.baseSha())).isInstanceOf(GitException.class);
    assertThatThrownBy(() -> workers.dispose(RUN, job, repository, reviewed.headSha())).isInstanceOf(GitException.class);
    assertThat(head(project)).isEqualTo(a.baseSha());
    assertThat(keep).hasContent("survives");
  }

  @Test
  void stoppedRunDiscardRemovesOwnedDirtyFilesAndReferencesAndCanResumeAfterGitRemoval() throws Exception {
    var created = workers.provision(RUN, job, repository);
    Path dirty = Files.writeString(created.worktree().resolve("unfinished"), "worker changes");
    git(created.worktree(), "add", "unfinished");
    Files.writeString(dirty, "interrupted edit");
    Path privateFile = Files.writeString(dir.resolve("outside"), "independent");
    Files.createSymbolicLink(created.worktree().resolve("outside-link"), privateFile);
    assertThatThrownBy(() -> workers.discard(RUN, job, repository, "0".repeat(40), null)).isInstanceOf(GitException.class);
    assertThatThrownBy(() -> workers.discard(RUN, job, repository, created.baseSha(), created.baseSha())).isInstanceOf(GitException.class);
    assertThat(dirty).hasContent("interrupted edit");
    workers.discard(RUN, job, repository, created.baseSha(), null);
    workers.discard(RUN, job, repository, created.baseSha(), null);
    assertThat(created.worktree()).doesNotExist();
    assertThat(git(project, "branch", "--list", created.branch())).isEmpty();
    assertThat(privateFile).hasContent("independent");
    assertThat(head(parent)).isEqualTo(created.baseSha());

    String interrupted = UUID.randomUUID().toString();
    var next = workers.provision(RUN, interrupted, repository);
    var checkpoint = workers.checkpoint(RUN, interrupted, repository, next.baseSha());
    git(project, "worktree", "remove", next.worktree().toString());
    workers.discard(RUN, interrupted, repository, next.baseSha(), checkpoint.headSha());
    assertThat(workers.inspectIfPresent(RUN, interrupted, repository)).isNull();
    workers.discard(RUN, UUID.randomUUID().toString(), repository, null, null);
  }

  @Test
  void stoppedRunDiscardPreservesOtherRepositoriesReplacedCheckoutsAndChangedRecordedTips() throws Exception {
    var created = workers.provision(RUN, job, repository);
    Path nested = init(created.worktree().resolve("separate"));
    assertThatThrownBy(() -> workers.discard(RUN, job, repository, null, null)).hasMessageContaining("another repository");
    assertThat(nested.resolve("README.md")).isRegularFile();
    Files.move(nested, dir.resolve("other-project"));
    Path bare = created.worktree().resolve("other-bare");
    git(created.worktree(), "init", "--bare", bare.toString());
    assertThatThrownBy(() -> workers.discard(RUN, job, repository, null, null)).hasMessageContaining("nested Git repository");
    Files.move(bare, dir.resolve("preserved-bare"));
    Path registered = created.worktree().resolve("other-worktree");
    git(project, "worktree", "add", "-b", "unrelated", registered.toString());
    String gitfile = Files.readString(registered.resolve(".git"));
    Files.delete(registered.resolve(".git"));
    assertThatThrownBy(() -> workers.discard(RUN, job, repository, null, null)).hasMessageContaining("Another registered worktree");
    assertThat(registered.resolve("README.md")).isRegularFile();
    Files.writeString(registered.resolve(".git"), gitfile);
    git(project, "worktree", "remove", registered.toString());
    git(project, "worktree", "lock", created.worktree().toString());
    assertThatThrownBy(() -> workers.discard(RUN, job, repository, null, null)).isInstanceOf(GitException.class);
    git(project, "worktree", "unlock", created.worktree().toString());
    Path original = dir.resolve("actual-worker");
    Files.move(created.worktree(), original);
    Files.createDirectory(created.worktree());
    Files.copy(original.resolve(".git"), created.worktree().resolve(".git"));
    Path unrelated = Files.writeString(created.worktree().resolve("unrelated"), "private");
    assertThatThrownBy(() -> workers.discard(RUN, job, repository, null, null)).isInstanceOf(GitException.class);
    assertThat(unrelated).hasContent("private");
    Files.move(created.worktree(), dir.resolve("preserved-folder"));
    Files.move(original, created.worktree());
    var result = workers.checkpoint(RUN, job, repository, created.baseSha());
    commit(created.worktree(), "later", "user edit", "Change saved worker");
    assertThatThrownBy(() -> workers.discard(RUN, job, repository, created.baseSha(), result.headSha())).isInstanceOf(GitException.class);
    assertThat(created.worktree().resolve("later")).hasContent("user edit");
  }

  @Test
  void restartCanRecoverAnIntactCheckoutAndRetryAcknowledgmentAfterTheGitRemoval() throws Exception {
    var worker = workers.provision(RUN, job, repository);
    var afterRestart = new TurboWorktrees(TestRepos.GIT);
    assertThat(afterRestart.inspectIfPresent(RUN, job, repository)).isEqualTo(worker);
    var result = afterRestart.checkpoint(RUN, job, repository, worker.baseSha());
    git(project, "worktree", "remove", worker.worktree().toString());
    assertThatThrownBy(() -> afterRestart.inspectIfPresent(RUN, job, repository)).isInstanceOf(GitException.class);
    afterRestart.dispose(RUN, job, repository, result.headSha());
    assertThat(afterRestart.inspectIfPresent(RUN, job, repository)).isNull();
  }

  @Test
  void aWorkerOnASecondRepositoryStaysOutsideTheCoordinatorsMultiRepositoryWorkspace() throws Exception {
    Path secondary = init(dir.resolve("other-source")).toRealPath();
    commit(secondary, "secondary-code", "from second repository", "Second project");
    Path workspace = trees.workspace(project, "gaterook/multi-9777");
    Worktrees.Created member = trees.createIn(secondary, "main", "gaterook/multi-9777", workspace, "2-other");
    RunRepository selected = new RunRepository("2-other", secondary.toString(), member.worktree().toString(),
        member.branch(), member.baseBranch(), member.baseSha());
    var worker = workers.provision(RUN, job, selected);
    assertThat(worker.worktree().startsWith(workspace)).isFalse();
    assertThat(worker.worktree().resolve("secondary-code")).hasContent("from second repository");
    assertThat(git(project, "branch", "--list", worker.branch())).isEmpty();
    assertThat(git(secondary, "branch", "--list", worker.branch())).contains(worker.branch());
    assertThatThrownBy(() -> workers.inspect(RUN, job, repository)).isInstanceOf(GitException.class);
  }

  @Test
  void preservesStagedAndUnstagedVersionsAndRefusesConfiguredExternalFilters() throws Exception {
    var a = workers.provision(RUN, job, repository);
    var initial = workers.checkpoint(RUN, job, repository, a.baseSha());
    git(a.worktree(), "update-index", "--assume-unchanged", "README.md");
    Files.writeString(a.worktree().resolve("README.md"), "hidden");
    assertThatThrownBy(() -> workers.dispose(RUN, job, repository, initial.headSha())).hasMessageContaining("hides working files");
    git(a.worktree(), "update-index", "--no-assume-unchanged", "README.md");
    Files.writeString(a.worktree().resolve("README.md"), "staged");
    git(a.worktree(), "add", "README.md");
    Files.writeString(a.worktree().resolve("README.md"), "unstaged");
    assertThatThrownBy(() -> workers.checkpoint(RUN, job, repository, a.baseSha())).hasMessageContaining("partially staged");
    assertThat(git(a.worktree(), "show", ":README.md")).isEqualTo("staged");
    assertThat(a.worktree().resolve("README.md")).hasContent("unstaged");
    git(project, "config", "filter.custom.clean", "false");
    assertThatThrownBy(() -> workers.provision(RUN, UUID.randomUUID().toString(), repository)).hasMessageContaining("external Git filters");
  }
}
