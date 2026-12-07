package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class RunContextMaintenanceTest {
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private final RunService runs = mock(RunService.class);
  private final RunContextCompressor compressor = mock(RunContextCompressor.class);
  private final Clock clock = mock(Clock.class);
  private final Launch launch = new Launch(Path.of("fake-agent"), List.of(), Map.of());
  private final RunService.ContextWork work = new RunService.ContextWork("task", "codex", "account", 2, "model",
      11, 49, "Reviewed earlier work", List.of("First new messages", "Later new messages"));

  @Test
  void foldsChunksIntoOneCheckpointUsingTheSelectedAccountAndModel() {
    when(clock.instant()).thenReturn(Instant.EPOCH);
    when(runs.contextCandidates()).thenReturn(Map.of("task", 49L));
    when(runs.contextWork("task")).thenReturn(work);
    when(runs.contextLaunch(work)).thenReturn(launch);
    when(compressor.compress(eq("codex"), eq(launch), eq("model"), anyString(), any())).thenAnswer(call -> {
      var input = JSON.readTree((String) call.getArgument(3));
      if ("First new messages".equals(input.path("conversation").asString())) {
        assertThat(input.path("previousSummary").asString()).isEqualTo("Reviewed earlier work");
        return "First summary";
      }
      assertThat(input.path("conversation").asString()).isEqualTo("Later new messages");
      assertThat(input.path("previousSummary").asString()).isEqualTo("First summary");
      return "Combined summary";
    });
    try (var worker = new RunContextMaintenance(runs, compressor, clock)) {
      worker.refresh();
    }
    verify(runs, times(2)).contextLaunch(work);
    verify(runs).saveContext(work, "Combined summary");
  }

  @Test
  void losingTheCurrentAccountBetweenChunksDiscardsPartialWorkAndRetriesAfterBackoff() {
    Instant start = Instant.parse("2026-01-01T10:00:00Z");
    when(clock.instant()).thenReturn(start);
    when(runs.contextCandidates()).thenReturn(Map.of("task", 49L));
    when(runs.contextWork("task")).thenReturn(work);
    when(runs.contextLaunch(work)).thenReturn(launch, (Launch) null);
    when(compressor.compress(eq("codex"), eq(launch), eq("model"), anyString(), any())).thenReturn("First summary");
    try (var worker = new RunContextMaintenance(runs, compressor, clock)) {
      worker.refresh();
      verify(runs, times(2)).contextLaunch(work);
      verify(compressor).compress(eq("codex"), eq(launch), eq("model"), anyString(), any());
      verify(runs, never()).saveContext(any(), anyString());

      when(clock.instant()).thenReturn(start.plusSeconds(899));
      worker.refresh();
      verify(runs).contextWork("task");
      when(clock.instant()).thenReturn(start.plusSeconds(900));
      worker.refresh();
      verify(runs, times(2)).contextWork("task");
    }
  }

  @Test
  void aRunBelowThresholdIsOnlyReadAgainOnceThereAreNewItems() {
    when(clock.instant()).thenReturn(Instant.EPOCH);
    when(runs.contextCandidates()).thenReturn(Map.of("task", 17L));
    try (var worker = new RunContextMaintenance(runs, compressor, clock)) {
      worker.refresh();
      worker.refresh();
      verify(runs).contextWork("task");
      when(runs.contextCandidates()).thenReturn(Map.of("task", 18L));
      worker.refresh();
      verify(runs, times(2)).contextWork("task");
      verifyNoInteractions(compressor);
    }
  }
}
