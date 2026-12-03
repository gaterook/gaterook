package com.gaterook.core.development.internal.agents;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.process.AgentProcess;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import java.io.StringReader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.OptionalLong;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/** Jobs keep masked, numbered lines and say only that they changed. */
class JobsTest {

  private static final String TOKEN = "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

  @TempDir
  Path dir;

  private final EventBus events = new EventBus(Clock.systemUTC());
  private final Jobs jobs = new Jobs(Masker.standard(), events, Clock.systemUTC());

  @Test
  void linesAreNumberedMaskedAndReadAfterASequenceNumber() {
    Jobs.Job job = jobs.start("sign-in", "codex/Work");

    job.line("Open https://example.test/device and enter ABCD-1234");
    job.line("token " + TOKEN + " leaked");
    job.line("done");

    Jobs.Snapshot all = jobs.snapshot(job.id(), 0);
    assertThat(all.lines()).extracting(Jobs.Line::seq).containsExactly(1L, 2L, 3L);
    assertThat(all.lines().get(0).text()).contains("ABCD-1234");
    assertThat(all.lines().get(1).text()).doesNotContain(TOKEN).contains(Masker.MASK);
    assertThat(all.last()).isEqualTo(3);
    assertThat(jobs.snapshot(job.id(), 2).lines()).extracting(Jobs.Line::text).containsExactly("done");
    assertThat(jobs.snapshot(job.id(), 3).lines()).isEmpty();
    assertThat(jobs.snapshot(job.id(), -5).lines()).hasSize(3);
  }

  @Test
  void anUnknownJobIsA404AndAnOverlongLineIsCutAndOldLinesFallOff() {
    assertThatThrownBy(() -> jobs.snapshot("jb_nope", 0)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> jobs.snapshot(null, 0)).isInstanceOf(ProblemException.class);

    Jobs.Job job = jobs.start("install", "codex");
    job.line("x".repeat(100_000));
    for (int i = 0; i < Jobs.MAX_LINES + 10; i++) {
      job.line("l" + i);
    }

    Jobs.Snapshot s = jobs.snapshot(job.id(), 0);
    assertThat(s.lines()).hasSize(Jobs.MAX_LINES);
    assertThat(s.lines().getFirst().seq()).isEqualTo(12);
    assertThat(s.last()).isEqualTo(Jobs.MAX_LINES + 11);
  }

  @Test
  void aSingleHugeLineFromAProgramIsReadBoundedNotWhole() throws Exception {
    StringReader in = new StringReader("a".repeat(1_000_000) + "\nnext\r\nlast");

    assertThat(Jobs.boundedLine(in)).hasSize(Jobs.MAX_LINE + 1);
    assertThat(Jobs.boundedLine(in)).isEqualTo("next");
    assertThat(Jobs.boundedLine(in)).isEqualTo("last");
    assertThat(Jobs.boundedLine(in)).isNull();
  }

  @Test
  void eventsSaySomethingChangedAndNeverWhatWasPrinted() throws Exception {
    EventBus.Subscription sub = events.subscribe(OptionalLong.empty());
    Jobs.Job job = jobs.start("sign-in", "codex/Work");
    job.line("secret looking " + TOKEN);
    job.finish(Jobs.State.SUCCEEDED, 0);
    job.finish(Jobs.State.FAILED, 1);

    List<JsonNode> seen = new ArrayList<>();
    java.util.Optional<EventBus.GatewayEvent> e;
    while ((e = sub.next(Duration.ofMillis(100))).isPresent()) {
      assertThat(e.get().type()).isEqualTo("development.job");
      seen.add(e.get().data());
    }
    assertThat(seen).hasSize(2);
    assertThat(seen.get(0).propertyNames()).containsExactlyInAnyOrder("jobId", "state");
    assertThat(seen.get(0).get("state").asString()).isEqualTo("running");
    assertThat(seen.get(1).get("state").asString()).isEqualTo("succeeded");
    assertThat(seen.toString()).doesNotContain("secret looking").doesNotContain(TOKEN);
    assertThat(jobs.snapshot(job.id(), 0).state()).isEqualTo(Jobs.State.SUCCEEDED);
  }

  // ── real processes ───────────────────────────────────────────────────────────────────────────────────────────

  private AgentProcess run(String body) throws Exception {
    Path script = Files.writeString(dir.resolve("p" + System.nanoTime() + ".sh"), "#!/bin/sh\n" + body + "\n");
    script.toFile().setExecutable(true);
    return new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/p.json")), System::getenv, p -> "/usr/bin:/bin",
        Duration.ofMillis(200)).start(script, List.of(), dir, Map.of());
  }

  private static Jobs.Outcome await(AtomicReference<Jobs.Outcome> outcome) throws Exception {
    long end = System.nanoTime() + Duration.ofSeconds(15).toNanos();
    while (outcome.get() == null && System.nanoTime() < end) {
      Thread.sleep(20);
    }
    return outcome.get();
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void aWatchedProgramsOutputBecomesMaskedLinesAndItsExitCodeTheState() throws Exception {
    Jobs.Job job = jobs.start("install", "codex");
    AtomicReference<Jobs.Outcome> outcome = new AtomicReference<>();

    jobs.watch(job, run("echo hello; echo " + TOKEN + " 1>&2; exit 3"), Duration.ofSeconds(10), outcome::set);

    assertThat(await(outcome).state()).isEqualTo(Jobs.State.FAILED);
    long end = System.nanoTime() + Duration.ofSeconds(5).toNanos();
    while (jobs.running(job.id()) && System.nanoTime() < end) {
      Thread.sleep(20);
    }
    Jobs.Snapshot s = jobs.snapshot(job.id(), 0);
    assertThat(s.state()).isEqualTo(Jobs.State.FAILED);
    assertThat(s.exitCode()).isEqualTo(3);
    assertThat(s.lines()).extracting(Jobs.Line::text).contains("hello").noneMatch(t -> t.contains(TOKEN));
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void aProgramThatRunsTooLongIsStoppedWithItsChildrenAndTheJobTimesOut() throws Exception {
    Jobs.Job job = jobs.start("install", "codex");
    AtomicReference<Jobs.Outcome> outcome = new AtomicReference<>();
    AgentProcess p = run("sleep 300 &\necho $!\nwait");

    jobs.watch(job, p, Duration.ofMillis(600), outcome::set);

    assertThat(await(outcome).state()).isEqualTo(Jobs.State.TIMED_OUT);
    assertThat(p.alive()).isFalse();
    long child = Long.parseLong(outcome.get().lines().getFirst().strip());
    assertThat(ProcessHandle.of(child).filter(ProcessHandle::isAlive)).isEmpty();
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void cancelStopsTheProgramAndTheJobEndsCancelled() throws Exception {
    Jobs.Job job = jobs.start("sign-in", "codex/Work");
    AtomicReference<Jobs.Outcome> outcome = new AtomicReference<>();
    AgentProcess p = run("echo waiting\nsleep 300");
    jobs.watch(job, p, Duration.ofSeconds(60), outcome::set);
    long end = System.nanoTime() + Duration.ofSeconds(5).toNanos();
    while (jobs.snapshot(job.id(), 0).lines().isEmpty() && System.nanoTime() < end) {
      Thread.sleep(20);
    }

    jobs.cancel(job.id());

    assertThat(await(outcome).state()).isEqualTo(Jobs.State.CANCELLED);
    assertThat(p.alive()).isFalse();
  }
}
