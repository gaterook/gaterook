package com.gaterook.core.development.internal.agents;

import com.gaterook.core.development.internal.process.AgentProcess;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import java.io.IOException;
import java.io.Reader;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Consumer;
import tools.jackson.databind.node.JsonNodeFactory;

/**
 * Long-running work of the Development tab (a sign-in, an installer) as jobs kept in memory: a state and the output
 * lines of the program, each with a sequence number so that the UI asks for {@code after=<last seq>}. Every line passes
 * the {@link Masker} before it is kept, so nothing a program prints reaches the UI, a log or an event as it was. A job
 * ends by exit, timeout (the whole process tree is stopped) or cancel; finished jobs are kept for a while, a few at most.
 * Events say that a job exists or changed state, never what it printed.
 */
public final class Jobs {

  public enum State {
    RUNNING("running"), SUCCEEDED("succeeded"), FAILED("failed"), CANCELLED("cancelled"), TIMED_OUT("timedOut");

    private final String id;

    State(String id) {
      this.id = id;
    }

    public String id() {
      return id;
    }

    public boolean running() {
      return this == RUNNING;
    }
  }

  public record Line(long seq, String text) {}

  /** What {@link #snapshot} answers: the lines after {@code after}, the state, the exit code once there is one. */
  public record Snapshot(String id, String kind, String subject, State state, Integer exitCode, List<Line> lines,
      long last, Instant startedAt, Instant endedAt) {}

  /** The result of a watched program, given to the job's follow-up. */
  public record Outcome(State state, Integer exitCode, List<String> lines) {}

  static final int MAX_LINES = 2000;
  static final int MAX_LINE = 4096;
  private static final int KEEP_FINISHED = 32;
  private static final Duration KEEP_FOR = Duration.ofHours(1);

  /** One job; created by {@link #start}. */
  public final class Job {
    private final String id = Ids.next("jb_");
    private final String kind;
    private final String subject;
    private final Instant startedAt;
    private final Deque<Line> lines = new ArrayDeque<>();
    private long seq;
    private State state = State.RUNNING;
    private Integer exitCode;
    private volatile Instant endedAt;
    private volatile boolean cancelRequested;
    private volatile Runnable stopper = () -> {};

    private Job(String kind, String subject, Instant now) {
      this.kind = kind;
      this.subject = subject;
      this.startedAt = now;
    }

    public String id() {
      return id;
    }

    /** Keeps one line of output, masked and cut to {@value #MAX_LINE} characters. */
    public synchronized void line(String raw) {
      String masked = Objects.requireNonNullElse(masker.log(raw), "");
      String text = masked.length() > MAX_LINE ? masked.substring(0, MAX_LINE) + "…" : masked;
      lines.addLast(new Line(++seq, text));
      if (lines.size() > MAX_LINES) {
        lines.removeFirst();
      }
    }

    public boolean cancelRequested() {
      return cancelRequested;
    }

    /** Ends the job; the first call wins. */
    public void finish(State end, Integer exit) {
      boolean changed;
      synchronized (this) {
        changed = state.running();
        if (changed) {
          state = end;
          exitCode = exit;
          endedAt = clock.instant();
        }
      }
      if (changed) {
        announce(this);
      }
    }

    synchronized Snapshot snapshot(long after) {
      List<Line> out = lines.stream().filter(l -> l.seq() > after).toList();
      return new Snapshot(id, kind, subject, state, exitCode, out, seq, startedAt, endedAt);
    }

    synchronized List<String> texts() {
      return lines.stream().map(Line::text).toList();
    }

    private synchronized boolean running() {
      return state.running();
    }
  }

  private final Masker masker;
  private final EventBus events;
  private final Clock clock;
  private final Map<String, Job> jobs = new ConcurrentHashMap<>();

  public Jobs(Masker masker, EventBus events, Clock clock) {
    this.masker = masker;
    this.events = events;
    this.clock = clock;
  }

