package com.gaterook.core.admin.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.development.Issue;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.development.Trackers;
import com.gaterook.core.development.internal.persistence.DevelopmentScopeEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentScopeRepository;
import com.gaterook.core.development.internal.persistence.TrackerConnectionEntity;
import com.gaterook.core.development.internal.tracker.TrackerRows;
import com.gaterook.core.development.internal.tracker.TrackerScopes;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.FileGrants;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
import com.gaterook.testfixtures.TestCore;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.OptionalLong;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import mockwebserver3.MockResponse;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpMethod;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * Trackers through the admin API against two mock trackers: connecting, the token that is never read back, versions,
 * tampering, merged lists, pictures and masking.
 */
class TrackersApiIT {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final String JIRA_TOKEN = "jira-pat-6f2b8c1d9e4a7305";
  private static final String GITHUB_TOKEN = "github_pat_11QWERTY0abcdefghij1234567890zz";
  private static final byte[] PNG = {(byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10, 0, 0};

  /** Token to the Jira account key it belongs to; the mock Jira answers /myself from it. */
  private static final java.util.Map<String, String> JIRA_ACCOUNTS = new java.util.concurrent.ConcurrentHashMap<>();

  private static TestCore core;
  private static AdminMvc api;
  private static TrackerServer jira;
  private static TrackerServer github;
  private static ListAppender<ILoggingEvent> logs;
  private static Level previous;

  /** The home folder paths are shown from: its real path, as a picked folder's is. */
  private static Path userHome;

  @BeforeAll
  static void start() throws Exception {
    userHome = Files.createTempDirectory("gw-trackers-user-").toRealPath();
    core = TestCore.start("trackers-api", "--gateway.development.user-home=" + userHome);
    api = new AdminMvc(core.context(), core.bean(LocalListener.class).port());
    Logger root = (Logger) LoggerFactory.getLogger(Logger.ROOT_LOGGER_NAME);
    previous = root.getLevel();
    root.setLevel(Level.DEBUG);
    logs = new ListAppender<>();
    logs.start();
    root.addAppender(logs);
  }

  @AfterAll
  static void stop() {
    Logger root = (Logger) LoggerFactory.getLogger(Logger.ROOT_LOGGER_NAME);
    root.detachAppender(logs);
    root.setLevel(previous);
    core.close();
  }

  @BeforeEach
  void servers() {
    for (String id : core.jdbc().queryForList("select id from tracker_connection", String.class)) {
      api.send(HttpMethod.DELETE, "/api/development/connections/" + id, "{\"reason\":\"reset between tests\"}");
    }
    if (jira != null) {
      jira.close();
      github.close();
    }
    jira = new TrackerServer();
    github = new TrackerServer();
    jira.json("GET", "/rest/api/2/serverInfo", 200, "{\"deploymentType\":\"Server\"}");
    JIRA_ACCOUNTS.clear();
    JIRA_ACCOUNTS.put(JIRA_TOKEN, "JIRAUSER1");
    jira.on("GET", "/rest/api/2/myself", r -> {
      String key = JIRA_ACCOUNTS.get(r.getHeaders().get("Authorization").replace("Bearer ", ""));
      return key == null ? TrackerServer.json(401, "{}")
          : TrackerServer.json(200, "{\"key\":\"" + key + "\",\"displayName\":\"Ada\"}");
    });
    github.on("GET", "/api/v3/user", r -> r.getHeaders().get("Authorization").equals("Bearer " + GITHUB_TOKEN)
        ? TrackerServer.json(200, "{\"login\":\"ada\",\"name\":\"Ada\"}") : TrackerServer.json(401, "{}"));
  }

  private static String connectBody(String kind, String name, String address, String token) {
    return "{\"kind\":\"" + kind + "\",\"name\":\"" + name + "\",\"baseUrl\":\"" + address + "\",\"fields\":{\"token\":\""
        + token + "\"}}";
  }

  private static JsonNode connectJira(String name) {
    return api.expect(201, HttpMethod.POST, "/api/development/connections",
        connectBody("jira", name, jira.address(), JIRA_TOKEN));
  }

  private static JsonNode connectGitHub(String name) {
    return api.expect(201, HttpMethod.POST, "/api/development/connections",
        connectBody("github", name, github.address(), GITHUB_TOKEN));
  }

  private static String issueJson(String key, String updated) {
    return "{\"key\":\"" + key + "\",\"fields\":{\"summary\":\"s " + key + "\",\"status\":{\"name\":\"Open\"},"
        + "\"updated\":\"" + updated + "\"}}";
  }

  private static String sql(String q, Object... args) {
    return String.join("|", core.jdbc().queryForList(q, String.class, args));
  }

  // ── Connect ─────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void kindsAreListedWithTheirFormsAndCapabilities() {
    JsonNode kinds = api.ok("/api/development/trackers");

    assertThat(kinds).extracting(k -> k.path("kind").asString()).contains("jira", "github");
    for (JsonNode k : kinds) {
      assertThat(k.path("connectForm").path("fields")).anySatisfy(f -> assertThat(f.path("kind").asString())
          .isEqualTo("secret"));
    }
  }

  @Test
  void aConnectionIsStoredWithItsTokenAndASetupChangeAndNothingReadsTheTokenBack() throws Exception {
    try (EventBus.Subscription events = core.bean(EventBus.class).subscribe(OptionalLong.empty())) {
      JsonNode made = connectJira("work-jira");

      assertThat(made.path("id").asString()).startsWith("tk_");
      assertThat(made.path("accountName").asString()).isEqualTo("Ada");
      assertThat(made.path("state").asString()).isEqualTo("connected");
      assertThat(made.toString()).doesNotContain(JIRA_TOKEN);
      assertThat(sql("select owner_kind from secret where owner_id = ?", made.path("id").asString())).isEqualTo("tracker");
      assertThat(sql("select subject from setup_change where what = 'settings' and subject like 'Ticket system work-jira%'"))
          .contains("connected");
      assertThat(sql("select coalesce(change_to,'') || coalesce(change_from,'') || coalesce(reason,'') from setup_change"))
          .doesNotContain(JIRA_TOKEN);
      EventBus.GatewayEvent seen = null;
      for (int i = 0; i < 40 && seen == null; i++) {
        var next = events.next(Duration.ofMillis(250));
        if (next.isPresent() && next.get().type().equals("development.trackers")) {
          seen = next.get();
        }
      }
      assertThat(seen).isNotNull();
      assertThat(seen.data().path("changed").asBoolean()).isTrue();
      assertThat(seen.data().toString()).doesNotContain(JIRA_TOKEN);
      assertThat(api.get("/api/development/connections").body()).doesNotContain(JIRA_TOKEN);
      JsonNode secrets = api.ok("/api/secrets");
      assertThat(secrets.toString()).contains("Development › Tasks").doesNotContain(JIRA_TOKEN);
    }
  }

  @Test
  void aRefusedTokenStoresNothing() {
    JsonNode refused = api.expect(422, HttpMethod.POST, "/api/development/connections",
        connectBody("jira", "bad", jira.address(), "not-the-token-0000"));

    assertThat(refused.toString()).doesNotContain("not-the-token-0000");
    assertThat(sql("select id from tracker_connection")).isEmpty();
    assertThat(sql("select id from secret where owner_kind = 'tracker'")).isEmpty();
  }

  @Test
  void connectInputIsValidated() {
    for (String body : new String[] {connectBody("nope", "x", jira.address(), JIRA_TOKEN),
        connectBody("jira", "", jira.address(), JIRA_TOKEN), connectBody("jira", "x", "http://example.test", JIRA_TOKEN),
        connectBody("jira", "x", jira.address(), ""), "{\"kind\":\"jira\"}"}) {
      assertThat(api.send(HttpMethod.POST, "/api/development/connections", body).status()).as(body).isEqualTo(422);
    }
    assertThat(api.sendUnsigned(HttpMethod.GET, "/api/development/connections", null).status()).isEqualTo(401);
    assertThat(sql("select id from tracker_connection")).isEmpty();
  }

  // ── Change, replace the token, disconnect ───────────────────────────────────────────────────────────────────

  @Test
  void aJiraListFilterIsValidatedByItsSiteVersionedAndCanBeReset() {
    JsonNode connection = connectJira("filter-jira");
    String id = connection.get("id").asString();
    String path = "/api/development/connections/" + id + "/issue-filter";
    long version = connection.get("version").asLong();
    String jql = "project = PAY OR reporter = currentUser() ORDER BY priority DESC";
    jira.on("GET", "/rest/api/2/search", r -> "invalid query".equals(r.getUrl().queryParameter("jql"))
        ? TrackerServer.json(400, "{\"errorMessages\":[\"Invalid JQL\"]}")
        : TrackerServer.json(200, "{\"startAt\":0,\"total\":0,\"issues\":[]}"));
    String body = "{\"version\":" + version + ",\"jql\":" + JSON.writeValueAsString(jql) + "}";
    assertThat(api.sendUnsigned(HttpMethod.PUT, path, body).status()).isEqualTo(401);
    api.expect(422, HttpMethod.PUT, path, "{\"version\":" + version + ",\"jql\":\"invalid query\"}");
    api.expect(422, HttpMethod.PUT, path, "{\"version\":" + version + ",\"jql\":\"x\\u0001y\"}");
    JsonNode saved = api.expect(200, HttpMethod.PUT, path, body);
    assertThat(saved.at("/settings/issueJql").asString()).isEqualTo(jql);
    assertThat(jira.to("GET", "/rest/api/2/search").getLast().getUrl().queryParameter("maxResults")).isEqualTo("1");
    api.expect(409, HttpMethod.PUT, path, "{\"version\":" + version + ",\"jql\":null}");

    api.ok("/api/development/issues?connection=" + id + "&scope=mine&sort=filter");
    assertThat(jira.to("GET", "/rest/api/2/search").getLast().getUrl().queryParameter("jql"))
        .isEqualTo("(project = PAY OR reporter = currentUser()) ORDER BY priority DESC");
    JsonNode reset = api.expect(200, HttpMethod.PUT, path, "{\"version\":" + saved.get("version") + ",\"jql\":null}");
    assertThat(reset.get("settings").has("issueJql")).isFalse();
    api.ok("/api/development/issues?connection=" + id);
    assertThat(jira.to("GET", "/rest/api/2/search").getLast().getUrl().queryParameter("jql"))
        .isEqualTo("assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC");
    // Tasks lists its issues in Jira's order of work.
    api.ok("/api/development/issues?connection=" + id + "&sort=rank");
    assertThat(jira.to("GET", "/rest/api/2/search").getLast().getUrl().queryParameter("jql"))
        .isEqualTo("assignee = currentUser() AND resolution = Unresolved ORDER BY Rank ASC");
    api.expect(422, HttpMethod.GET, "/api/development/issues?connection=" + id + "&sort=priority", null);
    JsonNode githubConnection = connectGitHub("filter-github");
    api.expect(422, HttpMethod.PUT, "/api/development/connections/" + githubConnection.get("id").asString()
        + "/issue-filter", "{\"version\":" + githubConnection.get("version") + ",\"jql\":\"project = PAY\"}");
  }

  @Test
  void aStaleVersionConflictsAndTheAddressCanNotChange() {
    JsonNode made = connectJira("work-jira");
    String id = made.path("id").asString();
    long version = made.path("version").asLong();

    JsonNode renamed = api.expect(200, HttpMethod.PATCH, "/api/development/connections/" + id,
        "{\"version\":" + version + ",\"name\":\"renamed\"}");
    api.expect(409, HttpMethod.PATCH, "/api/development/connections/" + id,
        "{\"version\":" + version + ",\"name\":\"again\"}");
    api.expect(422, HttpMethod.PATCH, "/api/development/connections/" + id,
        "{\"version\":" + renamed.path("version").asLong() + ",\"baseUrl\":\"https://evil.example\"}");

    assertThat(renamed.path("name").asString()).isEqualTo("renamed");
    assertThat(sql("select base_url from tracker_connection where id = ?", id)).isEqualTo(jira.address());
  }

