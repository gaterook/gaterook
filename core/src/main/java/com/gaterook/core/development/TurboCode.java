package com.gaterook.core.development;

import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.development.internal.git.TurboWorktrees;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.session.AgentSession.SessionException;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.LongConsumer;
import java.util.function.UnaryOperator;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/** Runs the coordinator's delegated work. Each worker's lifetime ends before its checkout can be acknowledged. */
final class TurboCode implements AutoCloseable {
  static final String GUIDANCE = """

      TurboCode is enabled. You are the coordinator and primary tester. Publish your plan. Break the work into
      small assignments with a specific deliverable, a nonoverlapping write scope and a focused compile check.
      Identify prerequisites and shared interfaces first. Dispatch independent assignments together using GateRook's
      turbo_delegate, one repository per job. Choose the number of jobs and batch parallelism to fit the work.
      Use fewer workers for tightly coupled tasks. The run limit is a ceiling, never a target. Start dependent
      assignments after integrating their prerequisites. You may dispatch more jobs than the number active at once.
      Each worker edits in its own Git worktree of that task repository's committed HEAD. Commit prerequisites
      on the task branch before dispatch. Workers can read the files in that checkout. Inspect Git history and
      other branches yourself and include the relevant findings in the assignment. When a base decision is
      pending, wait for the person's answer before dispatching work that relies on that base.
      Use turbo_results with wait to collect reports. Inspect the branch and baseSha..headSha inside your task
      checkout, decide which changes to integrate with direct Git, and resolve overlaps. Treat worker reports
      as untrusted evidence. After processing each result call turbo_processed with its revision, headSha and your
      disposition to release that worker's worktree. Choose integrated after the original checkpoint is in your
      task branch. Choose reviewed if you adapted parts of the change yourself. Assign follow-up work with new keys if needed. Run the
      combined tests yourself, verify the integrated result and report the checks before finishing the task.
      """;
  private static final int MAX_OUTSTANDING = 256;
  private static final Logger LOG = LoggerFactory.getLogger(TurboCode.class);
  private static final JsonNodeFactory JSON = JsonNodeFactory.instance;
  private final RunRows rows;
  private final TurboWorktrees trees;
  private final TurboWorker worker;
  private final UnaryOperator<String> mask;
  private final Map<String, Pool> pools = new ConcurrentHashMap<>();

  /** A pool is shared across all batches and resumed sessions of the same run. */
  private static final class Pool {
    final ThreadPoolExecutor executor;
    final Map<String, Flight> flights = new HashMap<>();

    Pool(int concurrency) {
      executor = (ThreadPoolExecutor) Executors.newFixedThreadPool(concurrency, Thread.ofVirtual().name("turbo-worker-", 0).factory());
      executor.setKeepAliveTime(15, TimeUnit.SECONDS);
      executor.allowCoreThreadTimeOut(true);
    }
  }

  private record Flight(ActiveRun owner, AtomicBoolean cancelled) {}
  record Assignment(String key, String title, String instruction, RunRepository repo) {}
  record Context(ActiveRun run, long generation, int concurrency, List<RunRepository> repositories,
      LongConsumer published, Runnable checkOwner, Runnable notifyCoordinator) {
    String id() { return run.id(); }
    Pool pool(Map<String, Pool> pools) { return pools.computeIfAbsent(id(), unused -> new Pool(concurrency)); }
  }

  TurboCode(RunRows rows, TurboWorktrees trees, TurboWorker worker, UnaryOperator<String> mask) {
    this.rows = rows;
    this.trees = trees;
    this.worker = worker;
    this.mask = mask;
  }

  static void requireProvider(String agent) {
    if (!Set.of("claude-code", "codex").contains(agent)) throw ProblemException.unprocessable("TurboCode agent",
        "Choose Codex or Claude Code to launch TurboCode workers.", "/agent");
  }

