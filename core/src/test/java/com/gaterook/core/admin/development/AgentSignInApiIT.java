package com.gaterook.core.admin.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.development.internal.agents.AgentAccounts;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.testfixtures.TestCore;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.springframework.http.HttpMethod;
import tools.jackson.databind.JsonNode;

/**
 * Whether an account is signed in, through {@code /api/development/agents}, as fake agents' status commands say it:
 * signed in (and who), signed out, or not known, the last never shown as signed out.
 */
@DisabledOnOs(OS.WINDOWS)
class AgentSignInApiIT {

  private static TestCore core;
  private static AdminMvc api;
  private static Path programs;

  @BeforeAll
  static void start() throws Exception {
    Path userHome = Files.createTempDirectory("gw-signin-user-");
    programs = Files.createDirectories(userHome.resolve(".local/bin"));
    // Claude Code: the usual account is signed in; an added one once its sign-in ran, as someone else than it printed,
    // except the account "Printed only", whose sign-in prints a name and signs nobody in.
    cli("claude", "2.1.332 (Claude Code)", """
        case "$1 $2" in
          'auth login')
            case "$CLAUDE_CONFIG_DIR" in */printed-only) ;; *) touch "$CLAUDE_CONFIG_DIR/signed-in" ;; esac
            echo 'Logged in as printed@example.test' ;;
          'auth status')
            case "$CLAUDE_CONFIG_DIR" in
              */agents/claude-code/*)
                [ -f "$CLAUDE_CONFIG_DIR/signed-in" ] || { echo '{"loggedIn": false, "authMethod": "none"}'; exit 1; }
                echo '{"loggedIn": true, "authMethod": "claude.ai", "email": "work@example.test"}' ;;
              *) echo '{"loggedIn": true, "authMethod": "claude.ai", "email": "dev@example.test"}' ;;
            esac ;;
          *) exit 2 ;;
        esac""");
    cli("codex", "codex-cli 0.162.1", "[ \"$1 $2\" = 'login status' ] && echo 'Not logged in' >&2\nexit 1");
    cli("cursor-agent", "2026.05.20", "echo 'Error: the service did not answer' >&2\nexit 3");
    cli("copilot", "GitHub Copilot CLI 1.0.88", "touch " + programs.resolve("copilot-asked"));
    core = TestCore.start("agent-sign-in", "--gateway.development.user-home=" + userHome,
        "--gateway.development.test-programs=" + programs);
    api = new AdminMvc(core.context(), core.bean(LocalListener.class).port());
  }

  @AfterAll
  static void stop() {
    core.close();
  }

  /** A fake agent: {@code --version} answers {@code version}, anything else runs {@code body}. */
  private static void cli(String name, String version, String body) throws IOException {
    Path p = Files.writeString(programs.resolve(name), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '"
        + version + "'; exit 0; fi\n" + body + "\n");
    p.toFile().setExecutable(true);
  }

  private static JsonNode agent(JsonNode all, String id) {
    return all.valueStream().filter(a -> a.get("id").asString().equals(id)).findFirst().orElseThrow();
  }

  private static JsonNode account(JsonNode all, String agent, String id) {
    return agent(all, agent).get("accounts").valueStream().filter(a -> a.get("id").asString().equals(id))
        .findFirst().orElseThrow();
  }

  private static JsonNode usual(JsonNode all, String agent) {
    return agent(all, agent).get("accounts").get(0);
  }

  @Test
  void eachAccountIsWhatItsAgentsStatusCommandSaidAndOnlyACommandThatSaidSoMakesItSignedOut() {
    JsonNode all = api.ok("/api/development/agents");

    JsonNode claude = usual(all, "claude-code");
    assertThat(claude.get("signIn").asString()).isEqualTo("signedIn");
    assertThat(claude.get("signedInAs").asString()).isEqualTo("dev@example.test");
    assertThat(claude.get("signedInAsVerified").asBoolean()).isTrue();
    assertThat(claude.get("signInCheckedAt").isNull()).isFalse();
    assertThat(claude.get("folderDisplay").asString()).isEqualTo("~/.claude");
    assertThat(agent(all, "claude-code").get("programDisplay").asString()).isEqualTo("~/.local/bin/claude");

    JsonNode codex = usual(all, "codex");
    assertThat(codex.get("signIn").asString()).isEqualTo("notSignedIn");
    assertThat(codex.get("signedInAs").isNull()).isTrue();

    // A status command that failed says nothing: not known, and when it was asked.
    JsonNode cursor = usual(all, "cursor");
    assertThat(cursor.get("signIn").asString()).isEqualTo("unknown");
    assertThat(cursor.get("signInCheckedAt").isNull()).isFalse();

    // Copilot has no command that only reads it, so nothing was asked; Antigravity isn't installed.
    for (String agent : new String[] {"copilot", "antigravity"}) {
      assertThat(usual(all, agent).get("signIn").asString()).as(agent).isEqualTo("unknown");
      assertThat(usual(all, agent).get("signInCheckedAt").isNull()).as(agent).isTrue();
    }
    assertThat(programs.resolve("copilot-asked")).doesNotExist();
    assertThat(AdminMvc.secretLookingValues(all)).isEmpty();
  }

