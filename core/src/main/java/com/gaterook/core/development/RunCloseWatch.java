package com.gaterook.core.development;

import java.time.Duration;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Follows the pull requests of the runs on Hand off and Close ({@link RunService#followClose}) on a thread of its own:
 * a first look soon after the core starts, then one every {@code every}. A zero or negative {@code every} turns it
 * off.
 */
public final class RunCloseWatch implements AutoCloseable {
  private static final Logger LOG = LoggerFactory.getLogger(RunCloseWatch.class);
  private static final Duration FIRST = Duration.ofSeconds(10);

  private final RunService runs;
  private final Duration every;
  private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("development-close-watch").factory());

  public RunCloseWatch(RunService runs, Duration every) {
    this.runs = runs;
    this.every = every;
  }

  public void start() {
    if (every.isZero() || every.isNegative()) {
      return;
    }
    long first = Math.min(FIRST.toMillis(), every.toMillis());
    worker.scheduleWithFixedDelay(this::look, first, every.toMillis(), TimeUnit.MILLISECONDS);
  }

  private void look() {
    try {
      runs.followClose();
    } catch (RuntimeException e) {
      // A failed look must not end the ones after it.
      LOG.warn("Development runs: pull requests not followed ({})", e.getClass().getSimpleName());
    }
  }

  @Override
  public void close() {
    worker.shutdownNow();
  }
}
