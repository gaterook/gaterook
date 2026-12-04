package com.gaterook.core.admin.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.testfixtures.TestCore;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Optional;
import java.util.OptionalLong;
import java.util.Set;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import tools.jackson.databind.JsonNode;

/**
 * {@code /api/development/agents}, {@code …/install} and {@code …/jobs} through MockMvc: the answers' shape, that the
 * renderer can name only ids, and that nothing a request carries becomes a command, a URL or a path.
 */
class DevelopmentApiIT {

  private static final boolean WINDOWS = System.getProperty("os.name").startsWith("Windows");
  private static TestCore core;
  private static AdminMvc api;
  private static Path userHome;

  @BeforeAll
  static void start() throws Exception {
    userHome = Files.createTempDirectory("gw-api-user-");
    // An empty folder of programs: no agent of this computer is run, so none is found and no sign-in is asked.
    Path programs = Files.createDirectories(userHome.resolve(".local/bin"));
    core = TestCore.start("development-api", "--gateway.development.user-home=" + userHome,
        "--gateway.development.test-programs=" + programs);
    api = new AdminMvc(core.context(), core.bean(LocalListener.class).port());
  }

  @AfterAll
  static void stop() {
    core.close();
  }

  private static JsonNode agent(JsonNode all, String id) {
    for (JsonNode a : all) {
      if (a.get("id").asString().equals(id)) {
        return a;
      }
    }
    throw new AssertionError("no agent " + id);
  }

  @Test
  void draftingRequiresAnAccountOfTheSelectedAgentAndRejectsFileReferences() {
    String path = "/api/development/issues/draft";
    JsonNode agents = api.ok("/api/development/agents");
    String other = agent(agents, "claude-code").at("/accounts/0/id").asString();
    String draft = "{\"agent\":\"codex\",\"accountId\":\"" + other + "\",\"prompt\":\"Explain the missing refund\"";
    api.expect(422, HttpMethod.POST, path, draft + "}");
    api.expect(422, HttpMethod.POST, path, draft + ",\"attachments\":[\"ft_test\"]}");
    api.expect(422, HttpMethod.POST, path, draft + ",\"clarifications\":[{\"question\":\"Where?\",\"path\":\"notes.txt\"}]}");
    api.expect(422, HttpMethod.POST, path, draft + ",\"images\":[{\"path\":\"notes.png\"}]}");
    api.expect(422, HttpMethod.POST, path, draft + ",\"images\":[{\"mimeType\":\"image/png\",\"data\":\"bad\"}]}");
  }

  @Test
  void theAgentsComeWithTheirStateTheFixedCatalogAndAUsualAccountWithItsRealFolder() {
    JsonNode all = api.ok("/api/development/agents");

    assertThat(all).hasSize(5);
    assertThat(all.valueStream().map(a -> a.get("id").asString())).containsExactly("claude-code", "codex", "cursor",
        "copilot", "antigravity");
    for (JsonNode a : all) {
      assertThat(a.get("state").asString()).isIn("ready", "tooOld", "missing", "unknown");
      assertThat(a.get("methods").valueStream().map(JsonNode::asString)).isSubsetOf("install", "update");
      assertThat(a.get("accounts")).isNotEmpty();
      assertThat(a.get("accounts").get(0).get("usual").asBoolean()).isTrue();
      assertThat(a.get("accounts").get(0).get("signedInAsVerified").asBoolean()).isFalse();
      // A missing program is never asked: nobody knows whether the account is signed in.
      assertThat(a.get("state").asString()).isEqualTo("missing");
      assertThat(a.get("programDisplay").isNull()).isTrue();
      assertThat(a.get("accounts").get(0).get("signIn").asString()).isEqualTo("unknown");
      assertThat(a.get("accounts").get(0).get("signInCheckedAt").isNull()).isTrue();
    }
    JsonNode claudeUsual = agent(all, "claude-code").get("accounts").get(0);
    assertThat(claudeUsual.get("folder").asString()).isEqualTo(userHome.resolve(".claude").toString());
    assertThat(claudeUsual.get("folderDisplay").asString()).isEqualTo(WINDOWS ? "%USERPROFILE%\\.claude" : "~/.claude");
    assertThat(agent(all, "antigravity").get("accounts").get(0).get("folder").isNull()).isTrue();
    assertThat(agent(all, "antigravity").get("accounts").get(0).get("folderDisplay").isNull()).isTrue();
    assertThat(agent(all, "codex").get("minimum").asString()).isEqualTo("0.136.0");
    assertThat(agent(all, "claude-code").get("loginCommand").asString()).isEqualTo("claude auth login --claudeai");
    assertThat(AdminMvc.secretLookingValues(all)).isEmpty();
  }