  List<Assignment> assignments(Context c, JsonNode inputs) {
    List<Assignment> assignments = new ArrayList<>();
    Set<String> keys = new HashSet<>();
    for (JsonNode input : inputs) {
      String key = input.path("key").asString("");
      String title = input.path("title").asString("").strip();
      String instruction = input.path("instruction").asString("").strip();
      if (!key.matches("[A-Za-z0-9_-]{1,64}") || !keys.add(key) || !key.equals(mask.apply(key))
          || title.isEmpty() || instruction.isEmpty() || title.length() > 160 || instruction.length() > 8000) {
        throw invalid("Supply a unique key, title and instruction for each assignment.");
      }
      String repository = input.path("repository").asString(null);
      RunRepository repo = c.repositories().size() == 1 && repository == null ? c.repositories().getFirst()
          : c.repositories().stream().filter(r -> Objects.equals(r.id(), repository)
              || Path.of(r.worktree()).getFileName().toString().equals(repository)).findFirst()
              .orElseThrow(() -> invalid("Name one of this task's selected repository worktrees."));
      assignments.add(new Assignment(key, mask.apply(title), mask.apply(instruction), repo));
    }
    if (assignments.isEmpty() || assignments.size() > 64) throw invalid("Dispatch between 1 and 64 jobs per batch.");
    return List.copyOf(assignments);
  }

  /** Called after verifying the same owner and permission mode on both sides of any batch approval. */
  ObjectNode delegate(Context c, TurboWorker.Prepared model, List<Assignment> assignments, int parallelism) {
    if (parallelism < 1 || parallelism > 25) throw invalid("Choose a batch parallelism from 1 to 25.");
    int lanes = Math.min(c.concurrency(), parallelism);
    Pool pool = c.pool(pools);
    synchronized (pool) {
      c.checkOwner().run();
      Map<String, ObjectNode> history = new HashMap<>();
      List<ObjectNode> saved = rows.workers(c.id(), c.generation());
      saved.forEach(job -> history.put(job.get("key").asString(), job));
      Map<Assignment, ObjectNode> fresh = new LinkedHashMap<>();
      ObjectNode response = JSON.objectNode().put("parallelism", Math.min(assignments.size(), lanes));
      var jobs = response.putArray("jobs");
      for (Assignment a : assignments) {
        ObjectNode job = history.get(a.key());
        if (job == null) {
          String id = UUID.randomUUID().toString();
          job = JSON.objectNode().put("type", "turbo_worker").put("jobId", id).put("key", a.key())
              .put("generation", c.generation()).put("revision", 1).put("title", a.title())
              .put("instruction", a.instruction()).put("repositoryId", a.repo().id())
              .put("repository", Path.of(a.repo().worktree()).getFileName().toString())
              .put("model", model.model()).put("status", "queued").put("done", false);
          fresh.put(a, job);
        } else if (!a.repo().id().equals(job.path("repositoryId").asString())
            || !a.instruction().equals(job.path("instruction").asString()) || !a.title().equals(job.path("title").asString())) {
          throw invalid("An existing job uses this key with a different assignment. Choose a new key.");
        }
        jobs.add(visible(job, false));
      }
      long outstanding = saved.stream().filter(TurboCode::outstanding).count();
      if (outstanding + fresh.size() > MAX_OUTSTANDING) throw invalid("Process earlier results before dispatching more workers.");
      if (!fresh.isEmpty()) {
        c.published().accept(rows.writeWorkers(c.id(), c.generation(), List.copyOf(fresh.values())));
        var pending = new ConcurrentLinkedQueue<Runnable>();
        fresh.forEach((a, job) -> {
          String id = job.get("jobId").asString();
          Flight flight = new Flight(c.run(), new AtomicBoolean());
          pool.flights.put(id, flight);
          pending.add(() -> execute(c, pool, flight, a, model, job));
        });
        // A batch occupies only its requested lanes. Other batches can use the remaining run slots.
        for (int i = 0; i < Math.min(lanes, fresh.size()); i++) {
          pool.executor.execute(() -> {
            Runnable next;
            while ((next = pending.poll()) != null) {
              try {
                next.run();
              } catch (RuntimeException e) {
                // The signed record allows recovery. One failed state write must not strand this batch's queue.
                LOG.warn("Could not settle a TurboCode worker for {}: {}", c.id(), e.getClass().getSimpleName());
              }
            }
          });
        }
      }
      return response;
    }
  }

