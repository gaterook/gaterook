package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class MergeQueueTest {
  private final ArrayDeque<Runnable> workers = new ArrayDeque<>();
  private final List<List<String>> turns = new ArrayList<>();
  private final MergeQueue queue = new MergeQueue(workers::add,
      group -> {
        turns.add(group.stream().map(MergeQueue.Approval::id).toList());
        return new MergeQueue.Result(true, "Done", "commit");
      }, (approval, result) -> assertThat(queueStatus(approval.id())).isNull());

  private String queueStatus(String id) {
    return queue.status(id);
  }

  private MergeQueue.Approval request(String id, String target, String... projects) {
    var selected = new ArrayList<MergeQueue.Selection>();
    for (String project : projects) {
      var repo = new RunRepository(project, project, project + "/" + id, id, target, "base");
      var review = new AgentPublication.Repository(".", id, "base", "head", "tree", target, "tip", null);
      selected.add(new MergeQueue.Selection(Path.of(project), repo, review));
    }
    return new MergeQueue.Approval(id, id, "connection", "scope", 0, "edit", List.copyOf(selected),
        null, 0, new MergeInbox(0));
  }

  @Test
  void aFreeTargetGoesStraightToTheAgentWithNoTimerOrCoordinator() {
    var first = request("A", "develop", "web");
    assertThat(queue.submit(first)).isTrue();
    assertThat(queue.status("A")).isNull();
    assertThat(queue.current("A")).isSameAs(first);
    assertThat(queue.submit(request("B", "main", "web"))).isTrue();
    assertThat(queue.submit(request("C", "develop", "api"))).isTrue();
    assertThatThrownBy(() -> queue.submit(request("A", "main", "web"))).isInstanceOf(ProblemException.class);
    assertThat(queue.handoff(first, first, false)).isFalse();
    assertThat(workers).isEmpty();
    assertThat(queue.release(first)).isTrue();
    assertThat(queue.submit(request("D", "develop", "web"))).isTrue();
  }

  @Test
  void onlyTheDirectOwnerCanYieldToOneFrozenGroupAndLateArrivalsWait() {
    var first = request("A", "develop", "web");
    var second = request("B", "develop", "web");
    assertThat(queue.submit(first)).isTrue();
    assertThat(queue.submit(second)).isFalse();
    assertThat(queue.status("B")).contains("Queued", "develop");
    assertThat(queue.status("B")).contains("A");
    assertThatThrownBy(() -> queue.handoff(second, second, true)).isInstanceOf(ProblemException.class);
    assertThat(workers).isEmpty();
    assertThat(queue.handoff(first, first, false)).isTrue();
    assertThat(queue.status("B")).contains("A");
    assertThat(queue.release(first)).isFalse();
    assertThat(queue.submit(request("C", "develop", "web"))).isFalse();
    assertThat(queue.submit(request("D", "develop", "web"))).isFalse();
    assertThat(queue.progress(List.of(first, second), "A is testing the batch.", "commit")).hasSize(4);
    assertThat(queue.status("C")).contains("Queued", "A is testing the batch.");
    assertThat(queue.current("C").inbox().read(0, false).state()).isEqualTo("queued");
    assertThat(queue.current("C").inbox().read(0, false).sha()).isNull();
    assertThat(workers).hasSize(1);
    workers.remove().run();
    assertThat(turns).containsExactly(List.of("A", "B"));
    assertThat(queue.status("A")).isNull();
    assertThat(workers).hasSize(1);
    workers.remove().run();
    assertThat(turns).containsExactly(List.of("A", "B"), List.of("C", "D"));
  }

  @Test
  void stoppingAWaitingChatNeverPoisonsTheNextGroup() {
    var first = request("A", "main", "web");
    var stopped = request("B", "main", "web");
    queue.submit(first);
    queue.submit(stopped);
    assertThat(queue.cancelWaiting(first)).isFalse();
    assertThat(queue.cancelWaiting(stopped)).isTrue();
    assertThat(queue.handoff(first, first, false)).isFalse();
    assertThat(workers).isEmpty();
  }

  @Test
  void aMovingTargetCanStartCoordinationWithoutASecondLocalCaller() {
    var first = request("A", "main", "api");
    queue.submit(first);
    assertThat(queue.handoff(first, first, true)).isTrue();
    assertThatThrownBy(() -> queue.handoff(first, first, true)).isInstanceOf(ProblemException.class);
    workers.remove().run();
    assertThat(turns).containsExactly(List.of("A"));
  }

  @Test
  void reservesAllTargetsTogetherAndLetsUnrelatedWorkProceed() {
    var first = request("A", "main", "web", "api");
    queue.submit(first);
    assertThat(queue.submit(request("B", "main", "api"))).isFalse();
    assertThat(queue.submit(request("C", "main", "tools"))).isTrue();
    assertThat(queue.submit(request("D", "main", "web"))).isFalse();
    assertThat(workers).isEmpty();
    queue.release(first);
    assertThat(workers).hasSize(2);
    workers.remove().run();
    workers.remove().run();
    assertThat(turns).containsExactly(List.of("B"), List.of("D"));
  }

  @Test
  void differentModesWaitSeparatelyAndShutdownDropsPendingApprovals() {
    var first = request("A", "main", "web");
    var other = request("B", "main", "web");
    var bypass = new MergeQueue.Approval(other.id(), other.issue(), other.connection(), other.scope(), 0,
        "bypass", other.selections(), null, 0, other.inbox());
    queue.submit(first);
    assertThat(queue.submit(bypass)).isFalse();
    assertThat(queue.handoff(first, first, false)).isFalse();
    assertThat(queue.handoff(first, first, true)).isTrue();
    assertThat(workers).hasSize(1);
    assertThat(queue.stop()).containsExactly(bypass);
    workers.remove().run();
    assertThat(turns).containsExactly(List.of("A"));
    assertThat(workers).isEmpty();
    assertThatThrownBy(() -> queue.submit(other)).isInstanceOf(ProblemException.class);
  }

  @Test
  void agentSwitchTransfersJustTheRunningRequestAndRevokesThePreviousGeneration() {
    var first = request("A", "main", "web");
    var queued = first.inbox().send("queued", "Queued", null);
    var next = new MergeQueue.Approval(first.id(), first.issue(), first.connection(), first.scope(), 1, first.mode(),
        first.selections(), null, 0, first.inbox());
    queue.submit(first);
    assertThatThrownBy(() -> queue.transfer(first, next)).isInstanceOf(ProblemException.class);
    queue.handoff(first, first, true);
    queue.transfer(first, next);
    assertThat(queue.current("A")).isSameAs(next);
    assertThatThrownBy(() -> first.inbox().verify(queued.requestId(), 0)).isInstanceOf(ProblemException.class);
    next.inbox().verify(queued.requestId(), 1);
    assertThatThrownBy(() -> queue.transfer(first, next)).isInstanceOf(ProblemException.class);
    workers.remove().run();
    assertThat(next.inbox().read(queued.revision(), false).state()).isEqualTo("merged");
  }

  @Test
  void releasesTheRepositoryOnFailureAndNeverReplaysAnOldRelease() {
    var failed = new MergeQueue(workers::add, group -> { throw new IllegalStateException(); },
        (approval, result) -> {});
    var first = request("A", "main", "api");
    failed.submit(first);
    failed.handoff(first, first, true);
    assertThatThrownBy(() -> workers.remove().run()).isInstanceOf(IllegalStateException.class);
    var later = request("A", "main", "api");
    assertThat(failed.submit(later)).isTrue();
    assertThat(failed.release(first)).isFalse();
    assertThat(failed.current("A")).isSameAs(later);
  }
}
