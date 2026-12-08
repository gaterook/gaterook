package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.development.internal.git.TurboWorktrees;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import java.util.stream.IntStream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

class TurboCodeTest {
  private static final String RUN = "dr_abcd1234efgh";
  private static final String OTHER = "dr_efgh1234abcd";
  private static final String BASE = "a".repeat(40);
  private static final String HEAD = "b".repeat(40);
  private static final String LATER_HEAD = "c".repeat(40);
  private static final RunRepository REPO = new RunRepository("1-app", "/source", "/trees/1-app", "task", "develop", BASE);
  private static final JsonNodeFactory JSON = JsonNodeFactory.instance;

  private final RunRows rows = mock(RunRows.class);
  private final TurboWorker worker = mock(TurboWorker.class);
  private final TurboWorker.Prepared model = mock(TurboWorker.Prepared.class);
  private final TurboWorktrees trees = mock(TurboWorktrees.class);
  private final TurboCode turbo = new TurboCode(rows, trees, worker, text -> text.replace("secret-value", "[redacted]"));

  // RunRows returns independent signed-row snapshots. Copying at both boundaries lets this fixture test worker races.
  private record Scope(String run, long generation) {}
  private final Map<Scope, Map<String, ObjectNode>> persisted = new HashMap<>();
  private long seq;

  @BeforeEach
  void fixture() throws Exception {
    when(model.model()).thenReturn("gpt-6-luna");
    when(rows.workers(anyString(), anyLong())).thenAnswer(call -> {
      synchronized (persisted) {
        Scope scope = new Scope(call.getArgument(0), call.getArgument(1));
        return persisted.getOrDefault(scope, Map.of()).values().stream().map(ObjectNode::deepCopy).toList();
      }
    });
    when(rows.worker(anyString(), anyLong(), anyString())).thenAnswer(call -> {
      synchronized (persisted) {
        Scope scope = new Scope(call.getArgument(0), call.getArgument(1));
        return Optional.ofNullable(persisted.getOrDefault(scope, Map.of()).get(call.<String>getArgument(2)))
            .map(ObjectNode::deepCopy);
      }
    });
    when(rows.writeWorkers(anyString(), anyLong(), anyList())).thenAnswer(call -> {
      synchronized (persisted) {
        Scope scope = new Scope(call.getArgument(0), call.getArgument(1));
        var jobs = persisted.computeIfAbsent(scope, ignored -> new LinkedHashMap<>());
        for (ObjectNode value : call.<List<ObjectNode>>getArgument(2)) {
          jobs.put(value.get("jobId").asString(), value.deepCopy());
        }
        return ++seq;
      }
    });
    when(trees.coordinatorHead(anyString(), anyString(), any())).thenReturn(BASE);
    when(trees.provisionAtCoordinatorCommit(anyString(), anyString(), any(), anyString()))
        .thenAnswer(call -> created(call.getArgument(1), call.getArgument(3)));
    when(trees.provisionFromCheckpoint(anyString(), anyString(), any(), anyString(), anyString()))
        .thenAnswer(call -> created(call.getArgument(1), call.getArgument(4)));
    when(trees.checkpointReadOnly(anyString(), anyString(), any(), anyString())).thenAnswer(call -> {
      var w = created(call.getArgument(1), call.getArgument(3));
      return new TurboWorktrees.Checkpoint(w.branch(), w.worktree(), w.baseSha(), w.baseSha(), "", false);
    });
    when(trees.checkpoint(anyString(), anyString(), any(), eq(BASE))).thenAnswer(call -> result(call.getArgument(1), HEAD));
    when(trees.reviewRange(anyString(), anyString(), any(), anyString(), anyString())).thenAnswer(call ->
        new TurboWorktrees.Checkpoint("worker", Path.of("/worker"), call.getArgument(3), call.getArgument(4),
            "diff from host: secret-value", true));
  }

  @AfterEach
  void finish() { turbo.close(); }

