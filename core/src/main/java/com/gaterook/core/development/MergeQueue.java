package com.gaterook.core.development;

import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Path;
import java.util.ArrayList;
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
 * A free target belongs to the requesting agent immediately. Only a competing approval or a moved
 * target needs a worker. The direct owner has to yield before a worker may touch its destination.
 * No Git or agent call runs under this monitor.
 */
final class MergeQueue {
  record Result(boolean success, String message, String sha) {}
  record Update(Approval approval, String message) {}
  record Selection(Path common, RunRepository repo, AgentPublication.Repository review) {}
  private record Destination(Path common, String branch) {}

  record Approval(String id, String issue, String connection, String scope, long generation, String mode,
      List<Selection> selections, ActiveRun caller, long epoch, MergeInbox inbox) {
    Set<Path> repositories() {
      return selections.stream().map(Selection::common).collect(Collectors.toSet());
    }

    Set<Destination> destinations() {
      return selections.stream().map(s -> new Destination(s.common(), s.review().target())).collect(Collectors.toSet());
    }

    String targets() {
      return selections.stream().map(s -> s.review().target()).distinct().collect(Collectors.joining(", "));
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
    boolean direct;
    String leader;
    String status;

    Entry(Approval approval) {
      this.approval = approval;
    }
  }

  private final Map<String, Entry> jobs = new LinkedHashMap<>();
  private final Executor workers;
  private final Function<List<Approval>, Result> merge;
  private final BiConsumer<Approval, Result> report;
  private boolean stopped;

  MergeQueue(Executor workers, Function<List<Approval>, Result> merge, BiConsumer<Approval, Result> report) {
    this.workers = workers;
    this.merge = merge;
    this.report = report;
  }

  synchronized boolean submit(Approval approval) {
    if (stopped || jobs.containsKey(approval.id())) throw busy();
    Entry entry = new Entry(approval);
    Set<Destination> targets = approval.destinations();
    Entry blocker = jobs.values().stream().filter(e -> e.approval.destinations().stream().anyMatch(targets::contains))
        .findFirst().orElse(null);
    entry.direct = blocker == null;
    if (entry.direct) {
      assignDirect(approval);
    } else {
      String reason = "Waiting for the current merge.";
      if (approval.compatible(blocker.approval) && (blocker.direct || blocker.leader != null)) {
        reason = blocker.direct ? "Waiting for " + blocker.approval.issue() + " to finish its direct merge or hand it off."
            : blocker.status;
      }
      entry.status = queued(approval, reason);
      approval.inbox().send("queued", entry.status, null);
    }
    jobs.put(approval.id(), entry);
    return entry.direct;
  }

  private static String queued(Approval approval, String reason) {
    return "Queued for local merge into " + approval.targets() + ". " + reason;
  }

  static void assignDirect(Approval approval) {
    approval.inbox().send("direct", approval.selections().size() > 1
        ? "Merge the reviewed repositories yourself in order. No checkpoints or waits are needed for this workspace."
        : "Prepare the local merge yourself in a detached worktree. "
            + "Call merge_checkpoint with this requestId and before_checks before testing.", null);
  }

  synchronized Approval direct(String id) {
    Entry job = jobs.get(id);
    return job != null && job.direct ? job.approval : null;
  }

  /** Freeze all currently compatible approvals at the agent's checkpoint, never during its Git commands. */
  synchronized boolean handoff(Approval previous, Approval active, boolean moved) {
    if (stopped || direct(previous.id()) != previous || !previous.id().equals(active.id())
        || !previous.compatible(active) || previous.inbox() != active.inbox()) throw busy();
    Entry job = jobs.get(previous.id());
    if (!moved && jobs.values().stream().noneMatch(e -> e != job && previous.compatible(e.approval))) return false;
    job.direct = false;
    job.approval = active;
    job.status = "Queued for coordinated merge into " + active.targets() + ".";
    active.inbox().send("queued", job.status + " Stop direct work, remove only your own temporary worktree "
        + "and use wait_for_merge.", null);
    dispatch();
    return true;
  }

  synchronized boolean release(Approval approval) {
    if (direct(approval.id()) != approval) return false;
    jobs.remove(approval.id());
    dispatch();
    return true;
  }

  synchronized boolean cancelWaiting(Approval approval) {
    Entry entry = jobs.get(approval.id());
    if (entry == null || entry.direct || entry.leader != null || entry.approval != approval) return false;
    jobs.remove(approval.id());
    dispatch();
    return true;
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
    return job == null ? null : job.status;
  }

  /** Update the whole group atomically. A late arrival can see progress but cannot consume this assignment. */
  synchronized List<Update> progress(List<Approval> group, String status, String sha) {
    Approval owner = group.getFirst();
    Entry leader = jobs.get(owner.id());
    if (leader == null || leader.approval != owner || leader.leader == null) return List.of();
    var updates = new ArrayList<Update>();
    for (Entry job : jobs.values()) {
      Approval approval = job.approval;
      boolean member = group.contains(approval);
      if (!member && (job.direct || job.leader != null || !owner.compatible(approval))) continue;
      String message = member ? status : queued(approval, status);
      if (message.equals(job.status)) continue;
      job.status = message;
      if (approval != owner) {
        approval.inbox().send(member && sha != null ? "checking" : "queued", message, member ? sha : null);
      }
      updates.add(new Update(approval, message));
    }
    return updates;
  }

  private static ProblemException busy() {
    return ProblemException.conflict("Merge pending", "Wait for the queued merge to finish before starting another action.");
  }

  private void dispatch() {
    if (stopped) return;
    Set<Path> occupied = new HashSet<>();
    Set<Destination> direct = new HashSet<>();
    for (Entry job : jobs.values()) {
      if (job.direct) direct.addAll(job.approval.destinations());
      if (job.leader != null) occupied.addAll(job.approval.repositories());
    }
    for (Entry job : jobs.values()) {
      if (job.direct || job.leader != null) continue;
      Approval first = job.approval;
      Set<Path> roots = first.repositories();
      boolean blocked = roots.stream().anyMatch(occupied::contains);
      // An earlier request for multiple repositories keeps its place without acquiring any partial locks.
      occupied.addAll(roots);
      if (blocked || first.destinations().stream().anyMatch(direct::contains)) continue;
      List<Entry> group = jobs.values().stream()
          .filter(e -> e == job || !e.direct && e.leader == null && first.compatible(e.approval)).toList();
      for (Entry member : group) {
        member.leader = first.issue();
        member.status = first.issue() + " is preparing the merge into " + first.targets() + ".";
      }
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
