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
    when(trees.provision(anyString(), anyString(), any())).thenAnswer(call -> created(call.getArgument(1)));
    when(trees.checkpoint(anyString(), anyString(), any(), eq(BASE))).thenAnswer(call -> result(call.getArgument(1), HEAD));
  }

  @AfterEach
  void finish() { turbo.close(); }

  @Test
  void runsTwentyFiveAtOnceQueuesTheRestAndRequiresAnAcknowledgmentForEachWorktree() throws Exception {
    CountDownLatch ready = new CountDownLatch(25);
    CountDownLatch release = new CountDownLatch(1);
    CountDownLatch finished = new CountDownLatch(1);
    var c = context(RUN, 1, 25, finished::countDown);
    AtomicInteger executing = new AtomicInteger();
    AtomicInteger peak = new AtomicInteger();
    when(worker.execute(eq(model), any(), anyString(), anyString(), any(), any())).thenAnswer(call -> {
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
      var snapshot = turbo.results(c, null, false).get("jobs");
      assertThat(countStatus(snapshot, "running")).isEqualTo(25);
      assertThat(countStatus(snapshot, "queued")).isEqualTo(2);
      assertThat(turbo.delegate(c, model, first, c.concurrency()).get("jobs").get(0).get("jobId").asString()).isEqualTo(id);
      assertThatThrownBy(() -> turbo.processed(c, id, 2, HEAD, "integrated")).isInstanceOf(ProblemException.class);
    } finally {
      release.countDown();
    }
    assertThat(finished.await(8, TimeUnit.SECONDS)).isTrue();
    assertThat(peak.get()).isEqualTo(25);
    verify(worker, times(27)).execute(eq(model), any(), anyString(), anyString(), any(), any());
    verify(trees, never()).dispose(anyString(), anyString(), any(), anyString());
    var jobs = turbo.results(c, null, false).get("jobs");
    assertThat(countStatus(jobs, "completed")).isEqualTo(27);
    assertThat(jobs.get(0).has("patch")).isFalse();
    var detail = turbo.results(c, id, true).get("jobs").get(0);
    assertThat(detail.get("result").asString()).contains("[redacted]").doesNotContain("secret-value");
    assertThat(detail.get("patch").asString()).contains("[redacted]");
    assertThat(detail.get("branch").asString()).isEqualTo(created(id).branch());
    assertThat(detail.get("baseSha").asString()).isEqualTo(BASE);
    assertThat(detail.get("headSha").asString()).isEqualTo(HEAD);
    long revision = detail.get("revision").asLong();
    assertThatThrownBy(() -> turbo.processed(c, id, revision - 1, HEAD, "integrated")).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> turbo.processed(c, id, revision, LATER_HEAD, "integrated")).isInstanceOf(ProblemException.class);
    doThrow(new GitException("Merge the worker checkpoint first")).doNothing()
        .when(trees).requireIntegrated(RUN, id, REPO, HEAD);
    assertThatThrownBy(() -> turbo.processed(c, id, revision, HEAD, "integrated")).isInstanceOf(ProblemException.class);
    verify(trees, never()).dispose(RUN, id, REPO, HEAD);
    assertThat(turbo.results(c, id, false).get("jobs").get(0).get("revision").asLong()).isEqualTo(revision);
    assertThat(turbo.processed(c, id, revision, HEAD, "integrated").get("job").get("status").asString()).isEqualTo("processed");
    turbo.processed(c, id, revision, HEAD, "integrated");
    verify(trees, times(1)).dispose(RUN, id, REPO, HEAD);
    assertThat(turbo.results(c, null, false).get("jobs").size()).isEqualTo(26);
    var other = context(OTHER, 1, 25, () -> {});
    var nextGeneration = context(RUN, 2, 25, () -> {});
    assertThatThrownBy(() -> turbo.results(other, id, false)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> turbo.processed(nextGeneration, id, revision, HEAD, "integrated")).isInstanceOf(ProblemException.class);
    assertThat(turbo.results(other, null, false).get("jobs").size()).isZero();
  }

  @Test
  void theCoordinatorCanGiveTenJobsThreeLanesAndUseOtherCapacityForAnotherBatch() throws Exception {
    CountDownLatch threeStarted = new CountDownLatch(3);
    CountDownLatch independentCompleted = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    CountDownLatch finished = new CountDownLatch(1);
    var c = context(RUN, 1, 25, finished::countDown);
    var executing = new AtomicInteger();
    var maximum = new AtomicInteger();
    when(worker.execute(eq(model), any(), anyString(), anyString(), any(), any())).thenAnswer(call -> {
      if (call.getArgument(3).equals("Compile part 10")) {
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
      var snapshot = turbo.results(c, null, false).get("jobs");
      assertThat(countStatus(snapshot, "running")).isEqualTo(3);
      assertThat(countStatus(snapshot, "queued")).isEqualTo(7);
      turbo.delegate(c, model, assignments(c, 10, 1), 1);
      assertThat(independentCompleted.await(5, TimeUnit.SECONDS)).isTrue();
    } finally {
      release.countDown();
    }
    assertThat(finished.await(6, TimeUnit.SECONDS)).isTrue();
    assertThat(maximum.get()).isEqualTo(3);
    assertThat(countStatus(turbo.results(c, null, false).get("jobs"), "completed")).isEqualTo(11);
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
    verify(trees, never()).provision(anyString(), anyString(), any());
    String id = old.getFirst().get("jobId").asString();
    turbo.processed(c, id, 1, null, "reviewed");
    when(worker.execute(eq(model), any(), anyString(), anyString(), any(), any())).thenReturn(new TurboWorker.Result("model", "ok"));
    turbo.delegate(c, model, extra, c.concurrency());
    assertThat(done.await(5, TimeUnit.SECONDS)).isTrue();
    assertThat(turbo.results(c, null, false).get("jobs").size()).isEqualTo(256);
    assertThatThrownBy(() -> turbo.delegate(c, model, assignments(c, 1, 1), c.concurrency())).isInstanceOf(ProblemException.class);
  }

  @Test
  void cancellationStopsItsOwnerAndAvoidsProvisioningQueuedAssignments() throws Exception {
    CountDownLatch inWorker = new CountDownLatch(1);
    CountDownLatch inspectCancellation = new CountDownLatch(1);
    var c = context(RUN, 1, 1, () -> {});
    var other = context(OTHER, 1, 1, () -> {});
    when(worker.execute(eq(model), any(), anyString(), anyString(), any(), any())).thenAnswer(call -> {
      BooleanSupplier cancelled = call.getArgument(4);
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
      assertThat(turbo.results(c, running, false).get("jobs").get(0).get("status").asString()).isEqualTo("running");
      turbo.cancel(c.run());
    } finally {
      inspectCancellation.countDown();
    }
    assertThat(terminal(c, running).get("status").asString()).isEqualTo("cancelled");
    assertThat(terminal(c, queued).get("status").asString()).isEqualTo("cancelled");
    assertThat(turbo.delegate(c, model, batch, c.concurrency()).get("jobs").get(1).get("jobId").asString()).isEqualTo(queued);
    verify(trees).checkpoint(RUN, running, REPO, BASE);
    verify(trees, never()).provision(RUN, queued, REPO);
    verify(trees, never()).dispose(anyString(), anyString(), any(), anyString());
    turbo.processed(c, queued, terminal(c, queued).get("revision").asLong(), null, "discarded");
  }

  @Test
  void separateRunsHaveIndependentCapacityAndCancellingOnePreservesTheOthersWorker() throws Exception {
    CountDownLatch entered = new CountDownLatch(2);
    CountDownLatch release = new CountDownLatch(1);
    var first = context(RUN, 1, 1, () -> {});
    var second = context(OTHER, 1, 1, () -> {});
    when(worker.execute(eq(model), any(), anyString(), anyString(), any(), any())).thenAnswer(call -> {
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
    assertThatThrownBy(() -> turbo.results(first, b, false)).isInstanceOf(ProblemException.class);
  }

  @Test
  void recoversAPreviousWorkerAndMakesTheCoordinatorReviewANewerCheckpointAfterStaleCleanup() throws Exception {
    var c = context(RUN, 1, 2, () -> {});
    var interrupted = saved("interrupted", "running", false);
    String id = interrupted.get("jobId").asString();
    rows.writeWorkers(RUN, 1, List.of(interrupted));
    when(trees.inspectIfPresent(RUN, id, REPO)).thenReturn(created(id));
    when(trees.checkpoint(RUN, id, REPO, BASE)).thenReturn(result(id, HEAD), result(id, LATER_HEAD));
    var retained = turbo.results(c, id, false).get("jobs").get(0);
    assertThat(retained.get("status").asString()).isEqualTo("cancelled");
    assertThat(retained.get("headSha").asString()).isEqualTo(HEAD);
    long before = retained.get("revision").asLong();
    doThrow(new GitException("Worker changed after review")).when(trees).dispose(RUN, id, REPO, HEAD);
    assertThatThrownBy(() -> turbo.processed(c, id, before, HEAD, "reviewed")).isInstanceOf(ProblemException.class);
    var fresh = turbo.results(c, id, false).get("jobs").get(0);
    assertThat(fresh.get("headSha").asString()).isEqualTo(LATER_HEAD);
    assertThat(fresh.has("disposition")).isFalse();
    assertThatThrownBy(() -> turbo.processed(c, id, before, HEAD, "reviewed")).isInstanceOf(ProblemException.class);
    turbo.processed(c, id, fresh.get("revision").asLong(), LATER_HEAD, "integrated");
    assertThat(turbo.outstanding(RUN, 1)).isFalse();
    verify(worker, never()).execute(any(), any(), anyString(), anyString(), any(), any());
  }

  private JsonNode terminal(TurboCode.Context c, String id) {
    for (int attempt = 0; attempt < 4; attempt++) {
      var job = turbo.results(c, id, true).get("jobs").get(0);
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
    return turbo.assignments(c, array);
  }

  private static long countStatus(JsonNode jobs, String status) {
    return jobs.valueStream().filter(job -> status.equals(job.get("status").asString())).count();
  }

  private static ObjectNode saved(String key, String status, boolean done) {
    return JSON.objectNode().put("jobId", UUID.randomUUID().toString()).put("key", key).put("status", status)
        .put("revision", 1).put("done", done).put("repositoryId", REPO.id());
  }

  private static TurboWorktrees.Created created(String id) {
    return new TurboWorktrees.Created("gaterook/turbo/" + id, Path.of("/worker", id), BASE);
  }

  private static TurboWorktrees.Checkpoint result(String id, String sha) {
    var w = created(id);
    return new TurboWorktrees.Checkpoint(w.branch(), w.worktree(), BASE, sha, "diff: secret-value", false);
  }
}