  @Test
  void scanLooksAgainAndSaysSoOnTheEventStreamWithoutSayingWhat() throws Exception {
    try (EventBus.Subscription sub = core.bean(EventBus.class).subscribe(OptionalLong.empty())) {
      JsonNode all = api.expect(200, HttpMethod.POST, "/api/development/agents/scan", null);

      assertThat(all).hasSize(5);
      Optional<EventBus.GatewayEvent> e = sub.next(Duration.ofSeconds(5));
      assertThat(e).isPresent();
      assertThat(e.get().type()).isEqualTo("development.agents");
      assertThat(e.get().data().propertyNames()).containsExactly("changed");
    }
  }

  @Test
  void anAccountIsAddedRenamedMadeDefaultAndRemovedByVersionWithTheFolderMadeByTheCore() {
    JsonNode added = api.expect(201, HttpMethod.POST, "/api/development/agents/codex/accounts", "{\"name\":\"API work\"}");

    String id = added.get("id").asString();
    Path folder = Path.of(added.get("folder").asString());
    assertThat(folder).isEqualTo(core.home().resolve("agents").resolve("codex").resolve("api-work")).isDirectory();
    assertThat(added.get("usual").asBoolean()).isFalse();

    long v = added.get("version").asLong();
    api.expect(409, HttpMethod.PATCH, "/api/development/agents/accounts/" + id, "{\"name\":\"X\",\"version\":" + (v + 3)
        + "}");
    JsonNode renamed = api.expect(200, HttpMethod.PATCH, "/api/development/agents/accounts/" + id,
        "{\"name\":\"API play\",\"version\":" + v + "}");
    assertThat(renamed.get("name").asString()).isEqualTo("API play");
    assertThat(renamed.get("folder").asString()).isEqualTo(folder.toString());

    JsonNode made = api.expect(200, HttpMethod.POST, "/api/development/agents/accounts/" + id + "/default", null);
    assertThat(made.get("isDefault").asBoolean()).isTrue();
    JsonNode codex = agent(api.ok("/api/development/agents"), "codex");
    assertThat(codex.get("accounts").valueStream().filter(a -> a.get("isDefault").asBoolean())).hasSize(1);

    long now = made.get("version").asLong();
    api.expect(409, HttpMethod.DELETE, "/api/development/agents/accounts/" + id + "?version=" + (now + 1), null);
    assertThat(folder).exists();
    assertThat(api.send(HttpMethod.DELETE, "/api/development/agents/accounts/" + id + "?version=" + now, null).status())
        .isEqualTo(204);
    assertThat(folder).doesNotExist();
    api.expect(404, HttpMethod.POST, "/api/development/agents/accounts/" + id + "/default", null);
  }

  @Test
  void aRequestCarriesOnlyTheFieldsItNamesNeverAPathACommandOrAUrl() {
    for (String body : List.of("{\"name\":\"x\",\"folder\":\"/etc\"}", "{\"name\":\"x\",\"slug\":\"../../x\"}",
        "{\"name\":\"x\",\"path\":\"/\"}", "{\"name\":\"x\",\"argv\":[\"sh\"]}", "[\"x\"]", "\"x\"", "{}",
        "{\"name\":5}", "{\"name\":\"\"}", "{\"name\":\"a\\nb\"}")) {
      api.expect(422, HttpMethod.POST, "/api/development/agents/cursor/accounts", body);
    }
    api.expect(404, HttpMethod.POST, "/api/development/agents/..%2F..%2Fetc/accounts", "{\"name\":\"x\"}");
    api.expect(404, HttpMethod.POST, "/api/development/agents/rm/accounts", "{\"name\":\"x\"}");
    api.expect(404, HttpMethod.PATCH, "/api/development/agents/accounts/nope", "{\"name\":\"x\",\"version\":0}");
    api.expect(422, HttpMethod.PATCH, "/api/development/agents/accounts/nope", "{\"name\":\"x\",\"version\":0,\"folder\":\"/\"}");
    api.expect(422, HttpMethod.PATCH, "/api/development/agents/accounts/nope", "{\"name\":\"x\"}");
    assertThat(core.home().resolve("agents").resolve("cursor")).satisfies(p -> {
      if (Files.exists(p)) {
        try (var children = Files.list(p)) {
          assertThat(children.toList()).isEmpty();
        } catch (java.io.IOException e) {
          throw new AssertionError(e);
        }
      }
    });
  }