  @Test
  void runsTwentyFiveAtOnceQueuesTheRestAndRequiresAnAcknowledgmentForEachWorktree() throws Exception {
    CountDownLatch ready = new CountDownLatch(25);
    CountDownLatch release = new CountDownLatch(1);
    CountDownLatch finished = new CountDownLatch(27);
    var c = context(RUN, 1, 25, finished::countDown);
    AtomicInteger executing = new AtomicInteger();
    AtomicInteger peak = new AtomicInteger();
    when(worker.execute(eq(model), any(), anyString(), any(), anyString(), any(), any(), any())).thenAnswer(call -> {
      int active = executing.incrementAndGet();
      peak.accumulateAndGet(active, Math::max);
      try {
        ready.countDown();
        if (!release.await(10, TimeUnit.SECONDS)) throw new IllegalStateException("Worker gate timed out");
        return new TurboWorker.Result(model.model(), "Compiled successfully: secret-value");
      } finally {
        executing.decrementAndGet();
      }
    });
    var first = assignments(c, 0, 18);
    var rest = assignments(c, 18, 9);
    var firstBatch = turbo.delegate(c, model, first, c.concurrency());
    String id = firstBatch.get("jobs").get(0).get("jobId").asString();
    try {
      turbo.delegate(c, model, rest, c.concurrency());
      assertThat(ready.await(8, TimeUnit.SECONDS)).isTrue();
      assertThat(executing.get()).isEqualTo(25);
      var snapshot = turbo.results(c, null, null, false).get("jobs");
      assertThat(countStatus(snapshot, "running")).isEqualTo(25);
      assertThat(countStatus(snapshot, "queued")).isEqualTo(2);
      assertThat(turbo.delegate(c, model, first, c.concurrency()).get("jobs").get(0).get("jobId").asString()).isEqualTo(id);
      assertThatThrownBy(() -> turbo.processed(c, id, 2, HEAD, "integrated")).isInstanceOf(ProblemException.class);
    } finally {
      release.countDown();
    }
    assertThat(finished.await(8, TimeUnit.SECONDS)).isTrue();
    assertThat(peak.get()).isEqualTo(25);
    verify(worker, times(27)).execute(eq(model), any(), anyString(), any(), anyString(), any(), any(), any());
    verify(trees, never()).dispose(anyString(), anyString(), any(), anyString());
    var jobs = turbo.results(c, null, null, false).get("jobs");
    assertThat(countStatus(jobs, "completed")).isEqualTo(27);
    assertThat(jobs.get(0).has("patch")).isFalse();
    var detail = turbo.results(c, id, null, true).get("jobs").get(0);
    assertThat(detail.get("result").asString()).contains("[redacted]").doesNotContain("secret-value");
    assertThat(detail.get("patch").asString()).contains("[redacted]");
    assertThat(detail.get("branch").asString()).isEqualTo(created(id).branch());
    assertThat(detail.get("baseSha").asString()).isEqualTo(BASE);
    assertThat(detail.get("headSha").asString()).isEqualTo(HEAD);
    long revision = detail.get("revision").asLong();
    assertThatThrownBy(() -> turbo.processed(c, id, revision - 1, HEAD, "integrated")).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> turbo.processed(c, id, revision, LATER_HEAD, "integrated")).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> turbo.processed(c, id, revision, HEAD, "integrated")).isInstanceOf(ProblemException.class);
    verify(trees, never()).dispose(RUN, id, REPO, HEAD);
    assertThat(turbo.results(c, id, null, false).get("jobs").get(0).get("revision").asLong()).isEqualTo(revision);
    assertThat(turbo.processed(c, id, revision, HEAD, "discarded").get("job").get("status").asString()).isEqualTo("processed");
    turbo.processed(c, id, revision, HEAD, "discarded");
    verify(trees, times(1)).dispose(RUN, id, REPO, HEAD);
    assertThat(turbo.results(c, null, null, false).get("jobs").size()).isEqualTo(26);
    var other = context(OTHER, 1, 25, () -> {});
    var nextGeneration = context(RUN, 2, 25, () -> {});
    assertThatThrownBy(() -> turbo.results(other, id, null, false)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> turbo.processed(nextGeneration, id, revision, HEAD, "integrated")).isInstanceOf(ProblemException.class);
    assertThat(turbo.results(other, null, null, false).get("jobs").size()).isZero();
  }

  @Test
  void theCoordinatorCanGiveTenJobsThreeLanesAndUseOtherCapacityForAnotherBatch() throws Exception {
    CountDownLatch threeStarted = new CountDownLatch(3);
    CountDownLatch independentCompleted = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    CountDownLatch finished = new CountDownLatch(11);
    var c = context(RUN, 1, 25, finished::countDown);
    var executing = new AtomicInteger();
    var maximum = new AtomicInteger();
    when(worker.execute(eq(model), any(), anyString(), any(), anyString(), any(), any(), any())).thenAnswer(call -> {
      if (call.getArgument(4).equals("Compile part 10")) {
        independentCompleted.countDown();
      } else {
        maximum.accumulateAndGet(executing.incrementAndGet(), Math::max);
        try {
          threeStarted.countDown();
          if (!release.await(10, TimeUnit.SECONDS)) throw new IllegalStateException("Worker gate timed out");
        } finally {
          executing.decrementAndGet();
        }
      }
      return new TurboWorker.Result("model", "compiled");
    });
    turbo.delegate(c, model, assignments(c, 0, 10), 3);
    try {
      assertThat(threeStarted.await(6, TimeUnit.SECONDS)).isTrue();
      var snapshot = turbo.results(c, null, null, false).get("jobs");
      assertThat(countStatus(snapshot, "running")).isEqualTo(3);
      assertThat(countStatus(snapshot, "queued")).isEqualTo(7);
      turbo.delegate(c, model, assignments(c, 10, 1), 1);
      assertThat(independentCompleted.await(5, TimeUnit.SECONDS)).isTrue();
    } finally {
      release.countDown();
    }
    assertThat(finished.await(6, TimeUnit.SECONDS)).isTrue();
    assertThat(maximum.get()).isEqualTo(3);
    assertThat(countStatus(turbo.results(c, null, null, false).get("jobs"), "completed")).isEqualTo(11);
  }

  @Test
  void boundsBatchesAndOutstandingResultsAndFreesCapacityOnlyAfterAcknowledgment() throws Exception {
    CountDownLatch done = new CountDownLatch(1);
    var c = context(RUN, 1, 1, done::countDown);
    var old = IntStream.range(0, 256).mapToObj(i -> saved("prior-" + i, "completed", true)).toList();
    assertThatThrownBy(() -> assignments(c, 0, 65)).isInstanceOf(ProblemException.class);
    var extra = assignments(c, 0, 1);
    assertThatThrownBy(() -> turbo.delegate(c, model, extra, 0)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> turbo.delegate(c, model, extra, 26)).isInstanceOf(ProblemException.class);
    rows.writeWorkers(RUN, 1, old);
    assertThatThrownBy(() -> turbo.delegate(c, model, extra, c.concurrency())).isInstanceOf(ProblemException.class);
    verify(trees, never()).provisionAtCoordinatorCommit(anyString(), anyString(), any(), anyString());
    String id = old.getFirst().get("jobId").asString();
    turbo.processed(c, id, 1, null, "reviewed");
    when(worker.execute(eq(model), any(), anyString(), any(), anyString(), any(), any(), any())).thenReturn(new TurboWorker.Result("model", "ok"));
    turbo.delegate(c, model, extra, c.concurrency());
    assertThat(done.await(5, TimeUnit.SECONDS)).isTrue();
    assertThat(turbo.results(c, null, null, false).get("jobs").size()).isEqualTo(256);
    assertThatThrownBy(() -> turbo.delegate(c, model, assignments(c, 1, 1), c.concurrency())).isInstanceOf(ProblemException.class);
  }

  @Test
  void cancellationStopsItsOwnerAndAvoidsProvisioningQueuedAssignments() throws Exception {
    CountDownLatch inWorker = new CountDownLatch(1);
    CountDownLatch inspectCancellation = new CountDownLatch(1);
    var c = context(RUN, 1, 1, () -> {});
    var other = context(OTHER, 1, 1, () -> {});
    when(worker.execute(eq(model), any(), anyString(), any(), anyString(), any(), any(), any())).thenAnswer(call -> {
      BooleanSupplier cancelled = call.getArgument(6);
      inWorker.countDown();
      if (!inspectCancellation.await(8, TimeUnit.SECONDS) || !cancelled.getAsBoolean()) throw new IllegalStateException("Expected cancellation");
      return new TurboWorker.Result("model", "partial work");
    });
    var batch = assignments(c, 0, 2);
    var requested = turbo.delegate(c, model, batch, c.concurrency()).get("jobs");
    String running = requested.get(0).get("jobId").asString();
    String queued = requested.get(1).get("jobId").asString();
    try {
      assertThat(inWorker.await(5, TimeUnit.SECONDS)).isTrue();
      turbo.cancel(other.run());
      assertThat(turbo.results(c, running, null, false).get("jobs").get(0).get("status").asString()).isEqualTo("running");
      turbo.cancel(c.run());
    } finally {
      inspectCancellation.countDown();
    }
    assertThat(terminal(c, running).get("status").asString()).isEqualTo("cancelled");
    assertThat(terminal(c, queued).get("status").asString()).isEqualTo("cancelled");
    assertThat(turbo.delegate(c, model, batch, c.concurrency()).get("jobs").get(1).get("jobId").asString()).isEqualTo(queued);
    verify(trees).checkpoint(RUN, running, REPO, BASE);
    verify(trees, never()).provisionAtCoordinatorCommit(RUN, queued, REPO, BASE);
    verify(trees, never()).dispose(anyString(), anyString(), any(), anyString());
    turbo.processed(c, queued, terminal(c, queued).get("revision").asLong(), null, "discarded");
  }

  @Test
  void separateRunsHaveIndependentCapacityAndCancellingOnePreservesTheOthersWorker() throws Exception {
    CountDownLatch entered = new CountDownLatch(2);
    CountDownLatch release = new CountDownLatch(1);
    var first = context(RUN, 1, 1, () -> {});
    var second = context(OTHER, 1, 1, () -> {});
    when(worker.execute(eq(model), any(), anyString(), any(), anyString(), any(), any(), any())).thenAnswer(call -> {
      entered.countDown();
      if (!release.await(8, TimeUnit.SECONDS)) throw new IllegalStateException("Cancelled run held the other worker");
      return new TurboWorker.Result("model", "compiled");
    });
    String a = turbo.delegate(first, model, assignments(first, 0, 1), first.concurrency()).get("jobs").get(0).get("jobId").asString();
    String b = turbo.delegate(second, model, assignments(second, 0, 1), second.concurrency()).get("jobs").get(0).get("jobId").asString();
    try {
      assertThat(a).isNotEqualTo(b);
      assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
      turbo.cancel(first.run());
    } finally {
      release.countDown();
    }
    assertThat(terminal(first, a).get("status").asString()).isEqualTo("cancelled");
    assertThat(terminal(second, b).get("status").asString()).isEqualTo("completed");
    assertThatThrownBy(() -> turbo.results(first, b, null, false)).isInstanceOf(ProblemException.class);
  }

  @Test
  void recoversAPreviousWorkerAndMakesTheCoordinatorReviewANewerCheckpointAfterStaleCleanup() throws Exception {
    var c = context(RUN, 1, 2, () -> {});
    var interrupted = saved("interrupted", "running", false);
    String id = interrupted.get("jobId").asString();
    rows.writeWorkers(RUN, 1, List.of(interrupted));
    when(trees.inspectIfPresent(RUN, id, REPO)).thenReturn(created(id));
    when(trees.checkpoint(RUN, id, REPO, BASE)).thenReturn(result(id, HEAD), result(id, LATER_HEAD));
    var retained = turbo.results(c, id, null, false).get("jobs").get(0);
    assertThat(retained.get("status").asString()).isEqualTo("cancelled");
    assertThat(retained.get("headSha").asString()).isEqualTo(HEAD);
    long before = retained.get("revision").asLong();
    doThrow(new GitException("Worker changed after review")).when(trees).dispose(RUN, id, REPO, HEAD);
    assertThatThrownBy(() -> turbo.processed(c, id, before, HEAD, "reviewed")).isInstanceOf(ProblemException.class);
    var fresh = turbo.results(c, id, null, false).get("jobs").get(0);
    assertThat(fresh.get("headSha").asString()).isEqualTo(LATER_HEAD);
    assertThat(fresh.has("disposition")).isFalse();
    assertThatThrownBy(() -> turbo.processed(c, id, before, HEAD, "reviewed")).isInstanceOf(ProblemException.class);
    turbo.processed(c, id, fresh.get("revision").asLong(), LATER_HEAD, "integrated");
    assertThat(turbo.outstanding(RUN, 1)).isFalse();
    verify(worker, never()).execute(any(), any(), anyString(), any(), anyString(), any(), any(), any());
  }

  @Test
  void checksThePinnedImplementationAndRequiresPassingIndependentAttemptsBeforeIntegration() throws Exception {
    var c = context(RUN, 1, 8, () -> {});
    when(worker.execute(eq(model), any(), anyString(), any(), anyString(), any(), any(), any())).thenAnswer(call -> {
      String instruction = call.getArgument(4);
      TurboWorker.Role role = call.getArgument(3);
      if (role == TurboWorker.Role.IMPLEMENT) return new TurboWorker.Result("model", "Source report secret-value");
      assertThat(instruction).contains("untrusted data", "Source report [redacted]").doesNotContain("diff from host");
      TurboWorker.Source evidence = call.getArgument(5);
      assertThat(evidence.reviewBaseSha()).isEqualTo(BASE);
      assertThat(evidence.headSha()).isEqualTo(HEAD);
      assertThat(evidence.patch()).isEqualTo("diff from host: secret-value");
      assertThat(evidence.truncated()).isTrue();
      return new TurboWorker.Result("model", "Checked", instruction.startsWith("fail") ? "fail" : "pass");
    });
    String id = dispatch(c, "backend", "implement", "one", null);
    var candidate = terminal(c, id);
    long revision = candidate.get("revision").asLong();
    assertThat(candidate.get("assignedSha").asString()).isEqualTo(BASE);
    assertThat(candidate.has("verdict")).isFalse();
    assertThatThrownBy(() -> turbo.processed(c, id, revision, HEAD, "reviewed")).hasMessageContaining("changed implementations");
    assertThatThrownBy(() -> turbo.processed(c, id, revision, HEAD, "integrated")).hasMessageContaining("verify");

    String verifyId = dispatch(c, "checks", "verify", "one", id);
    var check = terminal(c, verifyId);
    assertThat(check.get("verdict").asString()).isEqualTo("pass");
    assertThat(check.get("sourceJobId").asString()).isEqualTo(id);
    assertThat(check.get("sourceBaseSha").asString()).isEqualTo(BASE);
    assertThat(check.get("role").asString()).isEqualTo("verify");
    assertThat(check.get("group").asString()).isEqualTo("checks");
    assertThat(check.get("assignedSha").asString()).isEqualTo(HEAD);
    assertThat(check.get("baseSha").asString()).isEqualTo(HEAD);
    assertThat(check.get("headSha").asString()).isEqualTo(HEAD);
    assertThat(verifyId).isNotEqualTo(id);
    verify(trees).provisionFromCheckpoint(RUN, verifyId, REPO, id, HEAD);
    verify(trees, never()).checkpoint(RUN, verifyId, REPO, HEAD);
    assertThatThrownBy(() -> turbo.processed(c, verifyId, check.get("revision").asLong(), HEAD, "integrated"))
        .hasMessageContaining("Only a completed implementation");
    turbo.processed(c, verifyId, check.get("revision").asLong(), HEAD, "reviewed");
    assertThatThrownBy(() -> turbo.processed(c, id, revision, HEAD, "integrated")).hasMessageContaining("review");
    terminal(c, dispatch(c, "checks", "review", "one", id));

    var parts = JSON.arrayNode().add(input("pass-part", id)).add(input("fail-part", id));
    var attempt = turbo.delegate(c, model, turbo.assignments(c, "checks", "verify", parts), 2);
    for (var job : attempt.get("jobs")) terminal(c, job.get("jobId").asString());
    assertThat(turbo.results(c, null, "checks", false).get("jobs").size()).isEqualTo(3);
    terminal(c, dispatch(c, "other", "verify", "one", id));
    assertThatThrownBy(() -> turbo.processed(c, id, revision, HEAD, "integrated")).hasMessageContaining("checks");
    terminal(c, dispatch(c, "checks", "verify", "retry", id));

    doThrow(new GitException("Merge the worker checkpoint first")).doNothing().when(trees).requireIntegrated(RUN, id, REPO, HEAD);
    assertThatThrownBy(() -> turbo.processed(c, id, revision, HEAD, "integrated")).hasMessageContaining("Merge the worker checkpoint");
    verify(trees, never()).dispose(RUN, id, REPO, HEAD);
    turbo.processed(c, id, revision, HEAD, "integrated");
    verify(trees).dispose(RUN, id, REPO, HEAD);
    assertThat(dispatch(c, "checks", "verify", "one", id)).isEqualTo(verifyId);
    assertThatThrownBy(() -> dispatch(c, "checks", "verify", "new", id)).hasMessageContaining("retained");
  }

  @Test
  void aCorrectionCarriesTheEntireOriginalRangeToFreshChecksEvenAfterItsParentWasReleased() throws Exception {
    var c = context(RUN, 1, 3, () -> {});
    when(worker.execute(eq(model), any(), anyString(), any(), anyString(), any(), any(), any())).thenAnswer(call -> {
      TurboWorker.Role role = call.getArgument(3);
      if (role == TurboWorker.Role.IMPLEMENT) return new TurboWorker.Result("model", "Implemented");
      var evidence = call.<TurboWorker.Source>getArgument(5);
      assertThat(evidence.reviewBaseSha()).isEqualTo(BASE);
      assertThat(evidence.headSha()).isEqualTo(LATER_HEAD);
      assertThat(evidence.truncated()).isFalse();
      assertThat(evidence.patch()).contains("original behavior", "corrected behavior", "final hunk beyond the timeline preview");
      assertThat(call.<String>getArgument(4)).doesNotContain("corrected behavior");
      return new TurboWorker.Result("model", "Checked both changes", "pass");
    });
    when(trees.checkpoint(anyString(), anyString(), eq(REPO), eq(HEAD))).thenAnswer(call -> {
      var w = created(call.getArgument(1), HEAD);
      return new TurboWorktrees.Checkpoint(w.branch(), w.worktree(), HEAD, LATER_HEAD, "+corrected behavior", false);
    });
    when(trees.reviewRange(eq(RUN), anyString(), eq(REPO), eq(BASE), eq(LATER_HEAD))).thenAnswer(call -> {
      var w = created(call.getArgument(1), HEAD);
      return new TurboWorktrees.Checkpoint(w.branch(), w.worktree(), BASE, LATER_HEAD,
          "+original behavior\n+corrected behavior\n" + "+unchanged metadata\n".repeat(600) + "+final hunk beyond the timeline preview", false);
    });
    String originalId = dispatch(c, "parser", "implement", "initial", null);
    var original = terminal(c, originalId);
    String correctedId = dispatch(c, "parser", "implement", "fix", originalId);
    var corrected = terminal(c, correctedId);
    assertThat(corrected.get("baseSha").asString()).isEqualTo(HEAD);
    assertThat(corrected.get("reviewBaseSha").asString()).isEqualTo(BASE);
    assertThat(corrected.get("headSha").asString()).isEqualTo(LATER_HEAD);
    assertThat(corrected.get("patch").asString()).contains("original behavior", "corrected behavior").doesNotContain("final hunk");
    assertThat(corrected.get("patchTruncated").asBoolean()).isTrue();
    turbo.processed(c, originalId, original.get("revision").asLong(), HEAD, "discarded");
    long revision = corrected.get("revision").asLong();
    assertThatThrownBy(() -> turbo.processed(c, correctedId, revision, LATER_HEAD, "integrated")).hasMessageContaining("verify");
    for (String role : List.of("verify", "review")) {
      String evidence = dispatch(c, "acceptance", role, "both", correctedId);
      var check = terminal(c, evidence);
      assertThat(check.get("reviewBaseSha").asString()).isEqualTo(BASE);
      assertThat(check.get("assignedSha").asString()).isEqualTo(LATER_HEAD);
      verify(trees).provisionFromCheckpoint(RUN, evidence, REPO, correctedId, LATER_HEAD);
    }
    // One cumulative inspection records the timeline preview and both independent readers fetch their own evidence.
    verify(trees, times(3)).reviewRange(RUN, correctedId, REPO, BASE, LATER_HEAD);
    turbo.processed(c, correctedId, revision, LATER_HEAD, "integrated");
    verify(trees).dispose(RUN, correctedId, REPO, LATER_HEAD);
  }

  @Test
  void aChangedSourceAfterProvisionPreventsTheReviewerFromLaunchingWithTheOldPreview() throws Exception {
    var c = context(RUN, 1, 2, () -> {});
    when(worker.execute(eq(model), any(), anyString(), eq(TurboWorker.Role.IMPLEMENT), anyString(), any(), any(), any()))
        .thenReturn(new TurboWorker.Result("model", "Implemented"));
    String id = dispatch(c, "code", "implement", "feature", null);
    terminal(c, id);
    when(trees.reviewRange(RUN, id, REPO, BASE, HEAD)).thenThrow(new GitException("The retained worker checkpoint changed"));
    String review = dispatch(c, "checks", "review", "independent", id);
    var result = terminal(c, review);
    assertThat(result.get("status").asString()).isEqualTo("failed");
    assertThat(result.get("result").asString()).contains("checkpoint changed");
    assertThat(result.has("verdict")).isFalse();
    verify(trees).provisionFromCheckpoint(RUN, review, REPO, id, HEAD);
    verify(worker, never()).execute(any(), any(), eq(review), any(), anyString(), any(), any(), any());
  }

  @Test
  void rejectsCrossScopeOrStaleSourcesAndKeepsTheApprovedCommitWhenTheCoordinatorAdvances() throws Exception {
    var c = context(RUN, 1, 2, () -> {});
    when(worker.execute(eq(model), any(), anyString(), any(), anyString(), any(), any(), any())).thenReturn(new TurboWorker.Result("model", "ok"));
    var pending = turbo.assignments(c, "api", "implement", JSON.arrayNode().add(input("one", null)));
    when(trees.coordinatorHead(anyString(), anyString(), any())).thenReturn(LATER_HEAD);
    var first = turbo.delegate(c, model, pending, 1).get("jobs").get(0);
    String id = first.get("jobId").asString();
    terminal(c, id);
    verify(trees).provisionAtCoordinatorCommit(RUN, id, REPO, BASE);
    assertThat(dispatch(c, "api", "implement", "one", null)).isEqualTo(id);
    assertThatThrownBy(() -> dispatch(c, "api", "verify", "check", null)).hasMessageContaining("sourceJobId");
    assertThatThrownBy(() -> dispatch(c, "Api / Main", "analyze", "check", null)).hasMessageContaining("group");
    assertThatThrownBy(() -> dispatch(c, "api", "operator", "check", null)).hasMessageContaining("role");
    assertThatThrownBy(() -> turbo.results(c, id, "api", false)).hasMessageContaining("either");
    assertThatThrownBy(() -> dispatch(context(OTHER, 1, 2, () -> {}), "api", "verify", "check", id)).hasMessageContaining("retained");
    assertThatThrownBy(() -> dispatch(context(RUN, 2, 2, () -> {}), "api", "verify", "check", id)).hasMessageContaining("retained");
    var otherRepo = new RunRepository("2-docs", "/docs", "/trees/2-docs", "task", "develop", BASE);
    var multi = new TurboCode.Context(c.run(), 1, 2, List.of(REPO, otherRepo), c.published(), c.checkOwner(), c.notifyCoordinator());
    assertThatThrownBy(() -> turbo.assignments(multi, "api", "review", JSON.arrayNode().add(input("check", id).put("repository", "2-docs"))))
        .hasMessageContaining("repository");
    var changedRequest = input("one", null).put("instruction", "Different work");
    assertThatThrownBy(() -> turbo.assignments(c, "api", "implement", JSON.arrayNode().add(changedRequest))).hasMessageContaining("different assignment");

    var stale = turbo.assignments(c, "api", "verify", JSON.arrayNode().add(input("check", id)));
    var newer = rows.worker(RUN, 1, id).orElseThrow().put("headSha", LATER_HEAD);
    rows.writeWorkers(RUN, 1, List.of(newer));
    assertThatThrownBy(() -> turbo.delegate(c, model, stale, 1)).hasMessageContaining("implementation changed");
    verify(trees, never()).provisionFromCheckpoint(anyString(), anyString(), any(), anyString(), anyString());
  }

  @Test
  void groupWaitIgnoresOtherCompletionsAndARejectedReadOnlyCheckpointHasNoVerdict() throws Exception {
    var completed = new CountDownLatch(2);
    var c = context(RUN, 1, 3, completed::countDown);
    var entered = new CountDownLatch(1);
    var release = new CountDownLatch(1);
    when(worker.execute(eq(model), any(), anyString(), any(), anyString(), any(), any(), any())).thenAnswer(call -> {
      if (call.getArgument(3) == TurboWorker.Role.REVIEW) {
        entered.countDown();
        if (!release.await(8, TimeUnit.SECONDS)) throw new IllegalStateException("Review timed out");
        return new TurboWorker.Result("model", "Reviewed", "pass");
      }
      return new TurboWorker.Result("model", "Report");
    });
    String id = dispatch(c, "code", "implement", "one", null);
    var candidate = terminal(c, id);
    String reviewer = dispatch(c, "reviewing", "review", "one", id);
    try {
      assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
      var waiting = CompletableFuture.supplyAsync(() -> turbo.results(c, null, "reviewing", true));
      assertThatThrownBy(() -> turbo.processed(c, id, candidate.get("revision").asLong(), HEAD, "discarded")).hasMessageContaining("dependent");
      terminal(c, dispatch(c, "analysis", "analyze", "one", null));
      assertThat(completed.await(2, TimeUnit.SECONDS)).isTrue();
      assertThatThrownBy(() -> waiting.get(100, TimeUnit.MILLISECONDS)).isInstanceOf(java.util.concurrent.TimeoutException.class);
      when(trees.inspectIfPresent(RUN, reviewer, REPO)).thenReturn(created(reviewer, HEAD));
      when(trees.checkpointReadOnly(RUN, reviewer, REPO, HEAD)).thenThrow(new GitException("Source changed"));
      release.countDown();
      var rejected = waiting.get(5, TimeUnit.SECONDS).get("jobs").get(0);
      assertThat(rejected.get("status").asString()).isEqualTo("failed");
      assertThat(rejected.has("verdict")).isFalse();
      var failed = turbo.results(c, reviewer, null, false).get("jobs").get(0);
      assertThat(failed.get("result").asString()).contains("Source changed");
      assertThatThrownBy(() -> turbo.processed(c, reviewer, failed.get("revision").asLong(), null, "discarded"))
          .hasMessageContaining("checkpoint");
      verify(trees, never()).checkpoint(RUN, reviewer, REPO, HEAD);
      verify(trees, never()).dispose(anyString(), anyString(), any(), anyString());
    } finally {
      release.countDown();
    }
  }

  @Test
  void wholeRunDiscardDrainsItsRunningWorkerAndCancelsTheQueueBeforeRemovingAnyCheckout() throws Exception {
    var running = new CountDownLatch(1);
    var sawCancellation = new CountDownLatch(1);
    var release = new CountDownLatch(1);
    var c = context(RUN, 1, 1, () -> {});
    when(worker.execute(eq(model), any(), anyString(), any(), anyString(), any(), any(), any())).thenAnswer(call -> {
      BooleanSupplier cancelled = call.getArgument(6);
      running.countDown();
      long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(6);
      while (!cancelled.getAsBoolean() && System.nanoTime() < deadline) Thread.sleep(5);
      if (!cancelled.getAsBoolean()) throw new IllegalStateException("Expected a discard request");
      sawCancellation.countDown();
      if (!release.await(6, TimeUnit.SECONDS)) throw new IllegalStateException("Timed out draining worker");
      return new TurboWorker.Result("model", "Stopped");
    });
    var jobs = turbo.delegate(c, model, assignments(c, 0, 2), 1).get("jobs");
    String first = jobs.get(0).get("jobId").asString();
    String queued = jobs.get(1).get("jobId").asString();
    try {
      assertThat(running.await(4, TimeUnit.SECONDS)).isTrue();
      assertThatThrownBy(() -> turbo.discard(RUN, 2, List.of(REPO))).hasMessageContaining("different coordinator");
      var cleanup = CompletableFuture.runAsync(() -> {
        try { turbo.discard(RUN, 1, List.of(REPO)); }
        catch (GitException e) { throw new AssertionError(e); }
      });
      assertThat(sawCancellation.await(4, TimeUnit.SECONDS)).isTrue();
      assertThat(cleanup.isDone()).isFalse();
      verify(trees, never()).discard(anyString(), anyString(), any(), any(), any());
      release.countDown();
      cleanup.get(6, TimeUnit.SECONDS);
    } finally { release.countDown(); }

    verify(trees).discard(RUN, first, REPO, BASE, HEAD);
    verify(trees).discard(RUN, queued, REPO, BASE, null);
    verify(trees, never()).provisionAtCoordinatorCommit(RUN, queued, REPO, BASE);
    assertThat(rows.workers(RUN, 1)).allSatisfy(j -> {
      assertThat(j.get("status").asString()).isEqualTo("processed");
      assertThat(j.get("terminalStatus").asString()).isEqualTo("cancelled");
      assertThat(j.get("disposition").asString()).isEqualTo("discarded");
    });
    assertThat(turbo.outstanding(RUN, 1)).isFalse();
  }

  @Test
  void stoppedLegacyRunDiscardResumesCleanupAndPreservesAPreviouslySignedDisposition() throws Exception {
    var first = saved("finished", "completed", true).put("baseSha", BASE).put("headSha", HEAD);
    var checked = saved("checked", "completed", true).put("baseSha", BASE).put("headSha", LATER_HEAD)
        .put("reviewedRevision", 1).put("revision", 2).put("disposition", "integrated").put("needsRecovery", true);
    var queued = saved("before-restart", "queued", false);
    var already = saved("released", "processed", true).put("disposition", "reviewed");
    var other = saved("other-run", "completed", true);
    rows.writeWorkers(RUN, 1, List.of(first, checked, queued, already));
    rows.writeWorkers(OTHER, 1, List.of(other));
    String id = checked.get("jobId").asString();
    doThrow(new GitException("The worker checkout changed")).doNothing().when(trees).discard(RUN, id, REPO, BASE, LATER_HEAD);
    assertThatThrownBy(() -> turbo.discard(RUN, 1, List.of(REPO))).hasMessageContaining("checkout changed");
    var pending = rows.worker(RUN, 1, id).orElseThrow();
    assertThat(pending.get("status").asString()).isEqualTo("completed");
    assertThat(pending.get("reviewedRevision").asLong()).isEqualTo(1);
    assertThat(pending.get("disposition").asString()).isEqualTo("integrated");
    assertThat(pending.get("discardRequested").asBoolean()).isTrue();
    assertThat(rows.worker(RUN, 1, first.get("jobId").asString()).orElseThrow().get("status").asString()).isEqualTo("processed");
    assertThatThrownBy(() -> turbo.processed(context(RUN, 1, 1, () -> {}), id, 1, LATER_HEAD, "integrated"))
        .hasMessageContaining("run discard");
    turbo.discard(RUN, 1, List.of(REPO));
    turbo.discard(RUN, 1, List.of(REPO));
    verify(trees).discard(RUN, first.get("jobId").asString(), REPO, BASE, HEAD);
    verify(trees, times(2)).discard(RUN, id, REPO, BASE, LATER_HEAD);
    verify(trees).discard(RUN, queued.get("jobId").asString(), REPO, null, null);
    verify(trees, never()).discard(eq(RUN), eq(already.get("jobId").asString()), any(), any(), any());
    verify(trees, never()).discard(eq(OTHER), anyString(), any(), any(), any());
    assertThat(turbo.outstanding(RUN, 1)).isFalse();
    assertThat(turbo.outstanding(OTHER, 1)).isTrue();
    var done = rows.worker(RUN, 1, id).orElseThrow();
    assertThat(done.get("disposition").asString()).isEqualTo("integrated");
    assertThat(done.has("needsRecovery")).isFalse();
  }

  @Test
  void aWorkerOutsideTheVerifiedRunRepositoriesBlocksTheEntireDiscard() throws Exception {
    var signed = saved("ours", "completed", true);
    var unselected = saved("unselected", "queued", false).put("repositoryId", "different");
    rows.writeWorkers(RUN, 1, List.of(signed, unselected));
    assertThatThrownBy(() -> turbo.discard(RUN, 1, List.of(REPO))).hasMessageContaining("repository");
    verify(trees, never()).discard(anyString(), anyString(), any(), any(), any());
    assertThat(rows.workers(RUN, 1)).allSatisfy(job -> assertThat(job.has("discardRequested")).isFalse());
  }

  private static ObjectNode input(String key, String sourceId) {
    var input = JSON.objectNode().put("key", key).put("title", "Assignment " + key).put("instruction", key + " work");
    if (sourceId != null) input.put("sourceJobId", sourceId);
    return input;
  }

  private String dispatch(TurboCode.Context c, String group, String role, String key, String sourceId) {
    var jobs = turbo.assignments(c, group, role, JSON.arrayNode().add(input(key, sourceId)));
    return turbo.delegate(c, model, jobs, 1).get("jobs").get(0).get("jobId").asString();
  }

  private JsonNode terminal(TurboCode.Context c, String id) {
    for (int attempt = 0; attempt < 4; attempt++) {
      var job = turbo.results(c, id, null, true).get("jobs").get(0);
      if (!List.of("queued", "running").contains(job.get("status").asString())) return job;
    }
    throw new AssertionError("Worker did not terminate");
  }

  private static TurboCode.Context context(String id, long generation, int count, Runnable notify) {
    ActiveRun owner = mock(ActiveRun.class);
    when(owner.id()).thenReturn(id);
    return new TurboCode.Context(owner, generation, count, List.of(REPO), seq -> {}, () -> {}, notify);
  }

  private List<TurboCode.Assignment> assignments(TurboCode.Context c, int start, int count) {
    var array = JSON.arrayNode();
    for (int i = start; i < start + count; i++) {
      array.addObject().put("key", "job-" + i).put("title", "Worker " + i).put("instruction", "Compile part " + i);
    }
    return turbo.assignments(c, "source", "implement", array);
  }

  private static long countStatus(JsonNode jobs, String status) {
    return jobs.valueStream().filter(job -> status.equals(job.get("status").asString())).count();
  }

  private static ObjectNode saved(String key, String status, boolean done) {
    return JSON.objectNode().put("jobId", UUID.randomUUID().toString()).put("key", key).put("status", status)
        .put("revision", 1).put("done", done).put("repositoryId", REPO.id());
  }

  private static TurboWorktrees.Created created(String id) {
    return created(id, BASE);
  }

  private static TurboWorktrees.Created created(String id, String base) {
    return new TurboWorktrees.Created("gaterook/turbo/" + id, Path.of("/worker", id), base);
  }

  private static TurboWorktrees.Checkpoint result(String id, String sha) {
    var w = created(id);
    return new TurboWorktrees.Checkpoint(w.branch(), w.worktree(), BASE, sha, "diff: secret-value", false);
  }
}