  @Test
  void anAddedAccountIsAskedOnAScanAndWhenItsSignInEndsAndTheStatusCommandNamesWhoIsSignedIn() throws Exception {
    JsonNode added = api.expect(201, HttpMethod.POST, "/api/development/agents/claude-code/accounts",
        "{\"name\":\"Status work\"}");
    String id = added.get("id").asString();
    // Not asked yet: not known, not signed out.
    assertThat(added.get("signIn").asString()).isEqualTo("unknown");
    core.bean(AgentAccounts.class).rememberSelection(id, "sonnet", "high");

    JsonNode all = api.expect(200, HttpMethod.POST, "/api/development/agents/scan", null);
    JsonNode scanned = account(all, "claude-code", id);
    assertThat(scanned.get("signIn").asString()).isEqualTo("notSignedIn");
    assertThat(scanned.get("signedInAs").isNull()).isTrue();
    assertThat(scanned.required("lastUsed").asBoolean()).isFalse();

    signIn(id);

    JsonNode refreshed = api.ok("/api/development/agents");
    assertThat(refreshed.valueStream().flatMap(a -> a.get("accounts").valueStream())
        .filter(a -> a.required("lastUsed").asBoolean()).map(a -> a.get("id").asString()))
        .containsExactly(id);
    JsonNode after = account(refreshed, "claude-code", id);
    assertThat(after.get("signIn").asString()).isEqualTo("signedIn");
    // Who the status command named, not what the sign-in printed.
    assertThat(after.get("signedInAs").asString()).isEqualTo("work@example.test");
    assertThat(after.get("signedInAsVerified").asBoolean()).isTrue();
    assertThat(checkedAt(after)).isAfterOrEqualTo(checkedAt(scanned));

    assertThat(api.send(HttpMethod.DELETE, "/api/development/agents/accounts/" + id + "?version="
        + after.get("version").asLong(), null).status()).isEqualTo(204);
  }

  @Test
  void aNameTheSignInPrintedIsNotShownOnceTheStatusCommandSaysTheAccountIsSignedOut() throws Exception {
    String id = api.expect(201, HttpMethod.POST, "/api/development/agents/claude-code/accounts",
        "{\"name\":\"Printed only\"}").get("id").asString();

    signIn(id);

    JsonNode after = account(api.ok("/api/development/agents"), "claude-code", id);
    assertThat(after.get("signIn").asString()).isEqualTo("notSignedIn");
    assertThat(after.get("signedInAs").isNull()).isTrue();
    assertThat(after.get("signedInAsVerified").asBoolean()).isFalse();
    assertThat(api.send(HttpMethod.DELETE, "/api/development/agents/accounts/" + id + "?version="
        + after.get("version").asLong(), null).status()).isEqualTo(204);
  }

  /** Signs the account in with the fake program and waits for the job to succeed. */
  private static void signIn(String accountId) throws InterruptedException {
    String job = api.expect(202, HttpMethod.POST, "/api/development/agents/accounts/" + accountId + "/sign-in", null)
        .get("jobId").asString();
    long end = System.nanoTime() + Duration.ofSeconds(20).toNanos();
    while (api.ok("/api/development/jobs/" + job).get("state").asString().equals("running")
        && System.nanoTime() < end) {
      Thread.sleep(25);
    }
    assertThat(api.ok("/api/development/jobs/" + job).get("state").asString()).isEqualTo("succeeded");
  }

  private static Instant checkedAt(JsonNode account) {
    return Instant.parse(account.get("signInCheckedAt").asString());
  }
}