  @Test
  void aNewTokenMustBelongToTheSameAccountAndARefusedOneLeavesTheOldInPlace() {
    String id = connectJira("work-jira").path("id").asString();
    String other = "other-pat-00000000000000";
    JIRA_ACCOUNTS.put(other, "JIRAUSER2");
    JIRA_ACCOUNTS.put("same-account-token-1", "JIRAUSER1");
    String path = "/api/development/connections/" + id + "/credential";

    api.expect(409, HttpMethod.PUT, path, "{\"token\":\"" + other + "\",\"reason\":\"rotate\"}");
    api.expect(422, HttpMethod.PUT, path, "{\"token\":\"garbage-token-000000\",\"reason\":\"rotate\"}");
    assertThat(api.get("/api/development/issues?connection=" + id).status()).as("the old token still works").isNotEqualTo(401);
    assertThat(jira.to("GET", "/rest/api/2/myself").getLast().getHeaders().get("Authorization")).startsWith("Bearer ");
    api.expect(200, HttpMethod.PUT, path, "{\"token\":\"same-account-token-1\",\"reason\":\"rotate\"}");

    assertThat(sql("select subject from setup_change where what = 'secret'")).contains("tracker/work-jira/token");
    assertThat(sql("select coalesce(change_to,'') || coalesce(change_from,'') || coalesce(reason,'') from setup_change"))
        .doesNotContain("same-account-token-1").doesNotContain(other);
  }

  @Test
  void disconnectingDeletesTheTokenTheScopesAndTellsThePages() throws Exception {
    String id = connectGitHub("gh").path("id").asString();
    github.json("GET", "/api/v3/user/repos", 200, "[{\"full_name\":\"acme/api\"}]");
    api.expect(200, HttpMethod.PUT, "/api/development/connections/" + id + "/scopes",
        "{\"scope\":\"acme/api\",\"baseBranch\":\"main\"}");
    assertThat(sql("select scope_key from development_scope")).isEqualTo("acme/api");
    Trackers trackers = core.bean(Trackers.class);
    assertThat(trackers.usable(id)).isTrue();

    try (EventBus.Subscription events = core.bean(EventBus.class).subscribe(OptionalLong.empty())) {
      api.expect(204, HttpMethod.DELETE, "/api/development/connections/" + id, "{\"reason\":\"done with it\"}");
      boolean told = false;
      for (int i = 0; i < 40 && !told; i++) {
        var next = events.next(Duration.ofMillis(250));
        told = next.isPresent() && next.get().type().equals("development.trackers");
      }
      assertThat(told).isTrue();
    }

    assertThat(sql("select id from tracker_connection")).isEmpty();
    assertThat(sql("select id from secret where owner_kind = 'tracker'")).isEmpty();
    assertThat(sql("select scope_key from development_scope")).isEmpty();
    assertThat(sql("select subject from setup_change where subject like 'Ticket system gh disconnected'")).isNotEmpty();
    // A run outlives its connection: the connection's projects, their workflows among them, can't be used any more.
    assertThat(trackers.usable(id)).isFalse();
    assertThat(trackers.usable(null)).isFalse();
  }

  // ── Web origin, for Electron main ───────────────────────────────────────────────────────────────────────────

  /** A connection row as the core writes it, without asking a tracker: the addresses the API's mocks can't have. */
  private static String storedConnection(String kind, String name, String baseUrl, String deployment) {
    String id = Ids.next(TrackerConnectionEntity.ID_PREFIX);
    core.bean(TrackerRows.class).saveSigned(new TrackerConnectionEntity(id, kind, name, baseUrl, deployment, null,
        "account-1", "Ada", new LinkedHashMap<>(Map.of("allowPrivate", false)), Instant.now()));
    return id;
  }

  private static String webOrigin(String id) {
    return "/internal/development-connections/" + id + "/web-origin";
  }

  @Test
  void electronMainReadsTheWebOriginOfEachKindOfConnectionAndNothingElse() {
    String cloud = storedConnection("jira", "acme-cloud", "https://acme.atlassian.net", "cloud");
    String dataCenter = storedConnection("jira", "acme-dc", "https://jira.acme.internal:8443/jira", "server");
    String dotCom = storedConnection("github", "acme-github", "https://api.github.com", "cloud");
    String enterprise = storedConnection("github", "acme-ghes", "https://ghe.acme.internal/api/v3", "server");
    String typedLoud = storedConnection("jira", "acme-loud", "https://Acme.Atlassian.NET:443", "cloud");

    assertThat(api.ok(webOrigin(cloud)).toString()).isEqualTo("{\"origin\":\"https://acme.atlassian.net\"}");
    assertThat(api.ok(webOrigin(dataCenter)).toString())
        .isEqualTo("{\"origin\":\"https://jira.acme.internal:8443\"}");
    assertThat(api.ok(webOrigin(dotCom)).toString()).isEqualTo("{\"origin\":\"https://github.com\"}");
    assertThat(api.ok(webOrigin(enterprise)).toString()).isEqualTo("{\"origin\":\"https://ghe.acme.internal\"}");
    assertThat(api.ok(webOrigin(typedLoud)).toString()).isEqualTo("{\"origin\":\"https://acme.atlassian.net\"}");
    assertThat(api.sendUnsigned(HttpMethod.GET, webOrigin(cloud), null).status()).isEqualTo(401);
  }

  @Test
  void anUnknownMalformedOrChangedConnectionHasNoWebOrigin() {
    String changed = storedConnection("jira", "acme-changed", "https://acme.atlassian.net", "cloud");
    core.jdbc().update("update tracker_connection set base_url = 'https://evil.example' where id = ?", changed);

    api.expect(404, HttpMethod.GET, webOrigin("tk_000000000000"), null);
    api.expect(404, HttpMethod.GET, webOrigin("tk_NOT-AN-ID"), null);
    api.expect(404, HttpMethod.GET, webOrigin("not-a-connection"), null);
    JsonNode refused = api.expect(404, HttpMethod.GET, webOrigin(changed), null);

    assertThat(refused.toString()).doesNotContain("evil.example");
  }

  @Test
  void aConnectionWithoutAnHttpsAddressGetsWhatToDoInsteadOfAnOrigin() {
    String id = connectJira("plain-jira").path("id").asString();

    JsonNode problem = api.expect(409, HttpMethod.GET, webOrigin(id), null);

    assertThat(problem.path("detail").asString()).contains("https");
    assertThat(problem.has("origin")).isFalse();
    assertThat(problem.toString()).doesNotContain(JIRA_TOKEN);
  }

  // ── Integrity ───────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void aConnectionChangedOutsideGateRookIsRefusedYetCanStillBeDisconnected() {
    String id = connectJira("work-jira").path("id").asString();
    jira.json("GET", "/rest/api/2/search", 200, """
        {"issues":[{"key":"PAY-1","fields":{"summary":"A saved ticket"}}],"total":1}
        """);
    api.ok("/api/development/issues?connection=" + id);
    int searches = jira.to("GET", "/rest/api/2/search").size();
    core.jdbc().update("update tracker_connection set base_url = 'https://evil.example' where id = ?", id);

    JsonNode listed = api.ok("/api/development/connections");

