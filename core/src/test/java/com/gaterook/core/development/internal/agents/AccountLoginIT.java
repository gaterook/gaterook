package com.gaterook.core.development.internal.agents;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.testfixtures.TestCore;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

/** Signing in runs the agent's own login command with the account's folder, no stdin, and keeps what it prints masked. */
@DisabledOnOs(OS.WINDOWS)
class AccountLoginIT {

  private static final String TOKEN = "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

  private static TestCore core;
  private static AgentAccounts accounts;
  private static Jobs jobs;

  @TempDir
  Path dir;

  @BeforeAll
  static void start() throws Exception {
    core = TestCore.start("account-login", "--gateway.development.user-home=" + Files.createTempDirectory("gw-login-"));
    accounts = core.bean(AgentAccounts.class);
    jobs = core.bean(Jobs.class);
  }

  @AfterAll
  static void stop() {
    core.close();
  }

  /** The accounts whose sign-in ended, in order: each one gets its status asked. */
  private final List<String> ended = new CopyOnWriteArrayList<>();

  private void cli(String name, String body) throws Exception {
    Path p = Files.writeString(dir.resolve(name), "#!/bin/sh\n" + body + "\n");
    p.toFile().setExecutable(true);
  }

  private AccountLogin login(Duration timeout) {
    AgentProcessLauncher launcher = new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/p.json")),
        () -> Map.of("HOME", "/home/u", "GATEWAY_LAUNCH_SECRET", "launch-1", "ANTHROPIC_API_KEY", "sk-ant-1"),
        p -> "/usr/bin:/bin", Duration.ofMillis(200));
    AgentDetector detector = new AgentDetector(name -> Optional.of(dir.resolve(name)).filter(Files::isExecutable),
        launcher, dir, Duration.ofSeconds(5));
    return new AccountLogin(accounts, detector, launcher, jobs, () -> Map.of(), dir, timeout, ended::add);
  }

  private static Jobs.Snapshot finished(String jobId) throws Exception {
    long end = System.nanoTime() + Duration.ofSeconds(20).toNanos();
    while (jobs.running(jobId) && System.nanoTime() < end) {
      Thread.sleep(25);
    }
    return jobs.snapshot(jobId, 0);
  }

  @Test
  void theLoginCommandRunsWithTheAccountsFolderNoStdinAndOnlyMaskedOutputAndWhoIsReportedIsKept() throws Exception {
    cli("codex", "if [ \"$1\" = \"--version\" ]; then echo 'codex-cli 0.162.1'; exit 0; fi\n"
        + "echo \"args: $*\"\necho \"CODEX_HOME=$CODEX_HOME\"\n"
        + "echo \"launch=${GATEWAY_LAUNCH_SECRET-unset} key=${ANTHROPIC_API_KEY-unset}\"\n"
        + "echo 'Open https://example.test/device and enter ABCD-1234'\necho 'token " + TOKEN + "'\n"
        + "cat > " + dir.resolve("stdin") + "\necho 'Logged in as dev@example.test'");
    AgentAccounts.Account work = accounts.add("codex", "Login work");

    String jobId = login(Duration.ofSeconds(30)).start(work.id());

    Jobs.Snapshot s = finished(jobId);
    assertThat(s.state()).isEqualTo(Jobs.State.SUCCEEDED);
    assertThat(s.lines()).extracting(Jobs.Line::text).contains("args: login",
        "CODEX_HOME=" + work.folder(), "launch=unset key=unset", "Open https://example.test/device and enter "
            + "ABCD-1234").noneMatch(t -> t.contains(TOKEN));
    assertThat(dir.resolve("stdin")).hasSize(0);
    AgentAccounts.Account after = accounts.get(work.id());
    assertThat(after.signedInAs()).isEqualTo("dev@example.test");
    assertThat(after.verified()).isTrue();
    assertThat(ended).containsExactly(work.id());
    accounts.remove(work.id(), after.version());
  }

  @Test
  void aFailedLoginEndsFailedAndLeavesNobodySignedIn() throws Exception {
    cli("claude", "if [ \"$1\" = \"--version\" ]; then echo '2.1.332 (Claude Code)'; exit 0; fi\n"
        + "echo 'login refused'\nexit 1");
    AgentAccounts.Account a = accounts.add("claude-code", "Login fails");

    Jobs.Snapshot s = finished(login(Duration.ofSeconds(30)).start(a.id()));

    assertThat(s.state()).isEqualTo(Jobs.State.FAILED);
    assertThat(s.exitCode()).isEqualTo(1);
    assertThat(accounts.get(a.id()).signedInAs()).isNull();
    assertThat(ended).containsExactly(a.id());
    accounts.remove(a.id(), a.version());
  }

  @Test
  void aLoginThatWaitsForeverIsStoppedAtTheTimeoutWithItsChildren() throws Exception {
    cli("copilot", "if [ \"$1\" = \"--version\" ]; then echo 'GitHub Copilot CLI 1.0.88'; exit 0; fi\n"
        + "sleep 300 &\necho $! > " + dir.resolve("child") + "\nwait");
    AgentAccounts.Account a = accounts.add("copilot", "Login hangs");

    Jobs.Snapshot s = finished(login(Duration.ofMillis(800)).start(a.id()));

    assertThat(s.state()).isEqualTo(Jobs.State.TIMED_OUT);
    long child = Long.parseLong(Files.readString(dir.resolve("child")).strip());
    assertThat(ProcessHandle.of(child).filter(ProcessHandle::isAlive)).isEmpty();
    accounts.remove(a.id(), a.version());
  }

  @Test
  void onlyOneSignInOfAnAccountRunsAtATimeAndItCanBeCancelled() throws Exception {
    cli("cursor-agent", "if [ \"$1\" = \"--version\" ]; then echo '2026.05.20'; exit 0; fi\n"
        + "echo waiting\nsleep 300");
    AgentAccounts.Account a = accounts.add("cursor", "Login twice");
    AccountLogin login = login(Duration.ofSeconds(60));

    String first = login.start(a.id());
    assertThatThrownBy(() -> login.start(a.id())).isInstanceOfSatisfying(ProblemException.class,
        e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.CONFLICT));
    jobs.cancel(first);

    assertThat(finished(first).state()).isEqualTo(Jobs.State.CANCELLED);
    // After it ended, a new sign-in may start.
    String second = login.start(a.id());
    jobs.cancel(second);
    assertThat(finished(second).state()).isEqualTo(Jobs.State.CANCELLED);
    accounts.remove(a.id(), a.version());
  }

  @Test
  void aMissingProgramAnInteractiveSignInAndATamperedRowAreRefusedBeforeAnythingRuns() throws Exception {
    AgentAccounts.Account missing = accounts.add("copilot", "No program");
    assertThatThrownBy(() -> login(Duration.ofSeconds(5)).start(missing.id())).isInstanceOfSatisfying(
        ProblemException.class, e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.CONFLICT));

    AgentAccounts.Account agy = accounts.list("antigravity").getFirst();
    assertThatThrownBy(() -> login(Duration.ofSeconds(5)).start(agy.id())).isInstanceOfSatisfying(
        ProblemException.class, e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.UNPROCESSABLE));

    cli("copilot", "echo should-not-run > " + dir.resolve("ran"));
    core.jdbc().update("update agent_account set folder = '/tmp' where id = ?", missing.id());
    assertThatThrownBy(() -> login(Duration.ofSeconds(5)).start(missing.id())).isInstanceOfSatisfying(
        ProblemException.class, e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.CONFLICT));
    assertThat(dir.resolve("ran")).doesNotExist();
    assertThatThrownBy(() -> login(Duration.ofSeconds(5)).start("aa_unknownunkn")).isInstanceOfSatisfying(
        ProblemException.class, e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.NOT_FOUND));
    accounts.remove(missing.id(), missing.version());
  }

  @Test
  void jobEventsCarryNoOutput() throws Exception {
    EventBus bus = core.bean(EventBus.class);
    cli("claude", "if [ \"$1\" = \"--version\" ]; then echo '2.1.332'; exit 0; fi\necho " + TOKEN);
    AgentAccounts.Account a = accounts.add("claude-code", "Events");
    try (EventBus.Subscription sub = bus.subscribe(java.util.OptionalLong.empty())) {
      finished(login(Duration.ofSeconds(30)).start(a.id()));
      StringBuilder seen = new StringBuilder();
      Optional<EventBus.GatewayEvent> e;
      while ((e = sub.next(Duration.ofMillis(200))).isPresent()) {
        seen.append(e.get().type()).append(e.get().data()).append('\n');
      }
      assertThat(seen.toString()).contains("development.job").doesNotContain(TOKEN).doesNotContain("A1b2C3");
    }
    accounts.remove(a.id(), accounts.get(a.id()).version());
  }
}