  @Test
  void theUsualAccountCantBeRemovedAndAntigravityCantSignInWithoutATerminalOrHaveASecondAccount() {
    JsonNode all = api.ok("/api/development/agents");
    JsonNode usual = agent(all, "claude-code").get("accounts").get(0);
    api.expect(422, HttpMethod.DELETE, "/api/development/agents/accounts/" + usual.get("id").asString() + "?version="
        + usual.get("version").asLong(), null);

    JsonNode agy = agent(all, "antigravity").get("accounts").get(0);
    api.expect(422, HttpMethod.POST, "/api/development/agents/accounts/" + agy.get("id").asString() + "/sign-in", null);
    api.expect(422, HttpMethod.POST, "/api/development/agents/antigravity/accounts", "{\"name\":\"Second\"}");
    api.expect(404, HttpMethod.POST, "/api/development/agents/accounts/aa_unknownunkn/sign-in", null);
  }

  @Test
  void installAcceptsOnlyAMethodIdAndTheDigestOfAPlanAndAnythingElseIsRefusedBeforeAnythingRuns() {
    String digest = "0".repeat(64);
    // Nothing of the request becomes a URL or an argument.
    for (String body : List.of("{\"methodId\":\"install\",\"confirmDigest\":\"" + digest + "\",\"url\":\"https://evil.example/x.sh\"}",
        "{\"methodId\":\"install\",\"confirmDigest\":\"" + digest + "\",\"argv\":[\"sh\",\"-c\",\"id\"]}",
        "{\"methodId\":\"install\",\"confirmDigest\":\"" + digest + "\",\"command\":\"id\"}",
        "{\"methodId\":\"https://evil.example/x.sh\",\"confirmDigest\":\"" + digest + "\"}",
        "{\"methodId\":\"sh -c id\",\"confirmDigest\":\"" + digest + "\"}", "{\"methodId\":\"install\"}",
        "{\"confirmDigest\":\"" + digest + "\"}", "{\"methodId\":\"install\",\"confirmDigest\":\"nothex\"}",
        "{\"methodId\":7,\"confirmDigest\":\"" + digest + "\"}", "[]", "{}")) {
      api.expect(422, HttpMethod.POST, "/api/development/agents/codex/install", body);
    }
    api.expect(404, HttpMethod.POST, "/api/development/agents/curl/install", "{\"methodId\":\"install\",\"confirmDigest\":\""
        + digest + "\"}");
    // A well-formed request for a plan nobody made.
    JsonNode problem = api.expect(409, HttpMethod.POST, "/api/development/agents/codex/install",
        "{\"methodId\":\"install\",\"confirmDigest\":\"" + digest + "\"}");
    assertThat(problem.get("title").asString()).contains("again");
    api.expect(409, HttpMethod.POST, "/api/development/agents/codex/install",
        "{\"methodId\":\"update\",\"confirmDigest\":\"" + "A".repeat(64) + "\"}");
  }

  @Test
  void aPlanIsAskedForByMethodIdOnly() {
    api.expect(422, HttpMethod.GET, "/api/development/agents/codex/install/plan?method=run", null);
    api.expect(422, HttpMethod.GET, "/api/development/agents/codex/install/plan?method=https://evil.example/x", null);
    api.expect(404, HttpMethod.GET, "/api/development/agents/nope/install/plan?method=install", null);
    assertThat(api.get("/api/development/agents/codex/install/plan").status()).isEqualTo(400);
  }

  @Test
  void jobsAreReadByIdAndSequenceAndAnUnknownOneIsA404() {
    api.expect(404, HttpMethod.GET, "/api/development/jobs/jb_unknownunkno", null);
    api.expect(404, HttpMethod.GET, "/api/development/jobs/jb_unknownunkno?after=3", null);
    api.expect(404, HttpMethod.POST, "/api/development/jobs/jb_unknownunkno/cancel", null);
    assertThat(api.get("/api/development/jobs/x?after=notanumber").status()).isEqualTo(400);
  }

  @Test
  void theEndpointsAreForTheAppOnly() {
    for (String target : Set.of("/api/development/agents", "/api/development/jobs/jb_x")) {
      assertThat(api.sendUnsigned(HttpMethod.GET, target, null).status()).isEqualTo(401);
    }
    assertThat(api.sendUnsigned(HttpMethod.POST, "/api/development/agents/scan", null).status()).isEqualTo(401);
    assertThat(api.sendUnsigned(HttpMethod.POST, "/api/development/agents/codex/install", "{}").status())
        .isEqualTo(401);
  }

  @Test
  void noAnswerCarriesAValueThatLooksLikeASecret() {
    api.ok("/api/development/agents");
    for (AdminMvc.Answer answer : api.answers()) {
      if (answer.body() != null && !answer.body().isBlank() && answer.contentType() != null
          && answer.contentType().contains("json")) {
        assertThat(AdminMvc.secretLookingValues(answer.json())).as(answer.target()).isEmpty();
      }
    }
  }
}