  public Job start(String kind, String subject) {
    prune();
    Job job = new Job(kind, subject, clock.instant());
    jobs.put(job.id, job);
    announce(job);
    return job;
  }

  /** The job's state and its lines with a sequence number greater than {@code after}; 404 for an id nobody has. */
  public Snapshot snapshot(String id, long after) {
    Job job = id == null ? null : jobs.get(id);
    if (job == null) {
      throw ProblemException.notFound("Job not found", "There is no such job, or it was forgotten.");
    }
    return job.snapshot(Math.max(0, after));
  }

  /** Whether the job exists and hasn't ended. */
  public boolean running(String id) {
    Job job = id == null ? null : jobs.get(id);
    return job != null && job.running();
  }

  /** Asks a running job to stop: its process tree is stopped and the job ends as cancelled. */
  public void cancel(String id) {
    Job job = id == null ? null : jobs.get(id);
    if (job == null) {
      throw ProblemException.notFound("Job not found", "There is no such job, or it was forgotten.");
    }
    if (job.running()) {
      job.cancelRequested = true;
      job.stopper.run();
    }
  }

  /**
   * Follows {@code process} on a thread of its own: its output becomes the job's lines, and the job ends with the
   * program, at {@code timeout} (the tree is stopped) or on {@link #cancel}. {@code after} gets the outcome before the
   * job is marked finished, so that what it records is there when the UI sees the job end.
   */
  public void watch(Job job, AgentProcess process, Duration timeout, Consumer<Outcome> after) {
    job.stopper = process::stop;
    Thread reader = Thread.ofVirtual().unstarted(() -> {
      try {
        String line;
        while ((line = boundedLine(process.output())) != null) {
          job.line(line);
        }
      } catch (IOException e) {
        // The process ended under the reader.
      }
    });
    reader.start();
    Thread.ofVirtual().start(() -> {
      State end;
      Integer exit = null;
      try {
        Optional<Integer> code = process.waitFor(timeout);
        if (code.isEmpty()) {
          process.stop();
          end = job.cancelRequested() ? State.CANCELLED : State.TIMED_OUT;
        } else {
          exit = code.get();
          end = job.cancelRequested() ? State.CANCELLED : exit == 0 ? State.SUCCEEDED : State.FAILED;
        }
        reader.join(2000);
        // Whatever the program left running (a background helper) goes with it.
        process.stop();
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        process.stop();
        end = State.CANCELLED;
      }
      if (end == State.TIMED_OUT) {
        job.line("Stopped: it didn't finish in " + timeout.toMinutes() + " minutes.");
      }
      try {
        after.accept(new Outcome(end, exit, job.texts()));
      } finally {
        job.finish(end, exit);
      }
    });
  }

  private void announce(Job job) {
    events.publish("development.job", JsonNodeFactory.instance.objectNode().put("jobId", job.id)
        .put("state", job.snapshot(0).state().id()));
  }

  private void prune() {
    Instant old = clock.instant().minus(KEEP_FOR);
    List<Job> finished = new ArrayList<>(jobs.values().stream().filter(j -> !j.running()).toList());
    finished.sort(Comparator.comparing((Job j) -> j.endedAt == null ? j.startedAt : j.endedAt).reversed());
    for (int i = 0; i < finished.size(); i++) {
      Job j = finished.get(i);
      if (i >= KEEP_FINISHED || (j.endedAt != null && j.endedAt.isBefore(old))) {
        jobs.remove(j.id);
      }
    }
  }

  /** One line without its end, at most {@value #MAX_LINE} characters kept: a program can't fill the memory with one. */
  static String boundedLine(Reader in) throws IOException {
    StringBuilder line = new StringBuilder();
    int c;
    boolean any = false;
    while ((c = in.read()) != -1) {
      any = true;
      if (c == '\n') {
        break;
      }
      if (c != '\r' && line.length() <= MAX_LINE) {
        line.append((char) c);
      }
    }
    return any ? line.toString() : null;
  }
}
