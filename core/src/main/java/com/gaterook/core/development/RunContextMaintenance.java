package com.gaterook.core.development;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.json.JsonMapper;

/** Compresses an active task's eligible dialogue off the agent and database threads. */
public final class RunContextMaintenance implements AutoCloseable {
  private static final Logger LOG = LoggerFactory.getLogger(RunContextMaintenance.class);
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final Duration RETRY_DELAY = Duration.ofMinutes(15);

  private final RunService runs;
  private final RunContextCompressor compressor;
  private final Clock clock;
  private final Map<String, Instant> retryAfter = new HashMap<>();
  private final Map<String, Long> checkedSequence = new HashMap<>();
  private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("development-context-summary").factory());

  public RunContextMaintenance(RunService runs, RunContextCompressor compressor, Clock clock) {
    this.runs = runs;
    this.compressor = compressor;
    this.clock = clock;
  }

  public void start() {
    worker.scheduleWithFixedDelay(this::refresh, 30, 30, TimeUnit.SECONDS);
  }

  void refresh() {
    Map<String, Long> candidates = runs.contextCandidates();
    retryAfter.keySet().retainAll(candidates.keySet());
    checkedSequence.keySet().retainAll(candidates.keySet());
    for (var candidate : candidates.entrySet()) {
      if (Thread.currentThread().isInterrupted()) return;
      String id = candidate.getKey();
      if (candidate.getValue().equals(checkedSequence.get(id))) continue;
      if (clock.instant().isBefore(retryAfter.getOrDefault(id, Instant.MIN))) continue;
      try {
        RunService.ContextWork work = runs.contextWork(id);
        if (work == null) {
          checkedSequence.put(id, candidate.getValue());
        } else if (!compress(work)) {
          retryAfter.put(id, clock.instant().plus(RETRY_DELAY));
        }
      } catch (RuntimeException e) {
        retryAfter.put(id, clock.instant().plus(RETRY_DELAY));
        LOG.warn("Context compression deferred for run {} ({})", id, e.getClass().getSimpleName());
      }
    }
  }

  private boolean compress(RunService.ContextWork work) {
    String memory = work.memory() == null ? "" : work.memory();
    for (String chunk : work.chunks()) {
      if (Thread.currentThread().isInterrupted()) return false;
      // A stop, account change or new generation can occur between any two model calls.
      Launch launch = runs.contextLaunch(work);
      if (launch == null) return false;
      String input = JSON.writeValueAsString(Map.of("previousSummary", memory, "conversation", chunk));
      String request = UUID.randomUUID().toString();
      memory = compressor.compress(work.agent(), launch, work.model(), input,
          usage -> runs.recordContextUsage(work, request, usage));
      if (memory == null || memory.isBlank()) return false;
    }
    return runs.saveContext(work, memory);
  }

  @Override
  public void close() {
    worker.shutdownNow();
  }
}
