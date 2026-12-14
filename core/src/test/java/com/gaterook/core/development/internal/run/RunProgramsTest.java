package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.agents.AgentDetector;
import com.gaterook.core.development.internal.agents.AgentSpec;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** A preview of a run takes a program found able to run a moment ago as found; a run's start looks again (GR-62). */
class RunProgramsTest {

  private static final AgentSpec CODEX = AgentCatalog.find("codex").orElseThrow();
  private static final Duration REUSE = Duration.ofMinutes(5);
  private static final Instant NOW = Instant.parse("2026-12-14T22:00:00Z");

  @TempDir
  Path dir;

  private Path install() throws IOException {
    Path program = Files.writeString(dir.resolve("codex"), "#!/bin/sh\necho codex-cli 0.80.0\n");
    assertThat(program.toFile().setExecutable(true)).isTrue();
    return program;
  }

  private RunPrograms programs() {
    return new RunPrograms(null, Map.of("codex", dir.resolve("codex")));
  }

  @Test
  void aProgramFoundAbleToRunIsTakenAsFoundForAWhile() throws IOException {
    install();
    RunPrograms programs = programs();

    AgentDetector.Detection first = programs.recent(CODEX, NOW, REUSE);

    assertThat(first.state()).isEqualTo(AgentDetector.State.READY);
    assertThat(programs.recent(CODEX, NOW.plus(Duration.ofMinutes(4)), REUSE)).isSameAs(first);
    // Once that while is over, or for a clock that went back, it is looked for again.
    assertThat(programs.recent(CODEX, NOW.plus(REUSE), REUSE)).isNotSameAs(first).isEqualTo(first);
    AgentDetector.Detection later = programs.recent(CODEX, NOW.plus(REUSE), REUSE);
    assertThat(programs.recent(CODEX, NOW, REUSE)).isNotSameAs(later);
  }

  @Test
  void aProgramChangedOrGoneSinceIsLookedForAgain() throws IOException {
    Path program = install();
    RunPrograms programs = programs();
    AgentDetector.Detection first = programs.recent(CODEX, NOW, REUSE);

    Files.setLastModifiedTime(program, FileTime.from(Instant.parse("2026-12-14T21:00:00Z")));
    AgentDetector.Detection updated = programs.recent(CODEX, NOW, REUSE);
    assertThat(updated).isNotSameAs(first);
    assertThat(programs.recent(CODEX, NOW, REUSE)).isSameAs(updated);

    Files.delete(program);
    assertThat(programs.recent(CODEX, NOW, REUSE).state()).isEqualTo(AgentDetector.State.MISSING);
  }

  @Test
  void aMissingProgramIsLookedForEveryTimeSoAnInstallShowsAtOnce() throws IOException {
    RunPrograms programs = programs();
    assertThat(programs.recent(CODEX, NOW, REUSE).state()).isEqualTo(AgentDetector.State.MISSING);

    install();

    assertThat(programs.recent(CODEX, NOW, REUSE).state()).isEqualTo(AgentDetector.State.READY);
  }

  @Test
  void aStartLooksForTheProgramAgainWhateverAPreviewFound() throws IOException {
    Path program = install();
    RunPrograms programs = programs();
    assertThat(programs.recent(CODEX, NOW, REUSE).state()).isEqualTo(AgentDetector.State.READY);

    Files.delete(program);

    assertThat(programs.find(CODEX).state()).isEqualTo(AgentDetector.State.MISSING);
  }
}
