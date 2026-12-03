package com.gaterook.core.development.internal.process;

import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.List;
import java.util.concurrent.CompletableFuture;

/**
 * A conversation program started by {@link AgentProcessLauncher#startPiped}: its standard input and output carry the
 * protocol; its error output is read apart and only its last lines are kept, for the error a run shows when the
 * program ends. The whole tree stops together.
 */
public final class PipedProcess {

  static final int TAIL_LINES = 40;
  static final int MAX_LINE = 2_000;

  private final Process process;
  private final ProcessReaper reaper;
  private final Duration grace;
  private final Deque<String> tail = new ArrayDeque<>();

  PipedProcess(Process process, ProcessReaper reaper, Duration grace) {
    this.process = process;
    this.reaper = reaper;
    this.grace = grace;
    Thread.ofVirtual().name("agent-stderr-" + process.pid()).start(() -> drain(process.getErrorStream()));
    // Whatever way it ends, the record of it goes.
    process.onExit().thenRun(() -> reaper.forget(process.pid()));
  }

  /** The program's standard input: the protocol's frames go here. */
  public OutputStream stdin() {
    return process.getOutputStream();
  }

  /** The program's standard output: the protocol's frames come from here. */
  public InputStream stdout() {
    return process.getInputStream();
  }

  /** The last lines of the error output, oldest first, each cut at {@value #MAX_LINE} characters; unmasked. */
  public List<String> lastErrorLines() {
    synchronized (tail) {
      return List.copyOf(tail);
    }
  }

  public long pid() {
    return process.pid();
  }

  public boolean alive() {
    return process.isAlive();
  }

  /** Completes with the exit code when the program ends. */
  public CompletableFuture<Integer> exited() {
    // Forgotten before it completes: once the caller has seen the end, nothing writes the record.
    return process.onExit().thenApply(p -> {
      reaper.forget(p.pid());
      return p.exitValue();
    });
  }

  /** TERM to the program and everything it started, KILL for what is still there after the grace period. */
  public void stop() {
    reaper.stop(process, grace);
  }

  /** Keeps the last lines; a line without an end never grows past {@value #MAX_LINE} characters in memory. */
  private void drain(InputStream errors) {
    try (Reader r = new InputStreamReader(errors, StandardCharsets.UTF_8)) {
      char[] buf = new char[4096];
      StringBuilder line = new StringBuilder();
      boolean cut = false;
      int n;
      while ((n = r.read(buf)) >= 0) {
        for (int i = 0; i < n; i++) {
          char c = buf[i];
          if (c == '\n') {
            keep(line, cut);
            line.setLength(0);
            cut = false;
          } else if (c != '\r') {
            if (line.length() < MAX_LINE) {
              line.append(c);
            } else {
              cut = true;
            }
          }
        }
      }
      if (!line.isEmpty()) {
        keep(line, cut);
      }
    } catch (IOException e) {
      // The program ended or its output closed: what was read is kept.
    }
  }

  private void keep(StringBuilder line, boolean cut) {
    String text = cut ? line + "…" : line.toString();
    synchronized (tail) {
      if (tail.size() == TAIL_LINES) {
        tail.removeFirst();
      }
      tail.addLast(text);
    }
  }
}
