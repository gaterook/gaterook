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
  private final ArrayDeque<Runnable> deadlines = new ArrayDeque<>();
  private final ArrayDeque<Runnable> workers = new ArrayDeque<>();
  private final List<List<String>> turns = new ArrayList<>();
  private final MergeQueue queue = new MergeQueue(deadlines::add, workers::add,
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
  void combinesOnlyApprovedWorkAtTheSameDestinationAndFreezesTheGroupBeforeChecks() {
    queue.submit(request("A", "develop", "web"));
    queue.submit(request("B", "main", "web"));
    queue.submit(request("C", "develop", "web"));
    assertThatThrownBy(() -> queue.submit(request("A", "main", "web"))).isInstanceOf(ProblemException.class);
    assertThat(queue.status("A")).contains("Queued");
    assertThat(workers).isEmpty();
    deadlines.remove().run();
    assertThat(queue.status("C")).contains("A");
    queue.submit(request("D", "develop", "web"));
    deadlines.forEach(Runnable::run);
    assertThat(workers).hasSize(1);
    workers.remove().run();
    assertThat(turns).containsExactly(List.of("A", "C"));
    assertThat(queue.status("A")).isNull();
    assertThat(workers).hasSize(1);
    workers.remove().run();
    workers.remove().run();
    assertThat(turns).containsExactly(List.of("A", "C"), List.of("B"), List.of("D"));
  }

  @Test
  void reservesAllRepositoriesTogetherAndLetsUnrelatedWorkProceed() {
    queue.submit(request("A", "main", "web", "api"));
    queue.submit(request("B", "main", "api"));
    queue.submit(request("C", "main", "tools"));
    deadlines.forEach(Runnable::run);
    assertThat(workers).hasSize(2);
    workers.removeLast().run();
    assertThat(turns).containsExactly(List.of("C"));
    workers.remove().run();
    workers.remove().run();
    assertThat(turns).containsExactly(List.of("C"), List.of("A"), List.of("B"));
  }

  @Test
  void differentPermissionModesWaitForTheirOwnGroupAndShutdownDropsPendingApprovals() {
    var first = request("A", "main", "web");
    var other = request("B", "main", "web");
    var bypass = new MergeQueue.Approval(other.id(), other.issue(), other.connection(), other.scope(), 0,
        "bypass", other.selections(), null, 0, other.inbox());
    queue.submit(first);
    queue.submit(bypass);
    deadlines.forEach(Runnable::run);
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
    deadlines.remove().run();
    queue.transfer(first, next);
    assertThat(queue.current("A")).isSameAs(next);
    assertThatThrownBy(() -> first.inbox().verify(queued.requestId(), 0)).isInstanceOf(ProblemException.class);
    next.inbox().verify(queued.requestId(), 1);
    assertThatThrownBy(() -> queue.transfer(first, next)).isInstanceOf(ProblemException.class);
    workers.remove().run();
    assertThat(next.inbox().read(queued.revision(), false).state()).isEqualTo("merged");
  }

  @Test
  void releasesTheRepositoryOnFailureAndNeverReplaysAnOldTimer() {
    var failed = new MergeQueue(deadlines::add, workers::add, group -> { throw new IllegalStateException(); },
        (approval, result) -> {});
    var first = request("A", "main", "api");
    failed.submit(first);
    failed.submit(request("B", "main", "api"));
    deadlines.remove().run();
    assertThatThrownBy(() -> workers.remove().run()).isInstanceOf(IllegalStateException.class);
    assertThat(failed.status("B")).isNull();
    failed.submit(request("B", "main", "api"));
    deadlines.remove().run();
    assertThat(workers).isEmpty();
    deadlines.remove().run();
    assertThat(workers).hasSize(1);
  }
}
