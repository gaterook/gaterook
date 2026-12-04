package com.gaterook.core.development.internal.process;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

/** What a coding agent's program inherits, how it ends, and what a crashed core leaves behind. */
@DisabledOnOs(OS.WINDOWS)
class AgentProcessLauncherTest {

  @TempDir
  Path dir;

  private AgentProcessLauncher launcher() {
    return new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/processes.json")), System::getenv,
        program -> "/usr/bin:/bin", Duration.ofMillis(300));
  }

  private Path script(String name, String body) throws Exception {
    Path p = Files.writeString(dir.resolve(name), "#!/bin/sh\n" + body + "\n");
    p.toFile().setExecutable(true);
    return p;
  }

  private static List<String> lines(AgentProcess p) throws Exception {
    List<String> out = new ArrayList<>();
    String line;
    while ((line = p.output().readLine()) != null) {
      out.add(line);
    }
    return out;
  }

  @Test
  void theEnvironmentIsAnAllowlistAndNeverCarriesTheCoresSecrets() {
    Map<String, String> core = Map.ofEntries(Map.entry("HOME", "/home/u"), Map.entry("USER", "u"),
        Map.entry("LANG", "en_US.UTF-8"), Map.entry("LC_ALL", "C"), Map.entry("XDG_CONFIG_HOME", "/x"),
        Map.entry("SSH_AUTH_SOCK", "/s"), Map.entry("TMPDIR", "/t"), Map.entry("HTTPS_PROXY", "http://p:1"),
        Map.entry("https_proxy", "http://p:1"), Map.entry("PATH", "/core/bin"), Map.entry("TERM", "xterm"),
        Map.entry("SHELL", "/bin/zsh"), Map.entry("GATEWAY_LAUNCH_SECRET", "launch-secret-value"),
        Map.entry("AWS_SECRET_ACCESS_KEY", "aws-secret"), Map.entry("ANTHROPIC_API_KEY", "sk-ant-1"),
        Map.entry("GITHUB_TOKEN", "ghp_x"), Map.entry("COPILOT_ALLOW_ALL", "1"),
        Map.entry("CLAUDE_CONFIG_DIR", "/someone/elses"));

    Map<String, String> env = AgentProcessLauncher.environment(core, "/login/bin:/usr/bin",
        Map.of("CODEX_HOME", "/acct/one"));

    assertThat(env).containsEntry("HOME", "/home/u").containsEntry("LC_ALL", "C")
        .containsEntry("XDG_CONFIG_HOME", "/x").containsEntry("SSH_AUTH_SOCK", "/s")
        .containsEntry("https_proxy", "http://p:1").containsEntry("HTTPS_PROXY", "http://p:1")
        .containsEntry("PATH", "/login/bin:/usr/bin").containsEntry("CODEX_HOME", "/acct/one");
    // Linux: a sign-in opens the browser through the desktop session and Antigravity reads the keyring over D-Bus.
    assertThat(AgentProcessLauncher.allowed("DISPLAY")).isTrue();
    assertThat(AgentProcessLauncher.allowed("WAYLAND_DISPLAY")).isTrue();
    assertThat(AgentProcessLauncher.allowed("DBUS_SESSION_BUS_ADDRESS")).isTrue();
    assertThat(env.keySet()).doesNotContain("GATEWAY_LAUNCH_SECRET", "AWS_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY",
        "GITHUB_TOKEN", "COPILOT_ALLOW_ALL", "CLAUDE_CONFIG_DIR");
  }

  @Test
  void aVariableOfTheRealEnvironmentOutsideTheAllowlistNeverReachesTheChild() throws Exception {
    List<String> outside = System.getenv().keySet().stream()
        .filter(n -> n.matches("[A-Za-z_][A-Za-z0-9_]*") && !AgentProcessLauncher.allowed(n)
            // Set by the launcher or by the shell that runs the script itself.
            && !Set.of("PATH", "PWD", "OLDPWD", "SHLVL", "_").contains(n)).toList();
    assumeTrue(!outside.isEmpty(), "the test JVM has no variable outside the allowlist");
    StringBuilder body = new StringBuilder();
    for (String n : outside) {
      body.append("[ -n \"${").append(n).append("+x}\" ] && echo LEAK:").append(n).append('\n');
    }
    body.append("echo done");

    AgentProcess p = launcher().start(script("probe.sh", body.toString()), List.of(), dir, Map.of());

    assertThat(lines(p)).containsExactly("done");
    assertThat(p.waitFor(Duration.ofSeconds(5))).contains(0);
  }

  @Test
  void aConversationProgramTalksOverStdinAndStdoutAndItsErrorsAreKeptApartAndBounded() throws Exception {
    String body = "echo warn 1>&2; i=0; while [ $i -lt 50 ]; do echo line$i 1>&2; i=$((i+1)); done; "
        + "head -c 5000 /dev/zero | tr '\\0' x 1>&2; echo 1>&2; read req; echo \"got $req\"; echo bye";
    PipedProcess p = launcher().startPiped(script("rpc.sh", body), List.of(), dir, Map.of());

    p.stdin().write("ping\n".getBytes(java.nio.charset.StandardCharsets.UTF_8));
    p.stdin().flush();
    var out = new java.io.BufferedReader(new java.io.InputStreamReader(p.stdout(),
        java.nio.charset.StandardCharsets.UTF_8));

    assertThat(out.readLine()).isEqualTo("got ping");
    assertThat(out.readLine()).isEqualTo("bye");
    assertThat(p.exited().get(5, java.util.concurrent.TimeUnit.SECONDS)).isZero();
    assertThat(Files.readString(dir.resolve("run/processes.json"))).isEqualTo("[]");
    // Error output never reached the protocol; only its last lines stay, each bounded.
    long end = System.nanoTime() + Duration.ofSeconds(5).toNanos();
    while (System.nanoTime() < end
        && (p.lastErrorLines().isEmpty() || !p.lastErrorLines().getLast().startsWith("x"))) {
      Thread.sleep(20);
    }
    List<String> tail = p.lastErrorLines();
    assertThat(tail).hasSize(PipedProcess.TAIL_LINES).doesNotContain("warn");
    assertThat(tail.getLast()).hasSize(PipedProcess.MAX_LINE + 1).endsWith("x…");
    assertThat(tail.get(tail.size() - 2)).isEqualTo("line49");
  }

  @Test
  void theChildHasNoStdinAndItsOutputComesMergedLineByLine() throws Exception {
    AgentProcess p = launcher().start(script("io.sh", "echo out; echo err 1>&2; cat; echo after-eof"), List.of(), dir,
        Map.of());

    assertThat(lines(p)).containsExactlyInAnyOrder("out", "err", "after-eof");
    assertThat(p.waitFor(Duration.ofSeconds(5))).contains(0);
    // Forgotten before waitFor returns, not some time after.
    assertThat(Files.readString(dir.resolve("run/processes.json"))).isEqualTo("[]");
  }

  @Test
  void stopTakesTheWholeTreeDownAndForgetsIt() throws Exception {
    ProcessReaper reaper = new ProcessReaper(dir.resolve("run/processes.json"));
    AgentProcessLauncher launcher = new AgentProcessLauncher(reaper, System::getenv, program -> "/usr/bin:/bin",
        Duration.ofMillis(300));
    AgentProcess p = launcher.start(script("tree.sh", "sleep 300 &\necho $!\nwait"), List.of(), dir, Map.of());
    long child = Long.parseLong(p.output().readLine().strip());
    assertThat(ProcessHandle.of(child)).isPresent();
    assertThat(reaper.live()).containsExactly(p.pid());

    p.stop();

    assertThat(p.alive()).isFalse();
    assertThat(ProcessHandle.of(child).filter(ProcessHandle::isAlive)).isEmpty();
    assertThat(reaper.live()).isEmpty();
  }

  @Test
  void aProcessThatIgnoresTermIsKilledAfterTheGracePeriod() throws Exception {
    AgentProcess p = launcher().start(script("stubborn.sh", "trap '' TERM\necho ready\nwhile true; do sleep 1; done"),
        List.of(), dir, Map.of());
    assertThat(p.output().readLine()).isEqualTo("ready");

    p.stop();

    assertThat(p.alive()).isFalse();
  }

  @Test
  void aCrashedCoresProcessIsStoppedAtTheNextStartButOnlyWhenItIsTheSameProcess() throws Exception {
    Path file = dir.resolve("run/processes.json");
    Process orphan = new ProcessBuilder("sleep", "300").start();
    Process stranger = new ProcessBuilder("sleep", "300").start();
    try {
      ProcessReaper crashed = new ProcessReaper(file);
      crashed.record(orphan.toHandle());
      crashed.record(stranger.toHandle());
      // The pid of the stranger came back to another process after a reboot: its recorded start differs.
      String text = Files.readString(file);
      String start = String.valueOf(stranger.toHandle().info().startInstant().orElseThrow().toEpochMilli());
      Files.writeString(file, text.replace(start, "1"));

      int stopped = new ProcessReaper(file).reapOrphans();

      assertThat(stopped).isEqualTo(1);
      assertThat(orphan.waitFor(5, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
      assertThat(stranger.isAlive()).isTrue();
      assertThat(new ProcessReaper(file).reapOrphans()).isZero();
    } finally {
      orphan.destroyForcibly();
      stranger.destroyForcibly();
    }
  }

  @Test
  void theAllowlistNamesNoSecretLookingVariable() {
    Set<String> names = Set.of("GATEWAY_LAUNCH_SECRET", "AWS_ACCESS_KEY_ID", "OPENAI_API_KEY", "GH_TOKEN", "NPM_TOKEN",
        "GOOGLE_APPLICATION_CREDENTIALS", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "COPILOT_HOME", "CURSOR_CONFIG_DIR");
    assertThat(names).noneMatch(AgentProcessLauncher::allowed);
  }
}
