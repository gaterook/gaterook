package com.gaterook.core.development.internal.agents;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

/** Fake programs in a temporary folder: ready, too old, missing, a hang, and output nobody can read a version from. */
class AgentDetectorTest {

  @TempDir
  Path dir;

  private AgentDetector detector(Duration timeout, Path... applicationDirs) {
    return new AgentDetector(name -> Optional.of(dir.resolve(name)).filter(Files::isExecutable),
        new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/p.json")), System::getenv, p -> "/usr/bin:/bin",
            Duration.ofMillis(200)), dir, timeout, List.of(applicationDirs));
  }

  private Path cli(String name, String body) throws Exception {
    Path p = dir.resolve(name);
    Files.createDirectories(p.getParent());
    Files.writeString(p, "#!/bin/sh\n" + body + "\n");
    p.toFile().setExecutable(true);
    return p;
  }

  private AgentDetector.Detection detect(String agent, Duration timeout) {
    return detector(timeout).detect(AgentCatalog.find(agent).orElseThrow());
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void aProgramAtOrAboveTheMinimumIsReadyAndItsVersionIsTheOneItPrints() throws Exception {
    cli("codex", "echo 'codex-cli 0.162.1'");

    AgentDetector.Detection d = detect("codex", Duration.ofSeconds(5));

    assertThat(d.state()).isEqualTo(AgentDetector.State.READY);
    assertThat(d.version()).isEqualTo("0.162.1");
    assertThat(d.program()).isEqualTo(dir.resolve("codex"));
    assertThat(d.state().id()).isEqualTo("ready");
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void choosesTheNewerCodexAcrossTerminalAndDesktopInstallations() throws Exception {
    var codex = AgentCatalog.find("codex").orElseThrow();
    var detector = detector(Duration.ofSeconds(5), dir.resolve("Applications"));
    var terminal = cli("codex", "echo 'codex-cli 0.173.0'");
    var bundled = cli("Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex", "echo 'codex-cli 0.177.4'");

    assertThat(detector.detect(codex)).isEqualTo(
        new AgentDetector.Detection(codex, AgentDetector.State.READY, bundled, "0.177.4"));
    cli("codex", "echo 'codex-cli 0.177.4'");
    assertThat(detector.detect(codex).program()).isEqualTo(terminal);
    cli("codex", "echo 'codex-cli 0.180.0'");
    assertThat(detector.detect(codex).program()).isEqualTo(terminal);
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void findsAStandaloneDesktopBundleAndFallsBackWhenItCannotRun() throws Exception {
    var codex = AgentCatalog.find("codex").orElseThrow();
    var detector = detector(Duration.ofSeconds(5), dir.resolve("Applications"));
    String executable = "Applications/Codex.app/Contents/Resources/codex";
    var bundled = cli(executable, "echo 'codex-cli 0.177.4'");

    assertThat(detector.detect(codex).program()).isEqualTo(bundled);
    assertThat(detector.detect(AgentCatalog.find("claude-code").orElseThrow()).state()).isEqualTo(AgentDetector.State.MISSING);
    var terminal = cli("codex", "echo 'codex-cli 0.173.0'");
    cli(executable, "exit 1");
    assertThat(detector.detect(codex)).isEqualTo(
        new AgentDetector.Detection(codex, AgentDetector.State.READY, terminal, "0.173.0"));
    cli("codex", "echo 'custom wrapper'");
    cli(executable, "echo 'codex-cli 0.130.0'");
    assertThat(detector.detect(codex)).isEqualTo(
        new AgentDetector.Detection(codex, AgentDetector.State.UNKNOWN, terminal, null));
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void oneSlowVersionCheckDoesNotDelayTheOtherCodexInstallationsProbe() throws Exception {
    var terminal = cli("codex", "while [ ! -f desktop-started ]; do sleep 0.05; done\necho 'codex-cli 0.180.0'");
    cli("Applications/Codex.app/Contents/Resources/codex", "touch desktop-started\necho 'codex-cli 0.177.4'");
    var detector = detector(Duration.ofSeconds(2), dir.resolve("Applications"));
    assertThat(detector.detect(AgentCatalog.find("codex").orElseThrow()).program()).isEqualTo(terminal);
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void aProgramBelowTheMinimumIsTooOld() throws Exception {
    cli("codex", "echo 'codex-cli 0.135.9'");
    cli("agy", "echo 'agy 1.5.4'");

    assertThat(detect("codex", Duration.ofSeconds(5)).state()).isEqualTo(AgentDetector.State.TOO_OLD);
    assertThat(detect("antigravity", Duration.ofSeconds(5)).state().id()).isEqualTo("tooOld");
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void dateVersionsAndAnAgentWithoutAMinimumAreReadyAndTheSecondProgramNameIsFound() throws Exception {
    cli("agent", "echo '2026.05.20-abc1234'");
    cli("claude", "echo '2.1.332 (Claude Code)'");
    cli("copilot", "echo 'GitHub Copilot CLI 1.0.88.'");

    AgentDetector.Detection cursor = detect("cursor", Duration.ofSeconds(5));
    assertThat(cursor.state()).isEqualTo(AgentDetector.State.READY);
    assertThat(cursor.version()).isEqualTo("2026.05.20");
    assertThat(cursor.program()).isEqualTo(dir.resolve("agent"));
    assertThat(detect("claude-code", Duration.ofSeconds(5)).state()).isEqualTo(AgentDetector.State.READY);
    assertThat(detect("copilot", Duration.ofSeconds(5)).version()).isEqualTo("1.0.88");
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void grokBuildUnifiedSemverMeetsTheCursorDateMinimum() throws Exception {
    cli("cursor-agent", "echo 'grok 2.0.13 (c886b8920efa, public 1.0.104) [unified]'");

    AgentDetector.Detection cursor = detect("cursor", Duration.ofSeconds(5));

    assertThat(cursor.version()).isEqualTo("2.0.13");
    assertThat(cursor.state()).isEqualTo(AgentDetector.State.READY);
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void aCursorDateBuildBelowTheMinimumIsStillTooOld() throws Exception {
    cli("cursor-agent", "echo '2026.05.19-deadbeef'");

    assertThat(detect("cursor", Duration.ofSeconds(5)).state()).isEqualTo(AgentDetector.State.TOO_OLD);
  }

  @Test
  void noProgramIsMissing() {
    AgentDetector.Detection d = detect("codex", Duration.ofSeconds(5));

    assertThat(d.state()).isEqualTo(AgentDetector.State.MISSING);
    assertThat(d.program()).isNull();
    assertThat(d.version()).isNull();
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void aProgramThatHangsIsStoppedAtTheTimeoutAndIsUnknown() throws Exception {
    cli("codex", "sleep 300 &\necho $! > " + dir.resolve("child.pid") + "\nwait");

    long started = System.nanoTime();
    AgentDetector.Detection d = detect("codex", Duration.ofMillis(500));

    assertThat(Duration.ofNanos(System.nanoTime() - started)).isLessThan(Duration.ofSeconds(5));
    assertThat(d.state()).isEqualTo(AgentDetector.State.UNKNOWN);
    assertThat(d.program()).isEqualTo(dir.resolve("codex"));
    long child = Long.parseLong(Files.readString(dir.resolve("child.pid")).strip());
    assertThat(ProcessHandle.of(child).filter(ProcessHandle::isAlive)).isEmpty();
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void outputWithoutAVersionOrAFailingProgramIsUnknown() throws Exception {
    cli("codex", "echo 'something went wrong, no number here'");
    cli("agy", "echo 'agy 1.9.9' >&2; exit 3");
    cli("copilot", "head -c 100000 /dev/zero | tr '\\0' 'x'");

    assertThat(detect("codex", Duration.ofSeconds(5)).state()).isEqualTo(AgentDetector.State.UNKNOWN);
    assertThat(detect("antigravity", Duration.ofSeconds(5)).state()).isEqualTo(AgentDetector.State.UNKNOWN);
    assertThat(detect("copilot", Duration.ofSeconds(5)).state()).isEqualTo(AgentDetector.State.UNKNOWN);
  }

  @Test
  void versionsAreComparedNumberBySegment() {
    assertThat(AgentDetector.version("v10.2.0-beta")).isEqualTo("10.2.0");
    assertThat(AgentDetector.version("no digits")).isNull();
    assertThat(AgentDetector.version("12345678901.1")).isNull();
    assertThat(AgentDetector.compare("0.9.0", "0.10.0")).isNegative();
    assertThat(AgentDetector.compare("2026.05.20", "2026.5.20")).isZero();
    assertThat(AgentDetector.compare("1.0", "1.0.0")).isZero();
    assertThat(AgentDetector.compare("1.5.5", "1.5.4")).isPositive();
    assertThat(AgentDetector.meetsMinimum("2.0.13", "2026.05.20")).isTrue();
    assertThat(AgentDetector.meetsMinimum("1.0.104", "2026.05.20")).isFalse();
    assertThat(AgentDetector.meetsMinimum("2026.05.19", "2026.05.20")).isFalse();
    assertThat(AgentDetector.meetsMinimum("2026.05.20", "2026.05.20")).isTrue();
    assertThat(AgentDetector.meetsMinimum("0.162.1", "0.136.0")).isTrue();
  }

  @Test
  void onWindowsTheVendorInstallFoldersAreSearched() {
    Path home = Path.of("C:\\Users\\u");
    Map<String, String> env = Map.of("LOCALAPPDATA", "C:\\Users\\u\\AppData\\Local", "APPDATA",
        "C:\\Users\\u\\AppData\\Roaming", "USERPROFILE", "C:\\Users\\u");

    List<Path> dirs = AgentDetector.usualDirs(true, env, home);

    assertThat(dirs).contains(Path.of("C:\\Users\\u").resolve(".local").resolve("bin"),
        Path.of("C:\\Users\\u\\AppData\\Local").resolve("Programs").resolve("OpenAI").resolve("Codex")
            .resolve("bin"),
        Path.of("C:\\Users\\u\\AppData\\Local").resolve("agy").resolve("bin"),
        Path.of("C:\\Users\\u\\AppData\\Local").resolve("cursor-agent"),
        Path.of("C:\\Users\\u\\AppData\\Roaming").resolve("npm"));
    assertThat(AgentDetector.usualDirs(true, Map.of(), home)).contains(home.resolve(".local").resolve("bin"));
    assertThat(AgentDetector.usualDirs(false, env, Path.of("/home/u"))).contains(Path.of("/home/u/.local/bin"),
        Path.of("/home/u/.claude/local"));
  }
}
