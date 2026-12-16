package com.gaterook.core.development;

import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.Executor;
import java.util.function.BiConsumer;
import java.util.function.Function;
import java.util.stream.Collectors;

/**
 * Approved local merges. The first approval starts a short collection window. A group is frozen when its
 * worker starts, and holds every selected Git common directory until the agent and cleanup have finished.
 * No Git or agent call runs under the queue monitor.
 */
final class MergeQueue {
  record Result(boolean success, String message, String sha) {}
  record Selection(Path common, RunRepository repo, AgentPublication.Repository review) {}

  record Approval(String id, String issue, String connection, String scope, long generation, String mode,
      List<Selection> selections, ActiveRun caller, long epoch, MergeInbox inbox) {
    Set<Path> repositories() {
      return selections.stream().map(Selection::common).collect(Collectors.toSet());
    }

    boolean compatible(Approval other) {
      // Preserve a workspace's single reviewed turn across all of its repositories.
      return selections.size() == 1 && other.selections.size() == 1
          && connection.equals(other.connection) && Objects.equals(scope, other.scope) && mode.equals(other.mode)
          && selections.getFirst().common().equals(other.selections.getFirst().common())
          && selections.getFirst().review().target().equals(other.selections.getFirst().review().target());
    }
  }

  private static final class Entry {
    Approval approval;
    boolean ready;
    String leader;

    Entry(Approval approval) {
      this.approval = approval;
    }
  }

  private final Map<String, Entry> jobs = new LinkedHashMap<>();
  private final Executor timer;
  private final Executor workers;
  private final Function<List<Approval>, Result> merge;
  private final BiConsumer<Approval, Result> report;
  private boolean stopped;

  MergeQueue(Executor timer, Executor workers, Function<List<Approval>, Result> merge, BiConsumer<Approval, Result> report) {
    this.timer = timer;
    this.workers = workers;
    this.merge = merge;
    this.report = report;
  }

  synchronized void submit(Approval approval) {
    Entry entry = new Entry(approval);
    if (stopped || jobs.putIfAbsent(approval.id(), entry) != null) throw busy();
    timer.execute(() -> ready(entry));
  }

  synchronized void requireFree(String id) {
    if (jobs.containsKey(id)) throw busy();
  }

  synchronized Approval current(String id) {
    Entry job = jobs.get(id);
    return job == null ? null : job.approval;
  }

  /** Transfer only the running assignment after the old agent's grants have been retired. */
  synchronized void transfer(Approval previous, Approval next) {
    Entry job = jobs.get(previous.id());
    if (stopped || job == null || job.approval != previous || job.leader == null) throw busy();
    previous.inbox().transfer(previous.generation());
    job.approval = next;
  }

  synchronized String status(String id) {
    Entry job = jobs.get(id);
    if (job == null) return null;
    if (job.leader != null) return "Merge in progress with " + job.leader + ".";
    return "Queued for local merge into " + job.approval.selections().stream()
        .map(s -> s.review().target()).distinct().collect(Collectors.joining(", ")) + ".";
  }

  private static ProblemException busy() {
    return ProblemException.conflict("Merge pending", "Wait for the queued merge to finish before starting another action.");
  }

  private synchronized void ready(Entry entry) {
    if (jobs.get(entry.approval.id()) != entry || entry.leader != null) return;
    entry.ready = true;
    dispatch();
  }

  private void dispatch() {
    if (stopped) return;
    Set<Path> occupied = new HashSet<>();
    for (Entry job : jobs.values()) {
      if (job.leader != null) occupied.addAll(job.approval.repositories());
    }
    for (Entry job : jobs.values()) {
      if (job.leader != null) continue;
      Approval first = job.approval;
      Set<Path> roots = first.repositories();
      boolean blocked = roots.stream().anyMatch(occupied::contains);
      // An earlier request for multiple repositories keeps its place without acquiring any partial locks.
      occupied.addAll(roots);
      if (!job.ready || blocked) continue;
      List<Entry> group = jobs.values().stream()
          .filter(e -> e == job || e.leader == null && first.compatible(e.approval)).toList();
      for (Entry member : group) member.leader = first.issue();
      workers.execute(() -> {
        Result outcome;
        try {
          outcome = merge.apply(group.stream().map(e -> e.approval).toList());
        } finally {
          finished(group);
        }
        // Wake all readers before any chat I/O. A returning coordinator can immediately read the other outcomes.
        for (Entry member : group.reversed()) {
          member.approval.inbox().send(outcome.success() ? "merged" : "failed", outcome.message(), outcome.sha());
        }
        for (Entry member : group) report.accept(member.approval, outcome);
      });
    }
  }

  private synchronized void finished(List<Entry> group) {
    for (Entry entry : group) jobs.remove(entry.approval.id(), entry);
    dispatch();
  }

  synchronized List<Approval> stop() {
    stopped = true;
    var cancelled = jobs.values().stream().filter(e -> e.leader == null).map(e -> e.approval).toList();
    jobs.values().removeIf(entry -> entry.leader == null);
    return cancelled;
  }
}
