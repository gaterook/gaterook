package com.gaterook.core.development.internal.agents;

import static org.assertj.core.api.Assertions.assertThat;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.gaterook.core.development.internal.agents.AccountStatus.Result;
import com.gaterook.core.development.internal.agents.AccountStatus.State;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.slf4j.LoggerFactory;

/**
 * The agents' own status commands, played by fake programs: what each answer means, that nothing else counts as signed
 * out, and that the command runs with the account's folder, no stdin and nothing of the core's secrets.
 */
@DisabledOnOs(OS.WINDOWS)
class AccountStatusTest {

  private static final Instant NOW = Instant.parse("2026-12-03T10:00:00Z");
  private static final String FOLDER = "/home/u/.gaterook/agents/claude-code/work";

  @TempDir
  Path dir;

  private AccountStatus status(Duration timeout) {
    AgentProcessLauncher launcher = new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/p.json")),
        () -> Map.of("HOME", "/home/u", "GATEWAY_LAUNCH_SECRET", "launch-1", "ANTHROPIC_API_KEY", "sk-ant-1"),
        p -> "/usr/bin:/bin", Duration.ofMillis(200));
    return new AccountStatus(launcher, dir, timeout, Clock.fixed(NOW, ZoneOffset.UTC));
  }

  private Path cli(String name, String body) throws Exception {
    Path p = Files.writeString(dir.resolve(name), "#!/bin/sh\n" + body + "\n");
    p.toFile().setExecutable(true);
    return p;
  }

  private Result check(String agent, Path program, Map<String, String> env) {
    return status(Duration.ofSeconds(5)).check(AgentCatalog.find(agent).orElseThrow(), program, env);
  }

  @Test
  void claudeCodeAnswersInJsonWhoIsSignedInToTheAccountsFolder() throws Exception {
    Path claude = cli("claude", "echo \"$* $CLAUDE_CONFIG_DIR\" > " + dir.resolve("asked") + "\n"
        + "echo '{\"loggedIn\": true, \"authMethod\": \"claude.ai\", \"email\": \"dev@example.test\", "
        + "\"orgName\": \"Example\", \"subscriptionType\": \"team\"}'");

    Result r = check("claude-code", claude, Map.of("CLAUDE_CONFIG_DIR", FOLDER));

    assertThat(r).isEqualTo(new Result(State.SIGNED_IN, "dev@example.test", NOW));
    assertThat(Files.readString(dir.resolve("asked")).strip()).isEqualTo("auth status " + FOLDER);
    assertThat(r.state().id()).isEqualTo("signedIn");
  }

  @Test
  void claudeCodeSignedOutSaysSoAndNamesNobody() throws Exception {
    Path claude = cli("claude", "echo '{\"loggedIn\": false, \"authMethod\": \"none\"}'\nexit 1");

    Result r = check("claude-code", claude, Map.of("CLAUDE_CONFIG_DIR", FOLDER));

    assertThat(r).isEqualTo(new Result(State.NOT_SIGNED_IN, null, NOW));
    assertThat(r.state().id()).isEqualTo("notSignedIn");
  }

  @Test
  void codexSaysItInALineAndAnApiKeysFragmentIsNotKept() throws Exception {
    Path chatGpt = cli("codex", "echo \"$* $CODEX_HOME\" > " + dir.resolve("asked") + "\n"
        + "echo 'Logged in using ChatGPT' >&2");
    Result signedIn = check("codex", chatGpt, Map.of("CODEX_HOME", "/home/u/.gaterook/agents/codex/work"));
    assertThat(signedIn).isEqualTo(new Result(State.SIGNED_IN, null, NOW));
    assertThat(Files.readString(dir.resolve("asked")).strip())
        .isEqualTo("login status /home/u/.gaterook/agents/codex/work");

    Path apiKey = cli("codex", "echo 'Logged in using an API key - sk-proj-***ABCDE' >&2");
    Result withKey = check("codex", apiKey, Map.of());
    assertThat(withKey.state()).isEqualTo(State.SIGNED_IN);
    assertThat(withKey.who()).isNull();
    assertThat(withKey.toString()).doesNotContain("ABCDE");

    Path signedOut = cli("codex", "echo 'Not logged in' >&2\nexit 1");
    assertThat(check("codex", signedOut, Map.of())).isEqualTo(new Result(State.NOT_SIGNED_IN, null, NOW));
  }

  @Test
  void cursorCountsOnlyAnExplicitLine() throws Exception {
    Path out = cli("cursor-agent", "echo \"$*\" > " + dir.resolve("asked") + "\necho 'Not logged in'");
    assertThat(check("cursor", out, Map.of("CURSOR_CONFIG_DIR", "/x")).state()).isEqualTo(State.NOT_SIGNED_IN);
    assertThat(Files.readString(dir.resolve("asked")).strip()).isEqualTo("status");

    Path in = cli("cursor-agent", "printf '\\033[32m\\342\\234\\223\\033[0m Logged in as dev@example.test\\n'");
    assertThat(check("cursor", in, Map.of())).isEqualTo(new Result(State.SIGNED_IN, "dev@example.test", NOW));

    Path vague = cli("cursor-agent", "echo 'Checking your account'");
    assertThat(check("cursor", vague, Map.of())).isEqualTo(new Result(State.UNKNOWN, null, NOW));
  }

  @Test
  void anyOtherAnswerIsUnknownNeverSignedOut() throws Exception {
    String[] bodies = {
        "echo 'not json at all'",
        "echo '{\"loggedIn\": true, \"email\": \"dev@example.test\"}'\nexit 1",
        "echo '{\"loggedIn\": \"yes\"}'",
        "echo '{\"authMethod\": \"none\"}'\nexit 1",
        "echo 'Error: something went wrong' >&2\nexit 2",
        "exit 0"};
    for (String body : bodies) {
      Path claude = cli("claude", body);
      assertThat(check("claude-code", claude, Map.of()).state()).as(body).isEqualTo(State.UNKNOWN);
    }
    Path codex = cli("codex", "echo 'Error checking login status: permission denied' >&2\nexit 1");
    assertThat(check("codex", codex, Map.of()).state()).isEqualTo(State.UNKNOWN);
    Path both = cli("cursor-agent", "echo 'Not logged in'\necho 'Logged in as dev@example.test'");
    assertThat(check("cursor", both, Map.of()).state()).isEqualTo(State.UNKNOWN);
    Path failing = cli("cursor-agent", "echo 'Logged in as dev@example.test'\nexit 3");
    assertThat(check("cursor", failing, Map.of()).state()).isEqualTo(State.UNKNOWN);
    assertThat(check("cursor", dir.resolve("not-there"), Map.of())).isEqualTo(new Result(State.UNKNOWN, null, NOW));
  }

  @Test
  void aStatusCommandThatHangsIsStoppedAndUnknown() throws Exception {
    Path claude = cli("claude", "sleep 300 &\necho $! > " + dir.resolve("child") + "\nwait");

    long start = System.nanoTime();
    Result r = status(Duration.ofMillis(800)).check(AgentCatalog.find("claude-code").orElseThrow(), claude, Map.of());

    assertThat(r.state()).isEqualTo(State.UNKNOWN);
    assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofSeconds(10));
    long child = Long.parseLong(Files.readString(dir.resolve("child")).strip());
    assertThat(ProcessHandle.of(child).filter(ProcessHandle::isAlive)).isEmpty();
  }

  @Test
  void copilotAndAntigravityHaveNoCommandThatOnlyReadsSoNothingRuns() throws Exception {
    Path copilot = cli("copilot", "touch " + dir.resolve("copilot-ran") + "\necho 'Logged in as dev'");
    Path agy = cli("agy", "touch " + dir.resolve("agy-ran") + "\necho 'Logged in as dev'");

    assertThat(check("copilot", copilot, Map.of())).isEqualTo(Result.NOT_CHECKED);
    assertThat(check("antigravity", agy, Map.of())).isEqualTo(Result.NOT_CHECKED);
    assertThat(Result.NOT_CHECKED.checkedAt()).isNull();
    assertThat(dir.resolve("copilot-ran")).doesNotExist();
    assertThat(dir.resolve("agy-ran")).doesNotExist();
    assertThat(AccountStatus.checks(AgentCatalog.find("copilot").orElseThrow())).isFalse();
    assertThat(AccountStatus.checks(AgentCatalog.find("cursor").orElseThrow())).isTrue();
  }

  @Test
  void theCommandGetsNoStdinAndNoneOfTheCoresSecretsAndItsOutputIsNeverLogged() throws Exception {
    Path claude = cli("claude", "cat > " + dir.resolve("stdin") + "\n"
        + "echo \"launch=${GATEWAY_LAUNCH_SECRET-unset} key=${ANTHROPIC_API_KEY-unset}\" > " + dir.resolve("env") + "\n"
        + "echo '{\"loggedIn\": true, \"email\": \"dev@example.test\", \"orgId\": \"org-7f3a\"}'");
    Logger root = (Logger) LoggerFactory.getLogger(Logger.ROOT_LOGGER_NAME);
    Level previous = root.getLevel();
    ListAppender<ILoggingEvent> logs = new ListAppender<>();
    logs.start();
    root.addAppender(logs);
    root.setLevel(Level.DEBUG);
    try {
      assertThat(check("claude-code", claude, Map.of()).state()).isEqualTo(State.SIGNED_IN);
    } finally {
      root.detachAppender(logs);
      root.setLevel(previous);
    }

    assertThat(dir.resolve("stdin")).hasSize(0);
    assertThat(Files.readString(dir.resolve("env")).strip()).isEqualTo("launch=unset key=unset");
    assertThat(logs.list).extracting(ILoggingEvent::getFormattedMessage)
        .noneMatch(m -> m.contains("dev@example.test") || m.contains("org-7f3a"));
  }

  @Test
  void whoMustBeAShortPrintableName() throws Exception {
    Path claude = cli("claude", "echo '{\"loggedIn\": true, \"email\": \"" + "x".repeat(200) + "\"}'");
    assertThat(check("claude-code", claude, Map.of())).isEqualTo(new Result(State.SIGNED_IN, null, NOW));

    Path dotted = cli("cursor-agent", "echo 'Logged in as dev@example.test.'");
    assertThat(check("cursor", dotted, Map.of()).who()).isEqualTo("dev@example.test");
  }
}