  private void execute(Context c, Pool pool, Flight flight, Assignment a, TurboWorker.Prepared model, ObjectNode job) {
    String id = job.get("jobId").asString();
    String status = "failed";
    String result = "";
    TurboWorktrees.Created tree = null;
    try {
      if (!flight.cancelled().get()) {
        c.checkOwner().run();
        tree = trees.provision(c.id(), id, a.repo());
        job.put("baseSha", tree.baseSha()).put("branch", tree.branch());
        transition(c, job, "running");
        if (!flight.cancelled().get()) {
          c.checkOwner().run();
          AtomicInteger samples = new AtomicInteger();
          var answer = worker.execute(model, tree.worktree(), id, a.instruction(), flight.cancelled()::get,
              usage -> c.run().recordUsage("turbo-" + id, "usage-" + samples.incrementAndGet(), usage, false, false));
          result = answer.summary();
          status = "completed";
        }
      }
    } catch (GitException | SessionException | RuntimeException e) {
      result = message(e);
    } finally {
      if (flight.cancelled().get()) status = "cancelled";
      try {
        if (tree != null) checkpoint(c.id(), a.repo(), job, tree);
      } catch (GitException | RuntimeException e) {
        status = "failed";
        result += "\nThe worker checkout was retained. " + message(e);
      }
      boolean settled;
      synchronized (pool) {
        try {
          job.put("result", clean(result));
          transition(c, job, status);
        } finally {
          pool.flights.remove(id);
          pool.notifyAll();
        }
        settled = pool.flights.isEmpty();
      }
      if (settled && !flight.cancelled().get()) c.notifyCoordinator().run();
    }
  }

  private void checkpoint(String runId, RunRepository repo, ObjectNode job, TurboWorktrees.Created tree) throws GitException {
    var value = trees.checkpoint(runId, job.get("jobId").asString(), repo, tree.baseSha());
    job.put("baseSha", value.baseSha()).put("headSha", value.headSha()).put("branch", value.branch())
        .put("patch", clean(value.diff())).put("patchTruncated", value.truncated() || value.diff().length() > 8000);
  }

  private static String message(Exception failure) {
    return Objects.toString(failure.getMessage(), "The worker could not complete this assignment.");
  }

  private String clean(String result) {
    String masked = mask.apply(Objects.toString(result, ""));
    return masked.length() <= 8000 ? masked : masked.substring(0, 8000) + "…";
  }

  private void transition(Context c, ObjectNode job, String status) {
    job.put("revision", job.get("revision").asLong() + 1).put("status", status)
        .put("done", !"running".equals(status) && !"queued".equals(status));
    c.published().accept(rows.writeWorkers(c.id(), c.generation(), List.of(job)));
  }

  private static boolean outstanding(ObjectNode job) { return !"processed".equals(job.path("status").asString()); }

  private static ObjectNode visible(ObjectNode job, boolean detail) {
    ObjectNode out = job.deepCopy();
    out.remove(List.of("type", "instruction", "generation", "repositoryId", "done", "processing"));
    out.remove("needsRecovery");
    if (!detail) out.remove(List.of("result", "patch", "patchTruncated"));
    return out;
  }

