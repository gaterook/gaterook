package com.gaterook.core.development.internal.process;

import java.io.BufferedReader;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Optional;
import java.util.concurrent.TimeUnit;

/** One program started by {@link AgentProcessLauncher}: no stdin, stdout and stderr merged, its whole tree stopped together. */
public final class AgentProcess {

  private final Process process;
  private final ProcessReaper reaper;
  private final Duration grace;
  private final BufferedReader output;

  AgentProcess(Process process, ProcessReaper reaper, Duration grace) {
    this.process = process;
    this.reaper = reaper;
    this.grace = grace;
    this.output = new BufferedReader(new java.io.InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8));
    // Whatever way it ends, the record of it goes.
    process.onExit().thenRun(() -> reaper.forget(process.pid()));
  }

  public long pid() {
    return process.pid();
  }

  public boolean alive() {
    return process.isAlive();
  }

  /** What the program prints, standard output and error together; for one reading thread. */
  public BufferedReader output() {
    return output;
  }

  /** The exit code if the program ends within {@code timeout}, else empty. */
  public Optional<Integer> waitFor(Duration timeout) throws InterruptedException {
    if (!process.waitFor(timeout.toNanos(), TimeUnit.NANOSECONDS)) {
      return Optional.empty();
    }
    // The exit callback forgets it too, but later: once the caller has seen the end, nothing writes the record.
    reaper.forget(process.pid());
    return Optional.of(process.exitValue());
  }

  /** TERM to the program and everything it started, KILL for what is still there after the grace period. */
  public void stop() {
    reaper.stop(process, grace);
  }
}
