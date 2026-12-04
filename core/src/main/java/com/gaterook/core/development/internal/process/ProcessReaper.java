package com.gaterook.core.development.internal.process;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.TimeUnit;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;

/**
 * {@code run/development-processes.json}: the pid and start time of every program of a coding agent (and every
 * installer) this core runs, so that a core that crashed stops at its next start what it left behind. A pid is
 * trusted only together with its start time: after a reboot the number may belong to someone else's process.
 */
public final class ProcessReaper {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final Duration KILL_WAIT = Duration.ofSeconds(2);

  private final Path file;
  private final Map<Long, Long> live = new LinkedHashMap<>();
  /** What the previous run recorded, read before this run records anything. */
  private List<long[]> previous;

  public ProcessReaper(Path file) {
    this.file = file;
    this.previous = read(file);
  }

  /** Stops the process trees a previous core left running, then forgets them; returns how many were stopped. */
  public synchronized int reapOrphans() {
    int stopped = 0;
    for (long[] e : previous) {
      Optional<ProcessHandle> p = ProcessHandle.of(e[0]).filter(h -> h.isAlive() && startedAt(h) == e[1]);
      if (p.isPresent() && e[1] > 0) {
        stopTree(p.get(), Duration.ofSeconds(2));
        stopped++;
      }
    }
    previous = List.of();
    write();
    return stopped;
  }

  synchronized void record(ProcessHandle process) {
    live.put(process.pid(), startedAt(process));
    write();
  }

  synchronized void forget(long pid) {
    if (live.remove(pid) != null) {
      write();
    }
  }

  /** The pids recorded as running now. */
  synchronized List<Long> live() {
    return List.copyOf(live.keySet());
  }

  /** Stops what this core still runs (its own shutdown). */
  public synchronized void stopAll() {
    for (Long pid : List.copyOf(live.keySet())) {
      ProcessHandle.of(pid).filter(ProcessHandle::isAlive).ifPresent(h -> stopTree(h, Duration.ofSeconds(2)));
    }
    live.clear();
    write();
  }

  /**
   * The process and its descendants: TERM, then KILL whatever is left after {@code grace}. Descendants are listed
   * again after the first pass: a child that started one meanwhile doesn't outlive its parent.
   */
  static void stopTree(ProcessHandle root, Duration grace) {
    List<ProcessHandle> tree = new ArrayList<>(root.descendants().toList());
    tree.add(root);
    tree.forEach(ProcessHandle::destroy);
    awaitEnd(tree, grace);
    List<ProcessHandle> left = new ArrayList<>(root.descendants().toList());
    left.addAll(tree);
    left.removeIf(h -> !h.isAlive());
    left.forEach(ProcessHandle::destroyForcibly);
    // KILL can't be refused but takes effect a moment later: the caller sees the tree gone.
    awaitEnd(left, KILL_WAIT);
  }

  /**
   * Stops the tree of a program this core started and forgets it. On return the program's own {@link Process} says
   * it ended (the JVM learns of an exit a moment after the system does) and nothing writes the record any more.
   */
  void stop(Process process, Duration grace) {
    stopTree(process.toHandle(), grace);
    try {
      process.waitFor(KILL_WAIT.toMillis(), TimeUnit.MILLISECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    forget(process.pid());
  }

  private static void awaitEnd(List<ProcessHandle> processes, Duration limit) {
    long end = System.nanoTime() + limit.toNanos();
    while (System.nanoTime() < end && processes.stream().anyMatch(ProcessHandle::isAlive)) {
      try {
        Thread.sleep(20);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        return;
      }
    }
  }

  private static long startedAt(ProcessHandle p) {
    return p.info().startInstant().map(Instant::toEpochMilli).orElse(0L);
  }

  private static List<long[]> read(Path file) {
    List<long[]> out = new ArrayList<>();
    if (!Files.isRegularFile(file)) {
      return out;
    }
    try {
      for (JsonNode e : JSON.readTree(Files.readString(file))) {
        out.add(new long[] {e.path("pid").asLong(-1), e.path("start").asLong(-1)});
      }
    } catch (IOException | RuntimeException e) {
      // An unreadable record names no process to stop; the next write replaces it.
    }
    return out;
  }

  private void write() {
    ArrayNode root = JSON.createArrayNode();
    live.forEach((pid, start) -> root.addObject().put("pid", pid).put("start", start));
    try {
      Files.createDirectories(file.getParent());
      Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
      Files.writeString(tmp, JSON.writeValueAsString(root));
      try {
        Files.setPosixFilePermissions(tmp, PosixFilePermissions.fromString("rw-------"));
      } catch (UnsupportedOperationException e) {
        // Windows: the folder's ACL protects it.
      }
      Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
    } catch (IOException | RuntimeException e) {
      // Losing the record only means an orphan after a crash; the running programs are unaffected.
    }
  }
}