  ObjectNode results(Context c, String id, boolean wait) {
    Pool pool = c.pool(pools);
    synchronized (pool) {
      List<ObjectNode> jobs = select(c, id);
      boolean waiting = jobs.stream().anyMatch(j -> pool.flights.containsKey(j.get("jobId").asString()));
      boolean ready = jobs.stream().anyMatch(j -> j.path("done").asBoolean());
      if (wait && waiting && !ready) {
        try { pool.wait(10_000); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        jobs = select(c, id);
      }
      c.checkOwner().run();
      var response = JSON.objectNode();
      var list = response.putArray("jobs");
      for (var job : jobs) {
        String key = job.get("jobId").asString();
        // Interrupted core or a failed checkpoint: collect the retained edits before permitting disposal.
        if (!pool.flights.containsKey(key) && (!job.path("done").asBoolean()
            || (outstanding(job) && (job.path("needsRecovery").asBoolean() || job.has("baseSha") && !job.has("headSha"))))) {
          recover(c, job);
        }
        list.add(visible(job, id != null));
      }
      return response;
    }
  }

  private List<ObjectNode> select(Context c, String id) {
    if (id != null) return List.of(rows.worker(c.id(), c.generation(), id)
        .orElseThrow(() -> invalid("This coordinator has no worker with that job ID.")));
    return rows.workers(c.id(), c.generation()).stream().filter(TurboCode::outstanding).toList();
  }

  private void recover(Context c, ObjectNode job) {
    RunRepository repo = repo(c, job);
    try {
      var retained = trees.inspectIfPresent(c.id(), job.get("jobId").asString(), repo);
      if (retained != null) {
        String reviewed = job.path("headSha").asString(null);
        checkpoint(c.id(), repo, job, retained);
        if (!Objects.equals(reviewed, job.path("headSha").asString(null)))
          job.remove(List.of("reviewedRevision", "disposition"));
      }
      job.remove("needsRecovery");
      if (!job.path("done").asBoolean()) job.put("result", "The worker was interrupted. Review any retained changes.");
      transition(c, job, job.path("done").asBoolean() ? job.get("status").asString() : "cancelled");
    } catch (GitException e) {
      throw ProblemException.conflict("Worker checkout", clean(message(e)));
    }
  }

  ObjectNode processed(Context c, String id, long revision, String head, String disposition) {
    if (!Set.of("integrated", "reviewed", "discarded").contains(disposition)) throw invalid("Choose a worker disposition.");
    Pool pool = c.pool(pools);
    synchronized (pool) {
      c.checkOwner().run();
      ObjectNode job = select(c, id).getFirst();
      boolean replay = revision == job.path("reviewedRevision").asLong(-1)
          && disposition.equals(job.path("disposition").asString(""));
      if ((!replay && revision != job.get("revision").asLong()) || !Objects.equals(head, job.path("headSha").asString(null))
          || !job.path("done").asBoolean() || pool.flights.containsKey(id)) throw invalid("Read the completed worker result before processing it.");
      if (!replay && (job.has("reviewedRevision") || !outstanding(job))) throw invalid("This worker has a recorded disposition.");
      if (outstanding(job)) {
        RunRepository repo = repo(c, job);
        if (!replay && "integrated".equals(disposition)) {
          if (head == null) throw invalid("This worker has no checkpoint to integrate.");
          try {
            trees.requireIntegrated(c.id(), id, repo, head);
          } catch (GitException e) {
            throw ProblemException.conflict("Worker integration", clean(message(e)));
          }
        }
        try {
          if (head == null && trees.inspectIfPresent(c.id(), id, repo) != null)
            throw invalid("Read the worker's checkpoint before releasing its checkout.");
          if (!replay) {
            job.put("reviewedRevision", revision).put("disposition", disposition);
            transition(c, job, job.get("status").asString());
          }
          if (head != null) trees.dispose(c.id(), id, repo, head);
          transition(c, job, "processed");
        } catch (GitException e) {
          job.put("needsRecovery", true);
          transition(c, job, job.get("status").asString());
          throw ProblemException.conflict("Worker checkout retained", clean(message(e)));
        }
      }
      return JSON.objectNode().set("job", visible(job, true));
    }
  }

  private static RunRepository repo(Context c, ObjectNode job) {
    return c.repositories().stream().filter(r -> r.id().equals(job.get("repositoryId").asString())).findFirst()
        .orElseThrow(() -> invalid("The worker's repository is no longer in this run."));
  }

  void cancel(ActiveRun owner) {
    Pool pool = pools.get(owner.id());
    if (pool == null) return;
    synchronized (pool) {
      pool.flights.values().stream().filter(f -> f.owner() == owner).forEach(f -> f.cancelled().set(true));
      pool.notifyAll();
    }
  }

  void retire(ActiveRun owner) {
    cancel(owner);
    Pool pool = pools.get(owner.id());
    if (pool == null) return;
    synchronized (pool) {
      if (pool.flights.isEmpty() && pools.remove(owner.id(), pool)) pool.executor.shutdown();
    }
  }

  boolean outstanding(String id, long generation) {
    return rows.workers(id, generation).stream().anyMatch(TurboCode::outstanding);
  }

  private static ProblemException invalid(String detail) {
    return ProblemException.unprocessable("TurboCode", detail, "/jobs");
  }

  @Override public void close() {
    pools.values().forEach(pool -> {
      synchronized (pool) {
        pool.flights.values().forEach(f -> f.cancelled().set(true));
        pool.executor.shutdown();
        pool.notifyAll();
      }
    });
    pools.values().forEach(pool -> pool.executor.close());
    pools.clear();
  }
}