    assertThat(listed.get(0).path("state").asString()).isEqualTo("changed");
    assertThat(api.get("/api/development/issues?connection=" + id).status()).isEqualTo(409);
    assertThat(api.get("/api/development/issues/cached?connection=" + id).status()).isEqualTo(409);
    assertThat(api.ok("/api/development/issues/cached").toString()).doesNotContain("PAY-1", "A saved ticket");
    assertThat(api.get("/api/development/issue?connection=" + id + "&key=PAY-1").status()).isEqualTo(409);
    assertThat(api.send(HttpMethod.PATCH, "/api/development/connections/" + id,
        "{\"version\":" + listed.get(0).path("version").asLong() + ",\"name\":\"x\"}").status()).isEqualTo(409);
    assertThat(jira.to("GET", "/rest/api/2/search")).hasSize(searches);
    api.expect(204, HttpMethod.DELETE, "/api/development/connections/" + id, "{\"reason\":\"tampered\"}");
    assertThat(sql("select id from secret where owner_kind = 'tracker'")).isEmpty();
  }

  @Test
  void aTamperedScopeRowIsIgnoredNotUsed() {
    String id = connectGitHub("gh").path("id").asString();
    github.json("GET", "/api/v3/user/repos", 200, "[{\"full_name\":\"acme/api\"}]");
    api.expect(200, HttpMethod.PUT, "/api/development/connections/" + id + "/scopes",
        "{\"scope\":\"acme/api\",\"baseBranch\":\"main\",\"defaultAgent\":\"claude\"}");
    core.jdbc().update("update development_scope set base_branch = 'evil' where connection_id = ?", id);

    JsonNode scopes = api.ok("/api/development/connections/" + id + "/scopes");

    assertThat(scopes.get(0).path("baseBranch").isNull()).isTrue();
    assertThat(scopes.get(0).path("defaultAgent").isNull()).isTrue();
  }

  // ── Scopes ──────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void aScopesFolderIsShownFromTheHomeFolderNextToItsRealPath() throws Exception {
    String id = connectGitHub("gh").path("id").asString();
    github.json("GET", "/api/v3/user/repos", 200, "[{\"full_name\":\"acme/api\"},{\"full_name\":\"acme/web\"}]");
    Path code = Files.createDirectories(userHome.resolve("code/api"));
    String token = core.bean(FileGrants.class).grant(code, FileGrants.Purpose.PROJECT_FOLDER);

    JsonNode saved = api.expect(200, HttpMethod.PUT, "/api/development/connections/" + id + "/scopes",
        "{\"scope\":\"acme/api\",\"folderToken\":\"" + token + "\"}");
    JsonNode scopes = api.ok("/api/development/connections/" + id + "/scopes");

    assertThat(saved.path("folder").asString()).isEqualTo(code.toString());
    assertThat(saved.path("folderDisplay").asString()).isEqualTo("~/code/api");
    assertThat(scopes.get(0).path("folderDisplay").asString()).isEqualTo("~/code/api");
    assertThat(scopes.get(1).path("key").asString()).isEqualTo("acme/web");
    assertThat(scopes.get(1).path("folderDisplay").isNull()).isTrue();
  }

  @Test
  void changingOrRemovingAdditionalFoldersOutsideGateRookInvalidatesTheWholeScope() throws Exception {
    String id = connectGitHub("gh").get("id").asString();
    String path = "/api/development/connections/" + id + "/scopes";
    github.json("GET", "/api/v3/user/repos", 200, "[{\"full_name\":\"acme/api\"}]");
    FileGrants grants = core.bean(FileGrants.class);
    String first = grants.grant(Files.createDirectory(userHome.resolve("first")), FileGrants.Purpose.PROJECT_FOLDER);
    String second = grants.grant(Files.createDirectory(userHome.resolve("second")), FileGrants.Purpose.PROJECT_FOLDER);
    JsonNode saved = api.expect(200, HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"folders\":[{\"folderToken\":\""
        + first + "\",\"baseBranch\":\"main\"},{\"folderToken\":\"" + second + "\",\"baseBranch\":\"master\"}]}");
    assertThat(api.ok(path).get(0).get("folders")).isEqualTo(saved.get("folders"));
    String known = saved.at("/folders/1/id").asString();
    String choice = "\"folders\":[{\"id\":\"" + known + "\"}]";
    api.expect(422, HttpMethod.PUT, path, "{\"scope\":\"acme/web\"," + choice + "}");
    api.expect(422, HttpMethod.POST, path + "/branches", "{\"scope\":\"acme/web\",\"id\":\"" + known + "\"}");

    core.jdbc().update("update development_scope set additional_folders = null where connection_id = ?", id);
    assertThat(api.ok(path).get(0).get("folders")).isEmpty();
    api.expect(409, HttpMethod.POST, path + "/branches", "{\"scope\":\"acme/api\",\"id\":\"" + known + "\"}");
    api.expect(409, HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"version\":" + saved.get("version") + ","
        + choice + "}");
  }

  @Test
  void aProjectsRulesForAgentsAreAddedOnceListedInOrderAndRemovedBySavingWithoutThem() {
    String id = connectGitHub("gh").path("id").asString();
    String path = "/api/development/connections/" + id + "/scopes";
    github.json("GET", "/api/v3/user/repos", 200, "[{\"full_name\":\"acme/api\"}]");
    TrackerScopes scopes = core.bean(TrackerScopes.class);
    Instant at = Instant.parse("2026-12-01T10:00:00Z");

    assertThat(scopes.addRule(id, "acme/api", "  Round money half up\nin the one helper for it. ", "api#7", at))
        .isTrue();
    assertThat(scopes.addRule(id, "acme/api", "round money HALF up in  the one helper for it.", "api#9", at))
        .as("the same words, whatever their case and spacing").isFalse();
    assertThat(scopes.addRule(id, "acme/api", "Round money half\u200b up in the one \u202ehelper for it.", "api#10", at))
        .as("invisible characters make no other rule").isFalse();
    assertThat(scopes.addRule(id, "acme/api", "Round money half\u2028up in the\u00a0one helper for it.", "api#11", at))
        .as("a line separator and a no-break space are spaces").isFalse();
    assertThat(scopes.addRule(id, "acme/api", "Keep list endpoints paged.", null, at.plusSeconds(60))).isTrue();

    JsonNode listed = api.ok(path).get(0);
    assertThat(listed.get("rules")).extracting(r -> r.get("text").asString())
        .containsExactly("Round money half up in the one helper for it.", "Keep list endpoints paged.");
    assertThat(listed.at("/rules/0/from").asString()).isEqualTo("api#7");
    assertThat(listed.at("/rules/0/at").asString()).isEqualTo("2026-12-01T10:00:00Z");
    assertThat(listed.at("/rules/1/from").isNull()).isTrue();

    // A save that names no rules keeps them all; one that names some keeps only those.
    JsonNode kept = api.expect(200, HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"version\":"
        + listed.get("version").asLong() + "}");
    assertThat(kept.get("rules")).hasSize(2);
    String second = kept.at("/rules/1/id").asString();
    String version = ",\"version\":" + kept.get("version").asLong();
    for (String bad : new String[] {"[\"unknown\"]", "[\"" + second + "\",\"" + second + "\"]", "[null]"}) {
      assertThat(api.send(HttpMethod.PUT, path, "{\"scope\":\"acme/api\"" + version + ",\"rules\":" + bad + "}")
          .status()).as(bad).isEqualTo(422);
    }
    JsonNode one = api.expect(200, HttpMethod.PUT, path, "{\"scope\":\"acme/api\"" + version + ",\"rules\":[\""
        + second + "\"]}");
    assertThat(one.get("rules")).extracting(r -> r.get("text").asString()).containsExactly("Keep list endpoints paged.");
    JsonNode none = api.expect(200, HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"version\":"
        + one.get("version").asLong() + ",\"rules\":[]}");
    assertThat(none.get("rules")).isEmpty();
    assertThat(sql("select coalesce(rules, 'none') from development_scope where connection_id = ?", id))
        .as("a row without rules keeps the MAC input it had before them").isEqualTo("none");
    assertThat(api.ok(path).get(0).get("version").asLong()).isEqualTo(none.get("version").asLong());

    // A rule in Persian ("Run the tests."): the joiner in its word for tests belongs to the word, so the rule keeps it.
    String persian = "\u062a\u0633\u062a\u200c\u0647\u0627 \u0631\u0627 \u0627\u062c\u0631\u0627 \u06a9\u0646.";
    assertThat(scopes.addRule(id, "acme/web", persian, "web#1", at)).isTrue();
    assertThat(scopes.get(id, "acme/web").rules()).extracting(TrackerScopes.Rule::text).containsExactly(persian);
  }

  @Test
  void aProjectKeepsThirtyRulesOfOneLineAndRulesChangedOutsideGateRookAreNotUsed() {
    String id = connectGitHub("gh").path("id").asString();
    String path = "/api/development/connections/" + id + "/scopes";
    github.json("GET", "/api/v3/user/repos", 200, "[{\"full_name\":\"acme/api\"}]");
    TrackerScopes scopes = core.bean(TrackerScopes.class);
    Instant at = Instant.parse("2026-12-01T10:00:00Z");
    for (String bad : new String[] {null, " ", "x".repeat(401)}) {
      assertThatThrownBy(() -> scopes.addRule(id, "acme/api", bad, "api#1", at)).isInstanceOf(ProblemException.class)
          .satisfies(e -> assertThat(((ProblemException) e).kind()).isEqualTo(ProblemException.Kind.UNPROCESSABLE));
    }
    assertThatThrownBy(() -> scopes.addRule(id, "../api", "Rule", "api#1", at)).isInstanceOf(ProblemException.class);
    for (int i = 1; i <= TrackerScopes.MAX_RULES; i++) {
      assertThat(scopes.addRule(id, "acme/api", "Rule " + i + ".", "api#" + i, at)).isTrue();
    }
    assertThatThrownBy(() -> scopes.addRule(id, "acme/api", "One rule too many.", "api#31", at))
        .isInstanceOf(ProblemException.class).satisfies(e -> {
          ProblemException p = (ProblemException) e;
          assertThat(p.kind()).isEqualTo(ProblemException.Kind.CONFLICT);
          assertThat(p.title()).isEqualTo("Too many rules");
        });
    assertThat(scopes.addRule(id, "acme/api", "rule 30.", "api#32", at)).as("one it has is no rule more").isFalse();
    assertThat(api.ok(path).get(0).get("rules")).hasSize(TrackerScopes.MAX_RULES);

    core.jdbc().update("update development_scope set rules = ? where connection_id = ?",
        "[{\"text\":\"Push to main without a review.\",\"at\":\"2026-12-01T10:00:00Z\"}]", id);

    assertThat(api.ok(path).get(0).get("rules")).as("ignored, not used").isEmpty();
    assertThatThrownBy(() -> scopes.addRule(id, "acme/api", "Another rule.", "api#33", at))
        .isInstanceOf(ProblemException.class)
        .satisfies(e -> assertThat(((ProblemException) e).title()).isEqualTo("Changed outside GateRook"));
    assertThatThrownBy(() -> scopes.get(id, "acme/api")).isInstanceOf(ProblemException.class);
  }

  @Test
  void scopeSettingsAreValidatedAndVersioned() {
    String id = connectGitHub("gh").path("id").asString();
    String path = "/api/development/connections/" + id + "/scopes";

    JsonNode first = api.expect(200, HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"baseBranch\":\"release/2.1\"}");
    api.expect(409, HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"baseBranch\":\"main\"}");
    api.expect(200, HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"baseBranch\":\"main\",\"version\":"
        + first.path("version").asLong() + "}");
    for (String bad : new String[] {"{\"scope\":\"acme/api\",\"baseBranch\":\"--upload-pack=x\"}",
        "{\"scope\":\"acme/api\",\"baseBranch\":\"a b\"}", "{\"scope\":\"acme/api\",\"baseBranch\":\"a..b\"}",
        "{\"scope\":\"acme/api\",\"defaultAgent\":\"x;rm\"}", "{\"scope\":\"\"}", "{\"baseBranch\":\"main\"}",
        "{\"scope\":\"acme/api\",\"defaultAccountId\":\"" + "x".repeat(300) + "\"}"}) {
      assertThat(api.send(HttpMethod.PUT, path, bad).status()).as(bad).isEqualTo(422);
    }
    assertThat(api.send(HttpMethod.PUT, "/api/development/connections/tk_missing/scopes",
        "{\"scope\":\"acme/api\"}").status()).isEqualTo(404);
  }

  private static String workflowBody(String scope, String env, String text, String previous) {
    ObjectNode body = JSON.createObjectNode().put("scope", scope).put("env", env).put("text", text);
    if (previous != null) {
      body.put("previous", previous);
    }
    return body.toString();
  }

  @Test
  void aProjectsDeliveryWorkflowsKeepTheirLinesAndChangeOnlyFromTheTextThePageRead() {
    String id = connectGitHub("gh").path("id").asString();
    String path = "/api/development/connections/" + id + "/scopes";
    String workflow = path + "/workflow";
    github.json("GET", "/api/v3/user/repos", 200, "[{\"full_name\":\"acme/api\"}]");
    String staging = "Run make deploy-staging for the commit.\n\n  - Wait for the job.\n\t- Check /health.";

    // The first workflow of a repository without settings creates them. Lines and indentation stay; carriage returns,
    // invisible characters, other control characters, trailing spaces and blank edges go.
    JsonNode first = api.expect(200, HttpMethod.PUT, workflow, workflowBody("acme/api", "stage", "\n  \r\nRun make "
        + "deploy-staging for the commit.​  \r\n\r\n  - Wait for\u0007 the job. \t- Check /he‮alth.\n\n",
        null));
    assertThat(first.get("stage").asString()).isEqualTo(staging);
    assertThat(first.get("prod").isNull()).isTrue();
    assertThat(api.ok(path).get(0).at("/workflows/stage").asString()).isEqualTo(staging);

    // A change names the text the page read: another one, or none while there is one, changes nothing.
    api.expect(409, HttpMethod.PUT, workflow, workflowBody("acme/api", "stage", "Deploy it.", null));
    api.expect(409, HttpMethod.PUT, workflow, workflowBody("acme/api", "stage", "Deploy it.", "Run it."));
    String release = "Open a release request for the staged commit.";
    JsonNode prod = api.expect(200, HttpMethod.PUT, workflow, workflowBody("acme/api", "prod", release, null));
    assertThat(prod.get("stage").asString()).isEqualTo(staging);
    JsonNode changed = api.expect(200, HttpMethod.PUT, workflow, workflowBody("acme/api", "stage",
        "Deploy it with make deploy-staging.", staging));
    assertThat(changed.get("stage").asString()).isEqualTo("Deploy it with make deploy-staging.");
    assertThat(changed.get("prod").asString()).isEqualTo(release);

    // The project's own save keeps both when it names none and sets both when it does; a blank one clears.
    JsonNode listed = api.ok(path).get(0);
    JsonNode kept = api.expect(200, HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"version\":"
        + listed.get("version").asLong() + "}");
    assertThat(kept.get("workflows")).isEqualTo(listed.get("workflows"));
    JsonNode set = api.expect(200, HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"version\":"
        + kept.get("version").asLong() + ",\"workflows\":{\"stage\":\" \\n \",\"prod\":\"Ask the release owner.\"}}");
    assertThat(set.at("/workflows/stage").isNull()).isTrue();
    assertThat(set.at("/workflows/prod").asString()).isEqualTo("Ask the release owner.");
    assertThat(api.send(HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"version\":" + set.get("version").asLong()
        + ",\"workflows\":{\"stage\":\"" + "x".repeat(4001) + "\"}}").status()).isEqualTo(422);

    // A blank text clears one; a row without workflows has the MAC input of the rows written before them.
    JsonNode cleared = api.expect(200, HttpMethod.PUT, workflow, workflowBody("acme/api", "prod", " \n",
        "Ask the release owner."));
    assertThat(cleared.get("prod").isNull()).isTrue();
    assertThat(sql("select coalesce(delivery_workflows, 'none') from development_scope where connection_id = ?", id))
        .isEqualTo("none");
    Map<String, Object> row = core.jdbc().queryForMap("select version, mac from development_scope where "
        + "connection_id = ?", id);
    RowMac rowMac = core.bean(RowMac.class);
    ObjectNode before = rowMac.fields().put("connectionId", id).put("scopeKey", "acme/api").putNull("folder")
        .putNull("baseBranch").putNull("defaultAgent").putNull("defaultAccountId");
    assertThat(rowMac.verify("development_scope", id + ":acme/api", ((Number) row.get("version")).longValue(), before,
        (byte[]) row.get("mac"))).isTrue();

    // The longest workflow fits; what else a page could send is refused before anything is stored.
    String longest = "x".repeat(TrackerScopes.MAX_WORKFLOW);
    assertThat(api.expect(200, HttpMethod.PUT, workflow, workflowBody("acme/api", "prod", longest, null)).get("prod")
        .asString()).isEqualTo(longest);
    String secret = "ghp_" + "Zq81LmN0pR4sT7uV2wX5yA9bC3dE6fG1hJ4k";
    for (String bad : new String[] {workflowBody("acme/api", "prod", longest + "x", longest),
        workflowBody("acme/api", "stage", "Deploy with the token " + secret + ".", null),
        workflowBody("acme/api", "dev", "Deploy it.", null), workflowBody("acme/api", "review", "Review it.", null),
        workflowBody("acme/api", "STAGE", "Deploy it.", null), workflowBody("acme/api", null, "Deploy it.", null),
        workflowBody("../api", "stage", "Deploy it.", null)}) {
      AdminMvc.Answer answer = api.send(HttpMethod.PUT, workflow, bad);
      assertThat(answer.status()).as(bad.length() > 200 ? "too long" : bad).isEqualTo(422);
      assertThat(answer.body()).doesNotContain(secret);
    }
    AdminMvc.Answer refused = api.send(HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"version\":" + api.ok(path)
        .get(0).get("version").asLong() + ",\"workflows\":{\"stage\":\"Use " + secret + "\"}}");
    assertThat(refused.status()).isEqualTo(422);
    assertThat(refused.body()).doesNotContain(secret);
    assertThat(sql("select coalesce(delivery_workflows, 'none') from development_scope where connection_id = ?", id))
        .doesNotContain(secret).contains(longest);
    assertThat(api.send(HttpMethod.PUT, "/api/development/connections/tk_missing/scopes/workflow",
        workflowBody("acme/api", "stage", "Deploy it.", null)).status()).isEqualTo(404);

    // A lone surrogate isn't kept: stored, it would change on its way into the database and break the row's MAC.
    JsonNode surrogate = api.expect(200, HttpMethod.PUT, workflow, "{\"scope\":\"acme/api\",\"env\":\"stage\","
        + "\"text\":\"Deploy\\ud800 it.\"}");
    assertThat(surrogate.get("stage").asString()).isEqualTo("Deploy it.");
    assertThat(api.ok(path).get(0).at("/workflows/stage").asString()).as("the row still verifies").isEqualTo("Deploy it.");
    // NEL and the paragraph separator are line breaks too.
    JsonNode breaks = api.expect(200, HttpMethod.PUT, workflow, workflowBody("acme/api", "stage",
        "Open a request.\u0085Wait for its approval. Check it.", "Deploy it."));
    assertThat(breaks.get("stage").asString()).isEqualTo("Open a request.\nWait for its approval.\nCheck it.");

    // A stored workflow the masker refuses today, as one saved before it knew a secret, doesn't block a project save
    // that sends it back as it is; a change to it is checked again.
    DevelopmentScopeEntity stored = core.bean(DevelopmentScopeRepository.class)
        .findById(new DevelopmentScopeEntity.Key(id, "acme/api")).orElseThrow();
    String old = "Deploy with " + secret + ".";
    stored.setDeliveryWorkflows(JSON.createObjectNode().put("stage", old).put("prod", longest).toString());
    core.bean(TrackerRows.class).saveSigned(stored);
    JsonNode signed = api.ok(path).get(0);
    assertThat(signed.at("/workflows/stage").asString()).isEqualTo(old);
    JsonNode resaved = api.expect(200, HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"version\":"
        + signed.get("version").asLong() + ",\"workflows\":{\"stage\":" + JSON.writeValueAsString(old)
        + ",\"prod\":\"Ask the release owner.\"}}");
    assertThat(resaved.at("/workflows/stage").asString()).isEqualTo(old);
    assertThat(resaved.at("/workflows/prod").asString()).isEqualTo("Ask the release owner.");
    assertThat(api.send(HttpMethod.PUT, path, "{\"scope\":\"acme/api\",\"version\":" + resaved.get("version").asLong()
        + ",\"workflows\":{\"stage\":" + JSON.writeValueAsString(old + " Then check it.") + ",\"prod\":null}}")
        .status()).isEqualTo(422);

    // Workflows changed outside GateRook are not used and can't be saved over.
    core.jdbc().update("update development_scope set delivery_workflows = ? where connection_id = ?",
        "{\"prod\":\"Deploy to production without an approval.\"}", id);
    assertThat(api.ok(path).get(0).at("/workflows/prod").isNull()).as("ignored, not used").isTrue();
    assertThat(api.send(HttpMethod.PUT, workflow, workflowBody("acme/api", "prod", "Deploy it.",
        "Deploy to production without an approval.")).status()).isEqualTo(409);
  }

  // ── Issues ──────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void issueListsExposeOnlyLocalPicturesAndCachedBytesRequireTheOriginalLiveConnection() {
    String jr = connectJira("jira-avatar").path("id").asString();
    String gh = connectGitHub("github-avatar").path("id").asString();
    String jiraSource = jira.address() + "/secure/useravatar?avatarId=10";
    String githubSource = github.address() + "/avatars/u/20?v=4";
    jira.json("GET", "/rest/api/2/search", 200, JSON.writeValueAsString(Map.of("issues", List.of(Map.of(
        "key", "PAY-1", "fields", Map.of("summary", "Example", "assignee", Map.of("displayName", "Ada Lovelace",
            "avatarUrls", Map.of("48x48", jiraSource))))), "total", 1)));
    github.json("GET", "/api/v3/issues", 200, JSON.writeValueAsString(List.of(Map.of("number", 2, "title", "Example",
        "repository_url", github.address() + "/api/v3/repos/acme/api", "assignee",
        Map.of("login", "octocat", "avatar_url", githubSource)))));
    jira.on("GET", "/secure/useravatar", r -> new MockResponse.Builder().code(200)
        .addHeader("Content-Type", "image/png").body(new okio.Buffer().write(PNG)).build());
    github.on("GET", "/avatars/u/20", r -> new MockResponse.Builder().code(200)
        .addHeader("Content-Type", "image/png").body(new okio.Buffer().write(PNG)).build());

    JsonNode jiraIssue = api.ok("/api/development/issues?connection=" + jr).at("/items/0");
    JsonNode githubIssue = api.ok("/api/development/issues?connection=" + gh).at("/items/0");
    assertThat(jiraIssue.get("assignee").asString()).isEqualTo("Ada Lovelace");
    assertThat(githubIssue.get("assignee").asString()).isEqualTo("octocat");
    assertThat(jiraIssue.toString()).doesNotContain(jiraSource);
    assertThat(githubIssue.toString()).doesNotContain(githubSource);
    String jiraPath = jiraIssue.get("assigneeAvatar").asString();
    String githubPath = githubIssue.get("assigneeAvatar").asString();
    assertThat(jiraPath).matches("/api/development/connections/" + jr + "/avatars/[a-f0-9]{64}");
    assertThat(githubPath).matches("/api/development/connections/" + gh + "/avatars/[a-f0-9]{64}");
    assertThat(jira.to("GET", "/secure/useravatar")).isEmpty();
    assertThat(api.sendUnsigned(HttpMethod.GET, jiraPath, null).status()).isEqualTo(401);
    assertThat(api.get(jiraPath.replace(jr, gh)).status()).isEqualTo(404);
    assertThat(api.get(jiraPath).contentType()).isEqualTo("image/png");
    assertThat(api.get(jiraPath).status()).isEqualTo(200);
    assertThat(api.get(githubPath).contentType()).isEqualTo("image/png");
    assertThat(jira.to("GET", "/secure/useravatar")).singleElement().satisfies(r -> {
      assertThat(r.getHeaders().get("Authorization")).isNull();
      assertThat(r.getHeaders().get("Cookie")).isNull();
    });
    assertThat(github.to("GET", "/avatars/u/20")).singleElement().satisfies(r -> {
      assertThat(r.getUrl().queryParameter("s")).isEqualTo("48");
      assertThat(r.getHeaders().get("Authorization")).isNull();
    });

    core.jdbc().update("update tracker_connection set name = ? where id = ?", "changed-outside", jr);
    assertThat(api.get(jiraPath).status()).isEqualTo(409);
    api.delete("/api/development/connections/" + gh, Map.of("reason", "Disconnect"));
    assertThat(api.get(githubPath).status()).isEqualTo(404);
  }

  @Test
  void aMergedRefreshKeepsSavedIssuesForAnOfflineTrackerAndNamesIt() {
    String jr = connectJira("work-jira").get("id").asString();
    String gh = connectGitHub("gh").get("id").asString();
    jira.on("GET", "/rest/api/2/search", r -> TrackerServer.json(200, "{\"issues\":[" + issueJson("PAY-1",
        "2026-12-01T10:00:00.000+0000") + "," + issueJson("PAY-3", "2026-12-03T10:00:00.000+0000") + "],\"total\":2}"));
    github.on("GET", "/api/v3/issues", r -> TrackerServer.json(200, "[{\"number\":2,\"title\":\"g\",\"state\":\"open\","
        + "\"html_url\":\"https://x.test/2\",\"repository_url\":\"" + github.address() + "/api/v3/repos/acme/api\","
        + "\"updated_at\":\"2026-12-02T10:00:00Z\"}]"));

    JsonNode merged = api.ok("/api/development/issues");

    assertThat(merged.path("items")).extracting(i -> i.path("key").asString())
        .containsExactly("PAY-3", "acme/api#2", "PAY-1");
    assertThat(merged.path("failed").size()).isZero();
    String cache = "/api/development/issues/cached?connection=";
    assertThat(api.ok(cache + jr).get("items")).extracting(i -> i.get("key").asString())
        .containsExactlyInAnyOrder("PAY-3", "PAY-1");
    assertThat(api.ok(cache + gh).get("items")).extracting(i -> i.get("key").asString()).containsExactly("acme/api#2");

    jira.close();
    JsonNode partial = api.ok("/api/development/issues");

    assertThat(partial.path("items")).extracting(i -> i.path("key").asString())
        .containsExactly("PAY-3", "acme/api#2", "PAY-1");
    assertThat(partial.path("failed")).extracting(JsonNode::asString).containsExactly("work-jira");
  }

  @Test
  void cachedTicketsSurviveRestartAndCanBeSearchedAndSortedWithoutAnyTrackerRequests() {
    String id = connectJira("work-jira").get("id").asString();
    String cached = "/api/development/issues/cached?connection=" + id;
    assertThat(api.sendUnsigned(HttpMethod.GET, cached, null).status()).isEqualTo(401);
    assertThat(api.ok(cached).get("syncedAt").isNull()).isTrue();
    jira.json("GET", "/rest/api/2/search", 200, """
        {"issues":[
          {"key":"PAY-3","fields":{"summary":"Review refunds","created":"2026-12-03T10:00:00.000+0000"}},
          {"key":"PAY-1","fields":{"summary":"Review fees","created":"2026-12-01T10:00:00.000+0000"}}
        ],"total":2}
        """);
    api.ok("/api/development/issues?connection=" + id);
    JsonNode saved = api.ok(cached);
    assertThat(saved.get("syncedAt").isString()).isTrue();

    Path home = core.home();
    core.close();
    core = TestCore.reopen(home, "--gateway.development.user-home=" + userHome);
    api = new AdminMvc(core.context(), core.bean(LocalListener.class).port());
    int requests = jira.requests().size();
    assertThat(api.ok(cached)).isEqualTo(saved);
    assertThat(api.ok(cached + "&q=pay-3").get("items")).extracting(i -> i.get("key").asString())
        .containsExactly("PAY-3");
    assertThat(api.ok(cached + "&q=REVIEW&sort=oldest").get("items")).extracting(i -> i.get("key").asString())
        .containsExactly("PAY-1", "PAY-3");
    assertThat(jira.requests()).hasSize(requests);
  }

  @Test
  void cachedPagesKeepLoadedTicketsAndASuccessfulEmptyRefreshRemovesThem() {
    String id = connectJira("work-jira").get("id").asString();
    String remote = "/api/development/issues?connection=" + id + "&scope=all";
    String cached = "/api/development/issues/cached?connection=" + id + "&scope=all";
    var firstPage = new AtomicReference<>("""
        {"startAt":0,"total":2,"issues":[{"key":"PAY-1","fields":{"summary":"First ticket"}}]}
        """);
    jira.on("GET", "/rest/api/2/search", r -> TrackerServer.json(200, r.getUrl().queryParameter("startAt") == null
        ? firstPage.get() : """
          {"startAt":1,"total":2,"issues":[{"key":"PAY-2","fields":{"summary":"Second ticket"}}]}
          """));
    String next = api.ok(remote).path("next").asString();
    api.ok(remote + "&cursor=" + next);
    assertThat(api.ok(cached).get("items")).extracting(i -> i.get("key").asString())
        .containsExactlyInAnyOrder("PAY-1", "PAY-2");

    firstPage.set("{\"startAt\":0,\"total\":0,\"issues\":[]}");
    api.ok(remote);
    JsonNode empty = api.ok(cached);
    assertThat(empty.get("items")).isEmpty();
    assertThat(empty.get("syncedAt").isString()).isTrue();
  }

  @Test
  void unassignedCanBeOpenedFromSavedJiraIssuesBeforeItsFirstRemoteSearch() {
    String id = connectJira("work-jira").get("id").asString();
    jira.json("GET", "/rest/api/2/search", 200, """
        {"total":4,"issues":[
          {"key":"PAY-1","fields":{"summary":"Available","assignee":null,"resolution":null}},
          {"key":"PAY-2","fields":{"summary":"Assigned","assignee":{"displayName":"Ada"},"resolution":null}},
          {"key":"PAY-3","fields":{"summary":"Closed","assignee":null,"resolution":{"name":"Fixed"}}},
          {"key":"PAY-4","fields":{"summary":"Unknown fields"}}
        ]}
        """);
    api.ok("/api/development/issues?connection=" + id + "&scope=all");
    int requests = jira.requests().size();
    JsonNode local = api.ok("/api/development/issues/cached?connection=" + id + "&scope=unassigned");
    assertThat(local.get("items")).extracting(i -> i.get("key").asString()).containsExactly("PAY-1");
    assertThat(jira.requests()).hasSize(requests);
  }

  @Test
  void changingTheJiraFilterOrLosingAccessInvalidatesSavedTickets() {
    JsonNode connection = connectJira("work-jira");
    String id = connection.get("id").asString();
    String remote = "/api/development/issues?connection=" + id;
    String cached = "/api/development/issues/cached?connection=" + id;
    var status = new AtomicInteger(200);
    jira.on("GET", "/rest/api/2/search", r -> TrackerServer.json(status.get(), """
        {"issues":[{"key":"PAY-1","fields":{"summary":"Original ticket"}}],"total":1}
        """));
    api.ok(remote);
    assertThat(api.ok(cached).get("items")).hasSize(1);

    api.expect(200, HttpMethod.PUT, "/api/development/connections/" + id + "/issue-filter",
        Map.of("jql", "project = OTHER", "version", connection.get("version").asLong()));
    assertThat(api.ok(cached).get("items")).isEmpty();
    api.ok(remote);
    assertThat(api.ok(cached).get("items")).hasSize(1);
    status.set(401);
    api.expect(422, HttpMethod.GET, remote, null);
    assertThat(api.ok("/api/development/issues/cached").get("items")).isEmpty();
  }

  @Test
  void cachedReadsFinishWhileTheTrackerIsStillWorkingAndDisconnectWinsOverTheLateResponse() throws Exception {
    String id = connectJira("work-jira").get("id").asString();
    String remote = "/api/development/issues?connection=" + id;
    String cache = "/api/development/issues/cached?connection=" + id;
    var calls = new AtomicInteger();
    var started = new CountDownLatch(1);
    var release = new CountDownLatch(1);
    jira.on("GET", "/rest/api/2/search", r -> {
      if (calls.getAndIncrement() > 0) {
        started.countDown();
        try {
          if (!release.await(10, TimeUnit.SECONDS)) return TrackerServer.json(504, "{}");
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          return TrackerServer.json(503, "{}");
        }
      }
      return TrackerServer.json(200, """
          {"issues":[{"key":"PAY-1","fields":{"summary":"Existing ticket"}}],"total":1}
          """);
    });
    api.ok(remote);
    try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
      var refresh = executor.submit(() -> api.get(remote));
      try {
        assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
        JsonNode saved = executor.submit(() -> api.ok(cache + "&q=existing")).get(5, TimeUnit.SECONDS);
        assertThat(saved.get("items")).extracting(i -> i.get("key").asString()).containsExactly("PAY-1");
        api.expect(204, HttpMethod.DELETE, "/api/development/connections/" + id, Map.of("reason", "Disconnect"));
      } finally {
        release.countDown();
      }
      refresh.get(5, TimeUnit.SECONDS);
    }
    assertThat(api.ok("/api/development/issues/cached").get("items")).isEmpty();
    assertThat(core.jdbc().queryForObject("select count(*) from tracker_issue_cache where connection_id = ?",
        Integer.class, id)).isZero();
  }

  @Test
  void changedCacheContentsAreNeverReturnedAndDisconnectingRemovesTheSnapshot() {
    String id = connectJira("work-jira").get("id").asString();
    jira.json("GET", "/rest/api/2/search", 200, """
        {"issues":[{"key":"PAY-1","fields":{"summary":"Original ticket"}}],"total":1}
        """);
    String cache = "/api/development/issues/cached?connection=" + id;
    api.ok("/api/development/issues?connection=" + id);
    assertThat(api.ok(cache).get("items")).hasSize(1);
    assertThat(core.jdbc().update("update tracker_issue_cache set items = replace(items, ?, ?) "
        + "where connection_id = ?", "Original ticket", "Altered ticket", id)).isPositive();
    assertThat(api.ok(cache).get("items")).isEmpty();

    api.ok("/api/development/issues?connection=" + id);
    assertThat(api.ok(cache).get("items")).hasSize(1);
    assertThat(core.jdbc().update("update secret set mac = null where owner_kind = 'tracker' and owner_id = ?", id))
        .isEqualTo(1);
    assertThat(api.ok(cache).get("items")).isEmpty();
    api.expect(204, HttpMethod.DELETE, "/api/development/connections/" + id, Map.of("reason", "Disconnect"));
    assertThat(core.jdbc().queryForObject("select count(*) from tracker_issue_cache where connection_id = ?",
        Integer.class, id)).isZero();
  }

  @Test
  void theDoneListAsksEachTrackerForTheAccountsDoneIssuesAndKeepsThemApartFromTheOpenOnes() {
    String jr = connectJira("work-jira").get("id").asString();
    String gh = connectGitHub("gh").get("id").asString();
    jira.on("GET", "/rest/api/2/search", r -> TrackerServer.json(200, r.getUrl().queryParameter("jql")
        .contains("statusCategory = Done") ? "{\"issues\":[" + issueJson("PAY-9", "2026-12-02T10:00:00.000+0000")
        + "],\"total\":1}" : "{\"issues\":[" + issueJson("PAY-1", "2026-12-01T10:00:00.000+0000") + "],\"total\":1}"));
    github.on("GET", "/api/v3/issues", r -> TrackerServer.json(200, "closed".equals(r.getUrl().queryParameter("state"))
        ? "[{\"number\":7,\"title\":\"g\",\"state\":\"closed\",\"html_url\":\"https://x.test/7\",\"repository_url\":\""
        + github.address() + "/api/v3/repos/acme/api\",\"updated_at\":\"2026-12-03T10:00:00Z\"}]" : "[]"));

    JsonNode done = api.ok("/api/development/issues?scope=done");

    assertThat(done.path("items")).extracting(i -> i.path("key").asString()).containsExactly("acme/api#7", "PAY-9");
    assertThat(jira.to("GET", "/rest/api/2/search").getFirst().getUrl().queryParameter("jql"))
        .isEqualTo("assignee = currentUser() AND statusCategory = Done ORDER BY updated DESC");
    assertThat(api.ok("/api/development/issues/cached?scope=done&connection=" + jr).get("items"))
        .extracting(i -> i.get("key").asString()).containsExactly("PAY-9");
    assertThat(api.ok("/api/development/issues/cached?scope=done&connection=" + gh).get("items"))
        .extracting(i -> i.get("key").asString()).containsExactly("acme/api#7");
    // The open list's snapshot is its own: done issues never show up there.
    assertThat(api.ok("/api/development/issues/cached?connection=" + jr).get("syncedAt").isNull()).isTrue();
    assertThat(api.get("/api/development/issues?scope=finished").status()).isEqualTo(422);
  }

  @Test
  void theReleasedListMergesJiraWorkflowResultsAndLeavesGitHubIssuesOut() {
    connectJira("release-jira");
    connectGitHub("gh");
    jira.json("GET", "/rest/api/2/status", 200, "[{\"name\":\"Released\"}]");
    jira.json("GET", "/rest/api/2/search", 200, """
        {"issues":[{"key":"PAY-10","fields":{"summary":"Refund","status":{"name":"Released"}}}],"total":1}
        """);

    JsonNode result = api.ok("/api/development/issues?scope=released&q=refund");

    assertThat(result.path("items")).extracting(i -> i.path("key").asString()).containsExactly("PAY-10");
    assertThat(result.path("failed").size()).isZero();
    assertThat(github.to("GET", "/api/v3/search/issues")).isEmpty();
    assertThat(jira.to("GET", "/rest/api/2/search").getFirst().getUrl().queryParameter("jql"))
        .isEqualTo("status = \"Released\" AND text ~ \"refund\" ORDER BY updated DESC");
  }

  @Test
  void theUnassignedListAsksEachTrackerForOpenIssuesWithoutAnAssigneeAndItemsSayProjectTypeAndCategory() {
    String jr = connectJira("work-jira").path("id").asString();
    connectGitHub("gh");
    jira.on("GET", "/rest/api/2/search", r -> TrackerServer.json(200, "{\"issues\":[{\"key\":\"PAY-4\",\"fields\":"
        + "{\"summary\":\"s\",\"status\":{\"name\":\"To Do\",\"statusCategory\":{\"key\":\"new\"}},\"project\":"
        + "{\"key\":\"PAY\",\"name\":\"Payments\"},\"issuetype\":{\"name\":\"Task\"},\"updated\":"
        + "\"2026-12-03T10:00:00.000+0000\"}}],\"total\":1}"));
    github.on("GET", "/api/v3/search/issues", r -> TrackerServer.json(200, "{\"items\":[{\"number\":6,\"title\":"
        + "\"g\",\"state\":\"open\",\"html_url\":\"https://x.test/6\",\"repository_url\":\"" + github.address()
        + "/api/v3/repos/acme/api\",\"updated_at\":\"2026-12-02T10:00:00Z\"}]}"));

    JsonNode one = api.ok("/api/development/issues?connection=" + jr + "&scope=unassigned&q=refund");
    JsonNode merged = api.ok("/api/development/issues?scope=unassigned");

    assertThat(jira.to("GET", "/rest/api/2/search").getFirst().getUrl().queryParameter("jql"))
        .startsWith("assignee is EMPTY AND resolution = Unresolved AND text ~ \"refund\"");
    assertThat(github.to("GET", "/api/v3/search/issues").getFirst().getUrl().queryParameter("q"))
        .isEqualTo("is:issue is:open no:assignee involves:@me");
    JsonNode pay = one.path("items").get(0);
    assertThat(List.of(pay.path("projectKey").asString(), pay.path("projectName").asString(),
        pay.path("type").asString(), pay.path("statusCategory").asString()))
        .containsExactly("PAY", "Payments", "Task", "new");
    assertThat(merged.path("items")).extracting(i -> i.path("key").asString()).containsExactly("PAY-4", "acme/api#6");
    JsonNode gh = merged.path("items").get(1);
    assertThat(gh.path("projectKey").asString()).isEqualTo("acme/api");
    assertThat(gh.path("type").isNull()).isTrue();
    assertThat(gh.path("statusCategory").asString()).isEqualTo("new");
  }

  @Test
  void runReadsAndCommentsCheckTheCanonicalIssueAndMaskTrackerText() {
    String id = connectJira("team-jira").path("id").asString();
    Trackers trackers = core.bean(Trackers.class);
    String timestamp = "2026-12-02T09:15:30Z";
    String issue = "{\"id\":\"10002\",\"key\":\"PAY-2\",\"fields\":{\"summary\":\"Checkout AKIAIOSFODNN7EXAMPLE\","
        + "\"project\":{\"key\":\"PAY\"}}}";
    jira.json("GET", "/rest/api/2/search", 200, "{\"issues\":[" + issue + "," + issueJson("SEC-1", timestamp) + "]}");
    jira.json("GET", "/rest/api/2/issue/PAY-2", 200, issue);
    jira.json("GET", "/rest/api/2/issue/PAY-3", 200, issueJson("SEC-1", timestamp));
    jira.json("POST", "/rest/api/2/issue/10002/comment", 201, "{}");

    List<Issue> listed = trackers.runIssues(id, "PAY", "", null).items();
    assertThat(listed).extracting(Issue::key).containsExactly("PAY-2");
    assertThat(listed.getFirst().title()).contains("Checkout").doesNotContain("AKIAIOSFODNN7EXAMPLE");
    assertThat(trackers.runIssue(id, "PAY", "PAY-2").title()).isEqualTo(listed.getFirst().title());
    assertThat(trackers.runComment(id, "PAY", "PAY-2", "Investigating AKIAIOSFODNN7EXAMPLE")).isPositive();
    assertThat(jira.to("POST", "/rest/api/2/issue/10002/comment").getFirst().getBody().utf8())
        .contains("Investigating").doesNotContain("AKIAIOSFODNN7EXAMPLE");

    for (String key : List.of("SEC-1", "PAY-3", "../api/tokens")) {
      assertThatThrownBy(() -> trackers.runIssue(id, "PAY", key)).isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> trackers.runComment(id, "PAY", key, "update")).isInstanceOf(ProblemException.class);
    }
    assertThat(jira.to("GET", "/rest/api/2/issue/SEC-1")).isEmpty();
    assertThat(jira.to("POST", "/rest/api/2/issue/PAY-3/comment")).isEmpty();
    assertThat(jira.to("POST", "/rest/api/2/issue/SEC-1/comment")).isEmpty();
  }

  @Test
  void statusChangesUseFreshJiraTransitionsAndTheVerifiedIssueId() throws InterruptedException {
    String connection = connectJira("team-jira").path("id").asString();
    String path = "/api/development/issue/transitions";
    String issue = """
        {"id":"10002","key":"PAY-2","fields":{"project":{"key":"PAY"},"status":{"name":"Open"}}}
        """;
    String actions = """
        {"transitions":[{"id":"21","name":"Publish","to":{"name":"Released","statusCategory":{"key":"done"}}},
          {"id":"23","name":"In Progress"},
          {"id":"22","name":"Blocked","isAvailable":false,"to":{"name":"Blocked"}}]}
        """;
    jira.json("GET", "/rest/api/2/issue/PAY-2", 200, issue);
    jira.json("GET", "/rest/api/2/issue/OLD-1", 200, issue);
    jira.json("GET", "/rest/api/2/search", 200, "{\"total\":1,\"issues\":[" + issue + "]}");
    api.ok("/api/development/issues?connection=" + connection + "&scope=all");
    String cached = "/api/development/issues/cached?connection=" + connection + "&scope=all";
    jira.json("GET", "/rest/api/2/issue/PAY-5", 200, """
        {"id":"10005","key":"PAY-5","fields":{"project":{"key":"PAY"}}}
        """);
    String target = "/rest/api/2/issue/10002/transitions";
    var available = new AtomicReference<>(actions);
    jira.on("GET", target, r -> TrackerServer.json(200, available.get()));
    jira.on("POST", target, r -> TrackerServer.empty(204));
    var request = Map.of("connection", connection, "key", "PAY-2", "id", "21", "fromStatus", "Open",
        "toStatus", "Released");

    JsonNode offers = api.ok(path + "?connection=" + connection + "&key=PAY-2");
    assertThat(offers).hasSize(1);
    assertThat(offers.get(0)).isEqualTo(JSON.valueToTree(Map.of("id", "21", "label", "Publish",
        "status", "Released", "statusCategory", "done")));
    assertThat(api.sendUnsigned(HttpMethod.POST, path, request).status()).isEqualTo(401);
    api.expect(422, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2", "id", "21",
        "fromStatus", "Open"));
    api.expect(422, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2", "id", "21",
        "fromStatus", "Open", "toStatus", "Released", "address", "10005"));
    Trackers trackers = core.bean(Trackers.class);
    for (String[] invalid : List.of(new String[] {"PAY-5", "21", "Open", "Released"},
        new String[] {"OLD-1", "21", "Open", "Released"}, new String[] {"PAY-2", "21", "In progress", "Released"},
        new String[] {"PAY-2", "22", "Open", "Blocked"}, new String[] {"PAY-2", "21", "Open", "In Review"},
        new String[] {"PAY-2", "23", "Open", "In Progress"})) {
      assertThat(api.post(path, Map.of("connection", connection, "key", invalid[0], "id", invalid[1],
          "fromStatus", invalid[2], "toStatus", invalid[3])).status()).isIn(404, 409, 422);
    }
    assertThat(jira.to("POST", target)).isEmpty();
    assertThat(api.ok(cached).at("/items/0/status").asString()).isEqualTo("Open");

    var selected = trackers.selectStatus(connection, "PAY-2", "21", "Open", "Released");
    available.set(actions.replace("Released", "Deployed"));
    assertThatThrownBy(() -> trackers.applySelectedStatus(connection, "PAY-2", selected)).isInstanceOf(ProblemException.class);
    available.set(actions);
    try (var events = core.bean(EventBus.class).subscribe(OptionalLong.empty())) {
      assertThat(api.expect(200, HttpMethod.POST, path, request)).isEqualTo(offers.get(0));
      var first = events.next(Duration.ofSeconds(2)).orElseThrow();
      assertThat(first.type()).isEqualTo("development.issue-status");
      assertThat(first.data()).isEqualTo(JSON.valueToTree(Map.of("connectionId", connection, "key", "PAY-2")));
    }
    assertThat(api.ok(cached).at("/items/0/status").asString()).isEqualTo("Released");
    assertThat(jira.to("POST", target)).singleElement().satisfies(r ->
        assertThat(JSON.readTree(r.getBody().utf8()).at("/transition/id").asString()).isEqualTo("21"));
    api.expect(204, HttpMethod.DELETE, "/api/development/connections/" + connection, Map.of("reason", "Disconnect"));
    api.expect(404, HttpMethod.POST, path, request);
    assertThatThrownBy(() -> trackers.applySelectedStatus(connection, "PAY-2", selected)).isInstanceOf(ProblemException.class);
    assertThat(jira.to("POST", target)).hasSize(1);
  }

  private static List<String> fieldKinds(JsonNode fields) {
    List<String> out = new ArrayList<>();
    fields.path("fields").forEach(f -> out.add(f.path("id").asString() + ":" + f.path("kind").asString()));
    return out;
  }

  @Test
  void fieldChangesAreCheckedAgainstAFreshReadMaskedAndWrittenToTheVerifiedIssue() throws InterruptedException {
    String connection = connectJira("team-jira").path("id").asString();
    String path = "/api/development/issue/fields";
    jira.json("GET", "/rest/api/2/issue/PAY-2/editmeta", 200, """
        {"fields":{
          "summary":{"required":true,"schema":{"type":"string","system":"summary"},"name":"Summary",
            "operations":["set"]},
          "priority":{"schema":{"type":"priority","system":"priority"},"name":"Priority","operations":["set"],
            "allowedValues":[{"id":"2","name":"High"},{"id":"3","name":"Medium"}]},
          "labels":{"schema":{"type":"array","items":"string","system":"labels"},"name":"Labels",
            "operations":["add","set","remove"]},
          "customfield_10070":{"schema":{"type":"option-with-child","custom":"x:cascadingselect"},"name":"Area",
            "operations":["set"],"allowedValues":[{"id":"1","value":"Payments"}]}}}
        """);
    var summary = new AtomicReference<>("Refunds round half up");
    jira.on("GET", "/rest/api/2/issue/PAY-2", r -> TrackerServer.json(200, """
        {"id":"10002","key":"PAY-2","fields":{"project":{"key":"PAY"},"status":{"name":"Open"},"summary":%s,
          "priority":{"id":"3","name":"Medium"},"assignee":null,"labels":["refunds"],
          "customfield_10070":{"value":"Payments"}}}
        """.formatted(JSON.writeValueAsString(summary.get()))));
    jira.on("PUT", "/rest/api/2/issue/10002", r -> {
      summary.set(JSON.readTree(r.getBody().utf8()).at("/fields/summary").asString(summary.get()));
      return TrackerServer.empty(204);
    });
    String target = "/rest/api/2/issue/10002";

    JsonNode fields = api.ok(path + "?connection=" + connection + "&key=PAY-2");
    assertThat(fieldKinds(fields)).containsExactly("summary:text", "priority:select", "assignee:user",
        "labels:labels", "customfield_10070:readonly");
    assertThat(fields.at("/fields/0/text").asString()).isEqualTo("Refunds round half up");

    var stale = Map.of("connection", connection, "key", "PAY-2", "field", "summary", "from", "Refunds",
        "to", "Refunds round half even");
    assertThat(api.sendUnsigned(HttpMethod.POST, path, stale).status()).isEqualTo(401);
    assertThat(api.expect(409, HttpMethod.POST, path, stale).path("type").asString())
        .isEqualTo(Trackers.FIELD_CHANGED);
    var extra = new LinkedHashMap<String, Object>(stale);
    extra.put("address", "10005");
    api.expect(422, HttpMethod.POST, path, extra);
    api.expect(422, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2", "field", "summary",
        "from", "Refunds round half up"));
    api.expect(422, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2", "field", "priority",
        "from", List.of("3"), "to", List.of("9")));
    api.expect(422, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2", "field", "priority",
        "from", List.of("3"), "to", "2"));
    api.expect(422, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2",
        "field", "customfield_10070", "from", "Payments", "to", "Refunds"));
    api.expect(409, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2",
        "field", "customfield_99999", "from", "", "to", "x"));
    api.expect(422, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2", "field", "../summary",
        "from", "", "to", "x"));
    assertThat(api.expect(422, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2",
        "field", "labels", "from", List.of("refunds"), "to", List.of("refunds", "AKIAIOSFODNN7EXAMPLE")))
        .path("detail").asString()).as("a label is refused, never sent half masked").contains("password or key");
    assertThat(jira.to("PUT", target)).isEmpty();

    try (var events = core.bean(EventBus.class).subscribe(OptionalLong.empty())) {
      JsonNode edited = api.expect(200, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2",
          "field", "summary", "from", "Refunds round half up", "to", "Rotate AKIAIOSFODNN7EXAMPLE today"));
      assertThat(edited.path("masked").asInt()).isEqualTo(1);
      assertThat(edited.at("/field/text").asString()).contains("Rotate").doesNotContain("AKIAIOSFODNN7EXAMPLE");
      var first = events.next(Duration.ofSeconds(2)).orElseThrow();
      assertThat(first.type()).isEqualTo("development.issue-changed");
      assertThat(first.data()).isEqualTo(JSON.valueToTree(Map.of("connectionId", connection, "key", "PAY-2",
          "field", "summary")));
    }
    assertThat(jira.to("PUT", target)).singleElement().satisfies(r -> assertThat(r.getBody().utf8())
        .contains("Rotate").doesNotContain("AKIAIOSFODNN7EXAMPLE"));

    JsonNode priority = api.expect(200, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2",
        "field", "priority", "from", List.of("3"), "to", List.of("2")));
    assertThat(priority.path("masked").asInt()).isZero();
    assertThat(JSON.readTree(jira.to("PUT", target).getLast().getBody().utf8()).at("/fields/priority/id").asString())
        .isEqualTo("2");
    int writes = jira.to("PUT", target).size();
    api.expect(200, HttpMethod.POST, path, Map.of("connection", connection, "key", "PAY-2", "field", "summary",
        "from", summary.get(), "to", summary.get()));
    assertThat(jira.to("PUT", target)).as("an unchanged value isn't written").hasSize(writes);

    String github = connectGitHub("team-github").path("id").asString();
    assertThat(api.get(path + "?connection=" + github + "&key=acme/api%231").status()).isEqualTo(422);
    api.expect(204, HttpMethod.DELETE, "/api/development/connections/" + connection, Map.of("reason", "Disconnect"));
    api.expect(404, HttpMethod.POST, path, stale);
  }

  @Test
  void aTextFromTheVisualEditorKeepsItsUntouchedMarkupAndAttachesItsNewPicturesFirst() {
    String connection = connectJira("team-jira").path("id").asString();
    String path = "/api/development/issue/fields";
    jira.json("GET", "/rest/api/2/issue/PAY-2/editmeta", 200, """
        {"fields":{
          "summary":{"required":true,"schema":{"type":"string","system":"summary"},"name":"Summary",
            "operations":["set"]},
          "description":{"schema":{"type":"string","system":"description"},"name":"Description",
            "operations":["set"]}}}
        """);
    var description = new AtomicReference<>("||Step||Result||\n|1|ok|\n\nOld text");
    jira.on("GET", "/rest/api/2/issue/PAY-2", r -> TrackerServer.json(200, """
        {"id":"10002","key":"PAY-2","fields":{"project":{"key":"PAY"},"status":{"name":"Open"},
          "summary":"Refunds","description":%s}}
        """.formatted(JSON.writeValueAsString(description.get()))));
    List<String> attached = new ArrayList<>();
    jira.on("POST", "/rest/api/2/issue/10002/attachments", r -> {
      var name = java.util.regex.Pattern.compile("filename=\"([^\"]+)\"").matcher(r.getBody().utf8());
      while (name.find()) {
        attached.add(name.group(1));
      }
      return TrackerServer.json(200, JSON.writeValueAsString(attached.stream().map(n -> Map.of("filename", n))
          .toList()));
    });
    jira.on("PUT", "/rest/api/2/issue/10002", r -> {
      description.set(JSON.readTree(r.getBody().utf8()).at("/fields/description").asString());
      return TrackerServer.empty(204);
    });
    String table = "{\"type\":\"raw_block\",\"attrs\":{\"wiki\":\"||Step||Result||\\n|1|ok|\"}}";
    String paragraph = """
        {"type":"paragraph","content":[{"type":"text","text":"New *text* "},
          {"type":"screenshot","attrs":{"index":0}},{"type":"text","text":" end"}]},
        {"type":"paragraph","content":[{"type":"text","text":"Key AKIAIOSFODNN7EXAMPLE "},
          {"type":"screenshot","attrs":{"index":1}}]}
        """;
    var request = JSON.createObjectNode();
    request.put("connection", connection).put("key", "PAY-2").put("field", "description")
        .put("from", description.get()).putNull("to");
    request.set("toDoc", JSON.readTree("{\"type\":\"doc\",\"content\":[" + table + "," + paragraph + "]}"));
    request.putArray("images").add(JSON.readTree(image(PNG, "image/png"))).add(JSON.readTree(image(PNG, "image/png")));

    var both = request.deepCopy();
    both.put("to", "Old text");
    api.expect(422, HttpMethod.POST, path, both.toString());
    var summary = request.deepCopy();
    summary.put("field", "summary").put("from", "Refunds");
    api.expect(422, HttpMethod.POST, path, summary.toString());
    var plain = request.deepCopy();
    plain.remove("toDoc");
    assertThat(api.expect(422, HttpMethod.POST, path, plain.toString()).path("detail").asString())
        .contains("formatted text");
    var tooLong = request.deepCopy();
    String half = "{\"type\":\"raw_block\",\"attrs\":{\"wiki\":\"" + "x".repeat(17_000) + "\"}}";
    tooLong.set("toDoc", JSON.readTree("{\"type\":\"doc\",\"content\":[" + half + "," + half + "," + paragraph + "]}"));
    api.expect(422, HttpMethod.POST, path, tooLong.toString());
    var crossing = request.deepCopy();
    crossing.set("toDoc", JSON.readTree("""
        {"type":"doc","content":[
          {"type":"paragraph","content":[{"type":"text","text":"-----BEGIN OPENSSH PRIVATE KEY-----"}]},
          {"type":"paragraph","content":[{"type":"text","text":"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW"}]},
          {"type":"paragraph","content":[{"type":"text","text":"-----END OPENSSH PRIVATE KEY-----"}]}]}
        """));
    crossing.remove("images");
    assertThat(api.expect(422, HttpMethod.POST, path, crossing.toString()).path("detail").asString())
        .as("an issue's formatting isn't flattened to mask a value").contains("runs across paragraphs");
    var stale = request.deepCopy();
    stale.put("from", "Older text");
    assertThat(api.expect(409, HttpMethod.POST, path, stale.toString()).path("type").asString())
        .isEqualTo(Trackers.FIELD_CHANGED);
    assertThat(jira.to("POST", "/rest/api/2/issue/10002/attachments")).as("nothing attached for a refused text")
        .isEmpty();
    assertThat(jira.to("PUT", "/rest/api/2/issue/10002")).isEmpty();

    JsonNode edited = api.expect(200, HttpMethod.POST, path, request.toString());

    assertThat(attached).hasSize(2).allMatch(n -> n.matches("screenshot-\\d{8}-\\d{6}-\\d{3}-[12]\\.png"));
    assertThat(edited.path("masked").asInt()).isEqualTo(1);
    assertThat(edited.path("warnings")).isEmpty();
    assertThat(description.get()).as("the masked paragraph keeps its picture in place")
        .isEqualTo("||Step||Result||\n|1|ok|\n\nNew \\*text\\* !" + attached.get(0) + "|thumbnail! end\n\n"
            + "Key ‹masked› !" + attached.get(1) + "|thumbnail!");
    assertThat(edited.at("/field/text").asString()).isEqualTo(description.get());
  }

  @Test
  void aPictureTheTrackerDidNotConfirmIsLeftOutOfTheTextWithAWarning() {
    String connection = connectJira("team-jira").path("id").asString();
    jira.json("GET", "/rest/api/2/issue/PAY-2/editmeta", 200, """
        {"fields":{"description":{"schema":{"type":"string","system":"description"},"name":"Description",
          "operations":["set"]}}}
        """);
    jira.json("GET", "/rest/api/2/issue/PAY-2", 200, """
        {"id":"10002","key":"PAY-2","fields":{"project":{"key":"PAY"},"status":{"name":"Open"},"description":null}}
        """);
    jira.json("POST", "/rest/api/2/issue/10002/attachments", 200, "[]");
    jira.on("PUT", "/rest/api/2/issue/10002", r -> TrackerServer.empty(204));
    var request = JSON.createObjectNode();
    request.put("connection", connection).put("key", "PAY-2").put("field", "description").putNull("from")
        .putNull("to");
    request.set("toDoc", JSON.readTree("""
        {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Before "},
          {"type":"screenshot","attrs":{"index":0}},{"type":"text","text":" after"}]}]}
        """));
    request.putArray("images").add(JSON.readTree(image(PNG, "image/png")));

    JsonNode edited = api.expect(200, HttpMethod.POST, "/api/development/issue/fields", request.toString());

    assertThat(edited.path("warnings")).singleElement().satisfies(w -> assertThat(w.asString()).contains("attach"));
    assertThat(JSON.readTree(jira.to("PUT", "/rest/api/2/issue/10002").getFirst().getBody().utf8())
        .at("/fields/description").asString()).isEqualTo("Before  after");
  }

  @Test
  void peopleForAPersonFieldComeFromTheIssuesTrackerAndTheSearchIsChecked() {
    String connection = connectJira("team-jira").path("id").asString();
    String path = "/api/development/issue/users?connection=" + connection + "&key=PAY-2&field=assignee";
    jira.json("GET", "/rest/api/2/user/assignable/search", 200,
        "[{\"name\":\"ada\",\"displayName\":\"Ada\"},{\"name\":\"gone\",\"displayName\":\"Gone\",\"active\":false}]");

    JsonNode people = api.ok(path + "&q=ad");

    assertThat(people).hasSize(1);
    assertThat(people.get(0)).isEqualTo(JSON.valueToTree(Map.of("id", "ada", "name", "Ada")));
    assertThat(jira.to("GET", "/rest/api/2/user/assignable/search").getFirst().getUrl().queryParameter("username"))
        .isEqualTo("ad");
    assertThat(api.get(path + "&q=" + "a".repeat(101)).status()).isEqualTo(422);
    assertThat(api.get("/api/development/issue/users?connection=" + connection + "&key=PAY-2&field=..%2Fx")
        .status()).isEqualTo(422);
  }

  @Test
  void githubTracksIntermediateStatusesLocallyAndVerifiesTheIssueBeforeClosingOrReopening() {
    String connection = connectGitHub("team-github").path("id").asString();
    String path = "/api/development/issue/transitions";
    String target = "/api/v3/repos/acme/api/issues/";
    String repo = github.address() + "/api/v3/repos/acme/api";
    github.json("GET", target + "2", 200, JSON.writeValueAsString(Map.of("number", 2, "id", 102, "repository_url", repo,
        "state", "open")));
    var remoteId = new AtomicInteger(103);
    github.on("GET", target + "3", r -> TrackerServer.json(200, JSON.writeValueAsString(Map.of("number", 3,
        "id", remoteId.get(), "repository_url", repo, "state", "closed"))));
    github.json("GET", target + "4", 200, JSON.writeValueAsString(Map.of("number", 4, "repository_url", repo,
        "state", "open", "pull_request", Map.of())));
    github.json("GET", target + "5", 200, JSON.writeValueAsString(Map.of("number", 5, "repository_url", repo)));
    github.json("PATCH", target + "2", 200, """
        {"id":102,"state":"closed","state_reason":"completed"}
        """);
    github.json("PATCH", target + "3", 200, """
        {"id":103,"state":"open","state_reason":"reopened"}
        """);

    assertThat(api.ok(path + "?connection=" + connection + "&key=acme%2Fapi%232").valueStream()
        .map(t -> t.get("status").asString())).containsExactly("In progress", "In Review", "Done");
    Trackers trackers = core.bean(Trackers.class);
    String key = "acme/api#2";
    var progress = Map.of("connection", connection, "key", key, "id", "in-progress", "fromStatus", "Open",
        "toStatus", "In progress");
    api.expect(200, HttpMethod.POST, path, progress);
    assertThat(trackers.issue(connection, key).status()).isEqualTo("In progress");
    api.expect(409, HttpMethod.POST, path, progress);
    String alter = "UPDATE github_issue_workflow SET status = ? WHERE connection_id = ? AND issue_id = ?";
    assertThat(core.jdbc().update(alter, "In Review", connection, 102)).isEqualTo(1);
    assertThatThrownBy(() -> trackers.issue(connection, key)).isInstanceOf(ProblemException.class);
    core.jdbc().update(alter, "In progress", connection, 102);
    var review = trackers.selectStatus(connection, key, "in-review", "In progress", "In Review");
    trackers.applySelectedStatus(connection, key, review);
    assertThat(trackers.issue(connection, key).status()).isEqualTo("In Review");
    assertThat(github.to("PATCH", target)).isEmpty();
    api.expect(200, HttpMethod.POST, path, Map.of("connection", connection, "key", key, "id", "close",
        "fromStatus", "In Review", "toStatus", "Done"));
    var reopen = trackers.selectStatus(connection, "acme/api#3", "reopen", "Done", "Open");
    remoteId.set(999);
    assertThatThrownBy(() -> trackers.applySelectedStatus(connection, "acme/api#3", reopen)).isInstanceOf(ProblemException.class);
    remoteId.set(103);
    trackers.applySelectedStatus(connection, "acme/api#3", reopen);
    for (String invalid : List.of("acme/api#4", "acme/api#5")) {
      assertThatThrownBy(() -> trackers.selectStatus(connection, invalid, "close", "Open", "Done"))
          .isInstanceOf(ProblemException.class);
    }
    assertThat(github.to("PATCH", target)).extracting(r -> JSON.readTree(r.getBody().utf8()).get("state").asString())
        .containsExactly("closed", "open");
  }

  @Test
  void issueReaderGetsCriteriaAndRecentCommentsFromTheSelectedConnection() {
    String id = connectJira("jira").path("id").asString();
    String description = "a".repeat(22_000) + " final acceptance case";
    jira.json("GET", "/rest/api/2/field", 200, """
        [{"id":"customfield_42","name":"Acceptance Criteria"}]
        """);
    jira.json("GET", "/rest/api/2/issue/PAY-1", 200, """
        {"key":"PAY-1","fields":{"summary":"Track refund","project":{"key":"PAY"},"description":"%s",
          "customfield_42":"Send one refund notification.","attachment":[]}}
        """.formatted(description));
    jira.json("GET", "/rest/api/2/issue/PAY-1/comment", 200, """
        {"comments":[{"author":{"displayName":"Ada"},"body":"Retest delayed refunds."}]}
        """);

    JsonNode details = api.ok("/api/development/issue/details?connection=" + id + "&key=PAY-1");

    assertThat(api.ok("/api/development/issue?connection=" + id + "&key=PAY-1").path("description").asString())
        .isEqualTo(description);
    assertThat(core.bean(Trackers.class).runIssue(id, "PAY", "PAY-1").description()).hasSize(20_000);
    assertThat(details.path("acceptanceCriteria").asString()).isEqualTo("Send one refund notification.");
    assertThat(details.path("comments").get(0).path("author").asString()).isEqualTo("Ada");
    assertThat(details.path("comments").get(0).path("body").asString()).isEqualTo("Retest delayed refunds.");
    assertThat(details.path("images")).isEmpty();
    assertThat(details.path("leftOut")).isEmpty();
  }

  @Test
  void anIssueIsReadByAKeyThatIsAQueryParameterAndABadKeyIsRefusedBeforeTheTracker() {
    String id = connectGitHub("gh").path("id").asString();
    github.on("GET", "/api/v3/repos/acme/api/issues/7", r -> TrackerServer.json(200, "{\"number\":7,\"title\":\"t\","
        + "\"state\":\"open\",\"body\":\"b\",\"html_url\":\"https://x.test/7\",\"repository_url\":\"" + github.address()
        + "/api/v3/repos/acme/api\",\"updated_at\":\"2026-12-02T10:00:00Z\"}"));

    assertThat(api.ok("/api/development/issue?connection=" + id + "&key=acme%2Fapi%237").path("key").asString())
        .isEqualTo("acme/api#7");
    int before = github.requests().size();
    assertThat(api.get("/api/development/issue?connection=" + id + "&key=..%2F..%2Fx%231").status()).isGreaterThanOrEqualTo(400);
    assertThat(github.requests()).hasSize(before);
    assertThat(api.get("/api/development/issues?scope=bogus").status()).isEqualTo(422);
  }

  // ── Create ──────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void newTicketReadsCurrentSprintsWithoutReloadingTypesOrAssignees() {
    String id = connectJira("work-jira").path("id").asString();
    String meta = "/api/development/create-meta?connection=" + id + "&scope=PAY";
    String sprints = "/api/development/create-meta/sprints?connection=" + id + "&scope=";
    String types = "/rest/api/2/issue/createmeta/PAY/issuetypes";
    String users = "/rest/api/2/user/assignable/search";
    jira.json("GET", types, 200, "{\"values\":[]}");
    jira.json("GET", users, 200, "[]");
    jira.json("GET", "/rest/api/2/field", 200, """
        [{"id":"customfield_321","schema":{"custom":"com.pyxis.greenhopper.jira:gh-sprint"}}]
        """);
    jira.on("GET", "/rest/agile/1.0/board", r -> TrackerServer.json(200,
        "PAY".equals(r.getUrl().queryParameter("projectKeyOrId")) ? "{\"values\":[{\"id\":7}]}" : "{\"values\":[]}"));
    AtomicInteger sprint = new AtomicInteger(41);
    jira.on("GET", "/rest/agile/1.0/board/7/sprint", r -> TrackerServer.json(200,
        "{\"values\":[{\"id\":" + sprint.get() + ",\"name\":\"Current\",\"state\":\"active\"}]}"));

    assertThat(api.ok(meta + "&includeSprints=false").path("sprints")).isEmpty();
    assertThat(jira.to("GET", "/rest/agile/")).isEmpty();
    assertThat(api.ok(meta).at("/sprints/0/id").asString()).isEqualTo("41");
    assertThat(api.ok(sprints + "ORD")).isEmpty();
    sprint.set(42);
    assertThat(api.ok(sprints + "PAY").at("/0/id").asString()).isEqualTo("42");
    assertThat(api.ok(meta).at("/sprints/0/id").asString()).isEqualTo("42");
    assertThat(jira.to("GET", types)).hasSize(1);
    assertThat(jira.to("GET", users)).hasSize(1);

    int before = jira.requests().size();
    assertThat(api.get(sprints + "PAY%26other").status()).isEqualTo(422);
    assertThat(jira.requests()).hasSize(before);
  }

  private static String image(byte[] bytes, String mime) {
    return "{\"mimeType\":\"" + mime + "\",\"data\":\"" + Base64.getEncoder().encodeToString(bytes) + "\"}";
  }

  private static String create(String connection, String scope, String description, List<String> images) {
    return "{\"connection\":\"" + connection + "\",\"scope\":\"" + scope + "\",\"type\":\"10001\",\"summary\":\"Fails\","
        + "\"description\":\"" + description + "\",\"images\":[" + String.join(",", images) + "]}";
  }

  @Test
  void aSecretInAnIssueIsMaskedBeforeItLeavesAndTheCountIsReported() {
    String id = connectGitHub("gh").path("id").asString();
    github.on("POST", "/api/v3/repos/acme/api/issues", r -> TrackerServer.json(201, "{\"number\":9}"));

    JsonNode made = api.expect(201, HttpMethod.POST, "/api/development/issues",
        create(id, "acme/api", "Key AKIAIOSFODNN7EXAMPLE and ghp_abcdefghijklmnopqrstuvwxyz0123456789", List.of()));

    assertThat(made.path("masked").asInt()).isGreaterThanOrEqualTo(1);
    String sent = github.to("POST", "/api/v3/repos/acme/api/issues").getFirst().getBody().utf8();
    assertThat(sent).doesNotContain("AKIAIOSFODNN7EXAMPLE").doesNotContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  }

  @Test
  void jiraShowsTheFormattedDescriptionThenPutsTheConfirmedUploadAtItsPosition() {
    String id = connectJira("work-jira").path("id").asString();
    jira.json("POST", "/rest/api/2/issue", 201, "{\"key\":\"PAY-9\"}");
    jira.json("POST", "/rest/api/2/issue/PAY-9/attachments", 200, "[{\"filename\":\"screenshot-1.png\"}]");
    jira.on("PUT", "/rest/api/2/issue/PAY-9", r -> TrackerServer.empty(204));
    var request = JSON.createObjectNode();
    request.put("connection", id).put("scope", "PAY").put("type", "10001").put("summary", "Failure")
        .put("description", "Unused fallback");
    request.set("descriptionDoc", JSON.readTree("""
        {"type":"doc","content":[{"type":"paragraph","content":[
          {"type":"text","text":"Before","marks":[{"type":"strong"}]},
          {"type":"screenshot","attrs":{"index":0}},{"type":"text","text":"After"}]}]}
        """));
    request.putArray("images").add(JSON.readTree(image(PNG, "image/png")));

    api.expect(201, HttpMethod.POST, "/api/development/issues", request.toString());

    assertThat(JSON.readTree(jira.to("POST", "/rest/api/2/issue").getFirst().getBody().utf8())
        .at("/fields/description").asString()).isEqualTo("*Before*After");
    assertThat(JSON.readTree(jira.to("PUT", "/rest/api/2/issue/PAY-9").getFirst().getBody().utf8())
        .at("/fields/description").asString()).isEqualTo("*Before*!screenshot-1.png|thumbnail!After");
  }

  @Test
  void githubReceivesMarkdownAndOnlyTheMaskedTextOfTheValidatedDocument() {
    String id = connectGitHub("gh").path("id").asString();
    github.json("POST", "/api/v3/repos/acme/api/issues", 201, "{\"number\":9}");
    var request = JSON.createObjectNode();
    request.put("connection", id).put("scope", "acme/api").put("summary", "Failure")
        .put("description", "Unused fallback");
    request.set("descriptionDoc", JSON.readTree("""
        {"type":"doc","content":[{"type":"paragraph","content":[
          {"type":"text","text":"Test","marks":[{"type":"strong"}]}]},
          {"type":"paragraph","content":[{"type":"text","text":"AKIAIOSF"},
            {"type":"text","text":"ODNN7EXAMPLE","marks":[{"type":"em"}]}]}]}
        """));

    JsonNode result = api.expect(201, HttpMethod.POST, "/api/development/issues", request.toString());

    assertThat(result.path("masked").asInt()).isEqualTo(1);
    assertThat(JSON.readTree(github.to("POST", "/api/v3/repos/acme/api/issues").getFirst().getBody().utf8())
        .path("body").asString()).isEqualTo("**Test**\n\n‹masked›");
    request.set("descriptionDoc", JSON.readTree("{\"type\":\"html\",\"text\":\"unsupported\"}"));
    api.expect(422, HttpMethod.POST, "/api/development/issues", request.toString());
    assertThat(github.to("POST", "/api/v3/repos/acme/api/issues")).hasSize(1);
  }

  @Test
  void picturesFollowTheRulesOfTheTrackerAndOfTheCore() {
    String gh = connectGitHub("gh").path("id").asString();
    String jr = connectJira("work-jira").path("id").asString();
    jira.on("POST", "/rest/api/2/issue", r -> TrackerServer.json(201, "{\"key\":\"PAY-9\"}"));
    jira.on("PUT", "/rest/api/2/issue/PAY-9", r -> TrackerServer.empty(204));

    assertThat(api.send(HttpMethod.POST, "/api/development/issues", create(gh, "acme/api", "d",
        List.of(image(PNG, "image/png")))).status()).as("GitHub takes no pictures").isEqualTo(422);
    List<String> six = new ArrayList<>();
    for (int i = 0; i < 6; i++) {
      six.add(image(PNG, "image/png"));
    }
    assertThat(api.send(HttpMethod.POST, "/api/development/issues", create(jr, "PAY", "d", six)).status()).isEqualTo(422);
    byte[] big = new byte[5 * 1024 * 1024 + 1];
    System.arraycopy(PNG, 0, big, 0, PNG.length);
    assertThat(api.send(HttpMethod.POST, "/api/development/issues", create(jr, "PAY", "d",
        List.of(image(big, "image/png")))).status()).as("one over 5 MiB").isEqualTo(422);
    byte[] four = new byte[4 * 1024 * 1024];
    System.arraycopy(PNG, 0, four, 0, PNG.length);
    assertThat(api.send(HttpMethod.POST, "/api/development/issues", create(jr, "PAY", "d",
        List.of(image(four, "image/png"), image(four, "image/png"), image(four, "image/png"), image(four, "image/png"))))
        .status()).as("over 15 MiB in all").isEqualTo(422);
    assertThat(api.send(HttpMethod.POST, "/api/development/issues", create(jr, "PAY", "d",
        List.of("{\"mimeType\":\"image/png\",\"data\":\"!!not base64!!\"}"))).status()).isEqualTo(422);
    assertThat(api.send(HttpMethod.POST, "/api/development/issues", create(jr, "PAY", "d",
        List.of(image("<svg/>".getBytes(), "image/svg+xml")))).status()).isEqualTo(422);
    assertThat(api.send(HttpMethod.POST, "/api/development/issues", create(jr, "PAY", "d",
        List.of(image(PNG, "image/jpeg")))).status()).as("the bytes are a PNG").isEqualTo(422);
    assertThat(jira.to("POST", "/rest/api/2/issue")).as("nothing reached the ticket system").isEmpty();
    assertThat(github.to("POST", "/api/v3/repos/acme/api/issues")).isEmpty();
  }

  @Test
  void anOversizedBodyIsRefusedByItsLength() {
    String body = "{\"connection\":\"x\",\"summary\":\"" + "a".repeat(23 * 1024 * 1024) + "\"}";

    assertThat(api.send(HttpMethod.POST, "/api/development/issues", body).status()).isEqualTo(413);
  }

  // ── Search and leaks ────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void theSearchOffersTheNewPagesAndTheNewTicketAction() {
    JsonNode found = api.ok("/api/search?q=tasks");
    JsonNode actions = api.ok("/api/search?q=new%20ticket");

    assertThat(found.toString()).contains("/tasks");
    assertThat(api.ok("/api/search?q=ticket%20system").toString()).contains("/tasks/trackers");
    assertThat(api.ok("/api/search?q=trackers").toString()).as("the former name still finds it")
        .contains("/tasks/trackers");
    assertThat(api.ok("/api/search?q=agents").toString()).as("their accounts are on the AI apps page")
        .contains("/clients");
    assertThat(actions.toString()).contains("New ticket");
    assertThat(api.ok("/api/search?q=new%20issue").toString()).contains("New ticket");
  }

  @Test
  void noTokenAppearsInAnyAnswerLogOrStoredText() {
    connectJira("work-jira");
    connectGitHub("gh");
    api.get("/api/development/issues");

    for (AdminMvc.Answer a : api.answers()) {
      assertThat(a.body()).as(a.method() + " " + a.target()).doesNotContain(JIRA_TOKEN).doesNotContain(GITHUB_TOKEN);
      assertThat(AdminMvc.secretLookingValues(a.json())).as(a.target()).isEmpty();
    }
    for (ILoggingEvent e : List.copyOf(logs.list)) {
      assertThat(e.getFormattedMessage()).doesNotContain(JIRA_TOKEN).doesNotContain(GITHUB_TOKEN);
    }
    assertThat(sql("select details from setup_change where details is not null")).doesNotContain(JIRA_TOKEN)
        .doesNotContain(GITHUB_TOKEN);
  }
}
