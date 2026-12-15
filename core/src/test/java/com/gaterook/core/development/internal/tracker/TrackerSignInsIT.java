package com.gaterook.core.development.internal.tracker;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.gaterook.connector.api.SecretResolver;
import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.SignInView;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.development.Trackers;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.LoopbackCallback;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.Taint;
import com.gaterook.core.secrets.ScopedSecretResolver;
import com.gaterook.core.secrets.SecretService;
import com.gaterook.testfixtures.TestCore;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Base64;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalLong;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import java.util.stream.Collectors;
import mockwebserver3.MockResponse;
import mockwebserver3.RecordedRequest;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpMethod;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Signing in to trackers in the browser end to end, against fakes on this computer of GateRook's sign-in service, of
 * Atlassian's API and of GitHub's: the browser's redirect reaches the core's loopback listener, the code goes to the
 * service with its redirect (and GitHub's PKCE verifier), Jira sites are listed and chosen, calls go to the provider's
 * API with the token, renewals rotate Atlassian's refresh token once per connection, and refusals, an unreachable
 * service, tampering and stale sign-ins read as what to do. No code, state, verifier or token reaches an answer of
 * the API, an event, a log line or a Setup change.
 */
class TrackerSignInsIT {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final String SITE_ONE = "5d3b2a7c-1e4f-4a8b-9c6d-0e1f2a3b4c5d";
  private static final String SITE_TWO = "8e7d6c5b-4a39-4281-9f0e-1d2c3b4a5968";
  private static final String ATLASSIAN_ACCOUNT = "5b10ac8d82e05b22cc7d4ef5";
  private static final String GITHUB_LOGIN = "ada-dev";
  private static final String DC_TOKEN = "dc-pat-0a1b2c3d4e5f6a7b";
  private static final String CLOUD_EMAIL = "ada@example.test";
  private static final String CLOUD_TOKEN = "cloud-api-token-7f3e9a1b2c4d";
  private static final String ONE = site(SITE_ONE, "https://example-one.atlassian.net", "Example One",
      "read:jira-work", "write:jira-work");
  private static final String TWO = site(SITE_TWO, "https://example-two.atlassian.net", "Example Two",
      "read:jira-work", "write:jira-work");
  private static final String THREE = site("1a2b3c4d-0000-4000-8000-000000000003",
      "https://example-three.atlassian.net", "Example Three", "read:jira-work", "write:jira-work");

  private static TestCore core;
  private static AdminMvc api;
  /** GateRook's sign-in service. */
  private static TrackerServer service;
  /** Atlassian's API: the sites a token reaches, and Jira Cloud under {@code /ex/jira/{cloudId}}. */
  private static TrackerServer atlassian;
  /** GitHub's API. */
  private static TrackerServer github;
  /** A Jira Cloud site connected with an email and an API token, which Jira stops taking once it is revoked. */
  private static TrackerServer cloudSite;
  private static final AtomicBoolean cloudTokenRevoked = new AtomicBoolean();
  private static int atlassianPort;
  private static ListAppender<ILoggingEvent> logs;
  private static Level previous;

  /** What the service answers, by {@code "<provider> <grantType>"}. */
  private static final Map<String, Function<JsonNode, MockResponse>> answers = new ConcurrentHashMap<>();
  /** Access token → the account it belongs to; a token not here is refused (401). */
  private static final Map<String, String> accounts = new ConcurrentHashMap<>();
  /** Atlassian's refresh tokens that can still be used once → their account. */
  private static final Map<String, String> refreshes = new ConcurrentHashMap<>();
  private static final AtomicReference<String> sites = new AtomicReference<>();
  private static final AtomicReference<String> atlassianAccount = new AtomicReference<>();
  /** How long the tokens of Atlassian's next code last. */
  private static final AtomicLong codeExpiresIn = new AtomicLong();
  /** The PKCE challenge of the GitHub sign-in under way, as its authorization page carried it. */
  private static final AtomicReference<String> challenge = new AtomicReference<>();
  /** The name Jira's {@code /myself} gives the account. */
  private static final AtomicReference<String> displayName = new AtomicReference<>();
  /** The Jira sites whose {@code /myself} fails. */
  private static final Set<String> myselfDown = ConcurrentHashMap.newKeySet();
  private static final AtomicInteger issued = new AtomicInteger();
  /** Every code, state, verifier and token the tests saw: none may show up where a person or a log can read it. */
  private static final Set<String> secrets = ConcurrentHashMap.newKeySet();

  private final HttpClient browser = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
      .connectTimeout(Duration.ofSeconds(5)).build();
  private EventBus.Subscription events;
  private final List<EventBus.GatewayEvent> published = new ArrayList<>();
  private int serviceMark;
  private int atlassianMark;

  @BeforeAll
  static void start() throws IOException {
    service = new TrackerServer();
    atlassian = new TrackerServer();
    github = new TrackerServer();
    try (ServerSocket free = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
      atlassianPort = free.getLocalPort();
    }
    service.on("POST", "/api/v1/oauth/", TrackerSignInsIT::signInService);
    atlassian.on("GET", "/oauth/token/accessible-resources", r -> account(r) == null ? unauthorized()
        : TrackerServer.json(200, sites.get()));
    atlassian.on("GET", "/ex/jira/", TrackerSignInsIT::jira);
    // A Jira Data Center connected with a personal access token, beside the sign-ins.
    atlassian.json("GET", "/rest/api/2/serverInfo", 200, "{\"deploymentType\":\"Server\"}");
    atlassian.on("GET", "/rest/api/2/myself", r -> ("Bearer " + DC_TOKEN).equals(r.getHeaders().get("Authorization"))
        ? TrackerServer.json(200, "{\"key\":\"JIRAUSER1\",\"displayName\":\"Ada\"}") : unauthorized());
    github.on("GET", "/user", r -> account(r) == null ? unauthorized()
        : TrackerServer.json(200, "{\"login\":\"" + account(r) + "\",\"name\":\"Ada\"}"));
    github.on("GET", "/issues", r -> account(r) == null ? unauthorized() : TrackerServer.json(200, "[]"));
    cloudSite = new TrackerServer();
    cloudSite.json("GET", "/rest/api/2/serverInfo", 200, "{\"deploymentType\":\"Cloud\"}");
    cloudSite.on("GET", "/rest/api/2/", r -> cloudToken(r) ? TrackerServer.json(404, "{\"errorMessages\":[\"Not here\"]}")
        : anonymous(404, "{\"errorMessages\":[\"Issue does not exist or you do not have permission to see it.\"]}"));
    cloudSite.on("GET", "/rest/api/2/myself", r -> cloudToken(r) ? TrackerServer.json(200, "{\"accountId\":\""
        + ATLASSIAN_ACCOUNT + "\",\"displayName\":\"Ada\"}")
        : anonymous(401, "{\"errorMessages\":[\"Client must be authenticated to access this resource.\"]}"));
    cloudSite.on("GET", "/rest/api/2/field", r -> cloudToken(r) ? TrackerServer.json(200, "[]") : anonymous(200, "[]"));
    cloudSite.on("GET", "/rest/api/2/status", r -> cloudToken(r) ? TrackerServer.json(200, "[]") : anonymous(200, "[]"));
    // Jira answers a token it doesn't take as it answers someone signed out: an empty list, with a success.
    cloudSite.on("GET", "/rest/api/2/search/jql", r -> cloudToken(r)
        ? TrackerServer.json(200, "{\"issues\":[{\"key\":\"PAY-1\",\"fields\":{\"summary\":\"First\",\"status\":"
            + "{\"name\":\"Open\"},\"updated\":\"2026-12-02T09:15:30.000+0000\"}}],\"isLast\":true}")
        : anonymous(200, "{\"issues\":[],\"isLast\":true}"));
    core = TestCore.start("tracker-sign-ins", "--gateway.development.sign-in.url=" + service.address(),
        "--gateway.development.atlassian.api-url=" + atlassian.address(),
        "--gateway.development.github.api-url=" + github.address(),
        "--gateway.development.atlassian.callback-port=" + atlassianPort);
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
    service.close();
    atlassian.close();
    github.close();
    cloudSite.close();
  }

  @BeforeEach
  void reset() {
    for (String id : core.jdbc().queryForList("select id from tracker_connection", String.class)) {
      api.send(HttpMethod.DELETE, "/api/development/connections/" + id, "{\"reason\":\"reset between tests\"}");
    }
    accounts.clear();
    refreshes.clear();
    sites.set("[" + ONE + "]");
    atlassianAccount.set(ATLASSIAN_ACCOUNT);
    codeExpiresIn.set(3600);
    challenge.set(null);
    displayName.set("Ada");
    myselfDown.clear();
    cloudTokenRevoked.set(false);
    answers.clear();
    answers.put("atlassian authorization_code", b -> b.path("redirectUri").asString("")
        .equals("http://localhost:" + atlassianPort + "/callback") && !b.has("codeVerifier")
        ? issue("atl", atlassianAccount.get(), codeExpiresIn.get(), true) : invalidRequest());
    answers.put("atlassian refresh_token", b -> {
      String owner = refreshes.remove(b.path("refreshToken").asString(""));
      return owner == null ? invalidGrant() : issue("atl", owner, 3600L, true);
    });
    answers.put("github authorization_code", b -> {
      String verifier = b.path("codeVerifier").asString("");
      secret(verifier);
      boolean proven = s256(verifier).equals(challenge.get());
      return proven && b.path("redirectUri").asString("").startsWith("http://127.0.0.1:")
          ? issue("gho", GITHUB_LOGIN, null, false) : invalidGrant();
    });
    serviceMark = service.requests().size();
    atlassianMark = atlassian.requests().size();
    events = core.bean(EventBus.class).subscribe(OptionalLong.empty());
  }

  @AfterEach
  void nothingSecretShowsUp() throws Exception {
    List<EventBus.GatewayEvent> seen = published();
    events.close();
    List<String> known = secrets.stream().toList();
    for (AdminMvc.Answer a : api.answers()) {
      // The authorization page goes to Electron main alone, which opens it in the browser.
      if (a.target().startsWith("/internal/development-sign-ins/")) {
        continue;
      }
      String body = String.valueOf(a.body());
      for (String s : known) {
        assertThat(body).as(a.method() + " " + a.target()).doesNotContain(s);
      }
      assertThat(AdminMvc.secretLookingValues(a.json())).as(a.target()).isEmpty();
    }
    for (EventBus.GatewayEvent e : seen) {
      for (String s : known) {
        assertThat(e.data().toString()).as(e.type()).doesNotContain(s);
      }
    }
    String logged = List.copyOf(logs.list).stream().map(e -> e.getFormattedMessage() + " " + e.getThrowableProxy())
        .collect(Collectors.joining("\n"));
    String stored = sql("select coalesce(subject,'') || coalesce(change_to,'') || coalesce(change_from,'') || "
        + "coalesce(reason,'') || coalesce(details,'') from setup_change")
        + sql("select name || base_url || settings || coalesce(account_id,'') from tracker_connection");
    for (String s : known) {
      assertThat(logged).as("logs").doesNotContain(s);
      assertThat(stored).as("setup changes and connections").doesNotContain(s);
    }
  }

  // ── Fakes ───────────────────────────────────────────────────────────────────────────────────────────────────

  private static MockResponse signInService(RecordedRequest r) {
    List<String> segments = r.getUrl().pathSegments();
    JsonNode body = JSON.readTree(r.getBody().utf8());
    Function<JsonNode, MockResponse> answer = segments.size() == 5 && segments.get(4).equals("token")
        ? answers.get(segments.get(3) + " " + body.path("grantType").asString("")) : null;
    return answer != null ? answer.apply(body) : invalidRequest();
  }

  /** New tokens, as the service hands them over, known to the fake providers from now on. */
  private static MockResponse issue(String prefix, String owner, Long expiresIn, boolean refreshable) {
    int n = issued.incrementAndGet();
    String access = prefix + "-access-" + n + "-c41f8e";
    String refresh = refreshable ? prefix + "-refresh-" + n + "-9b2d7a" : null;
    accounts.put(access, owner);
    secret(access);
    ObjectNode o = JSON.createObjectNode().put("accessToken", access).put("tokenType", "Bearer");
    if (refresh == null) {
      o.putNull("refreshToken");
    } else {
      refreshes.put(refresh, owner);
      secret(refresh);
      o.put("refreshToken", refresh);
    }
    if (expiresIn == null) {
      o.putNull("expiresIn");
    } else {
      o.put("expiresIn", expiresIn);
    }
    o.putNull("scope");
    return TrackerServer.json(200, o.toString());
  }

  private static MockResponse invalidGrant() {
    return TrackerServer.json(400, "{\"error\":\"invalid_grant\",\"message\":\"The provider refused it.\"}");
  }

  private static MockResponse invalidRequest() {
    return TrackerServer.json(400, "{\"error\":\"invalid_request\",\"message\":\"Not a request the service takes.\"}");
  }

  private static MockResponse unavailable() {
    return new MockResponse.Builder().code(503).addHeader("Retry-After", "1").addHeader("Content-Type",
        "application/json").body("{\"error\":\"unavailable\",\"message\":\"Try again later.\"}").build();
  }

  /** A page in front of the service, as it answers a call it turned away: never the service's JSON. */
  private static MockResponse page(int status) {
    return new MockResponse.Builder().code(status).addHeader("Content-Type", "text/html")
        .body("<html><body><h1>" + status + "</h1><p>front-page-4e1b</p></body></html>").build();
  }

  private static MockResponse unauthorized() {
    return TrackerServer.json(401, "{\"message\":\"Unauthorized\"}");
  }

  private static MockResponse jira(RecordedRequest r) {
    String owner = account(r);
    if (owner == null) {
      return unauthorized();
    }
    String path = r.getUrl().encodedPath();
    if (path.endsWith("/rest/api/2/myself")) {
      return myselfDown.stream().anyMatch(id -> path.startsWith("/ex/jira/" + id + "/"))
          ? TrackerServer.json(503, "{\"errorMessages\":[\"Down\"]}")
          : TrackerServer.json(200, JSON.createObjectNode().put("accountId", owner)
              .put("displayName", displayName.get()).toString());
    }
    if (path.endsWith("/rest/api/2/search/jql")) {
      return TrackerServer.json(200, "{\"issues\":[{\"key\":\"PAY-1\",\"fields\":{\"summary\":\"First\",\"status\":"
          + "{\"name\":\"Open\"},\"updated\":\"2026-12-02T09:15:30.000+0000\"}}],\"isLast\":true}");
    }
    return TrackerServer.json(404, "{\"errorMessages\":[\"Not here\"]}");
  }

  /** The cloud site's token, as long as it isn't revoked. */
  private static boolean cloudToken(RecordedRequest r) {
    String basic = "Basic " + Base64.getEncoder().encodeToString((CLOUD_EMAIL + ":" + CLOUD_TOKEN)
        .getBytes(StandardCharsets.UTF_8));
    return !cloudTokenRevoked.get() && basic.equals(r.getHeaders().get("Authorization"));
  }

  /** Jira's answer to a token it didn't take: as to someone who isn't signed in, saying so in a header. */
  private static MockResponse anonymous(int status, String body) {
    return new MockResponse.Builder().code(status).addHeader("Content-Type", "application/json")
        .addHeader("X-Seraph-LoginReason", "AUTHENTICATED_FAILED").body(body).build();
  }

  private static String account(RecordedRequest r) {
    String auth = r.getHeaders().get("Authorization");
    return auth != null && auth.startsWith("Bearer ") ? accounts.get(auth.substring("Bearer ".length())) : null;
  }

  private static String site(String id, String url, String name, String... scopes) {
    ObjectNode n = JSON.createObjectNode().put("id", id).put("url", url).put("name", name)
        .put("avatarUrl", "https://example.test/avatar.png");
    ArrayNode list = n.putArray("scopes");
    for (String s : scopes) {
      list.add(s);
    }
    return n.toString();
  }

  private static void secret(String value) {
    if (value != null && value.length() >= 8) {
      secrets.add(value);
    }
  }

  private static String s256(String verifier) {
    try {
      return Base64.getUrlEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256")
          .digest(verifier.getBytes(StandardCharsets.US_ASCII)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  // ── Steps ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** A sign-in under way and the page Electron main would open for it. */
  private record Started(String flowId, String url, Map<String, String> query) {
    String redirect() {
      return query.get("redirect_uri");
    }

    String state() {
      return query.get("state");
    }
  }

  private static Started start(String kind) {
    return opened(api.expect(201, HttpMethod.POST, "/api/development/connections/sign-in",
        "{\"kind\":\"" + kind + "\"}"));
  }

  private static Started again(String connectionId) {
    return opened(api.expect(201, HttpMethod.POST, "/api/development/connections/" + connectionId + "/sign-in", null));
  }

  private static Started opened(JsonNode view) {
    assertThat(view.path("state").asString()).as(view.toString()).isEqualTo("waiting");
    assertThat(view.has("url")).isFalse();
    assertThat(view.path("accountName").isNull()).as("nobody is signed in yet").isTrue();
    String flowId = view.path("flowId").asString();
    String url = api.ok("/internal/development-sign-ins/" + flowId + "/authorization").path("url").asString();
    Map<String, String> query = LoopbackCallback.query(URI.create(url).getRawQuery());
    secret(query.get("state"));
    challenge.set(query.get("code_challenge"));
    return new Started(flowId, url, query);
  }

  /** The browser coming back to the sign-in's redirect with {@code query}. */
  private HttpResponse<String> back(Started s, String query) throws IOException, InterruptedException {
    return browser.send(HttpRequest.newBuilder(URI.create(s.redirect() + "?" + query)).timeout(Duration.ofSeconds(30))
        .GET().build(), HttpResponse.BodyHandlers.ofString());
  }

  /** The person allowed GateRook: the provider sends the browser back with a code. */
  private HttpResponse<String> allow(Started s, String code) throws IOException, InterruptedException {
    secret(code);
    return back(s, "code=" + code + "&state=" + s.state());
  }

  private static JsonNode view(Started s) {
    return api.ok("/api/development/sign-ins/" + s.flowId());
  }

  /** A new connection made by signing in. */
  private JsonNode connect(String kind, String code) throws Exception {
    Started s = start(kind);
    HttpResponse<String> page = allow(s, code);
    assertThat(page.statusCode()).as(page.body()).isEqualTo(200);
    JsonNode v = view(s);
    assertThat(v.path("state").asString()).as(v.toString()).isEqualTo("done");
    return v.path("connection");
  }

  /** The tokens stored for a connection, as GateRook keeps them encrypted. */
  private static JsonNode stored(String id) throws Exception {
    try (ScopedSecretResolver resolver = core.bean(SecretService.class).resolver(TrackerConnections.owner(id),
        Set.of(SignInTokens.FIELD), new Taint()); SecretResolver.Secret secret = resolver.secret(SignInTokens.FIELD)) {
      return JSON.readTree(new String(secret.chars()));
    }
  }

  private static String state(String id) {
    for (JsonNode c : api.ok("/api/development/connections")) {
      if (c.path("id").asString().equals(id)) {
        return c.path("state").asString();
      }
    }
    throw new AssertionError("no connection " + id);
  }

  private static AdminMvc.Answer issues(String id) {
    return api.get("/api/development/issues?connection=" + id);
  }

  private static List<RecordedRequest> since(TrackerServer server, int mark, String pathPrefix) {
    List<RecordedRequest> all = server.requests();
    return all.subList(Math.min(mark, all.size()), all.size()).stream()
        .filter(r -> r.getUrl().encodedPath().startsWith(pathPrefix)).toList();
  }

  private List<RecordedRequest> exchanges() {
    return since(service, serviceMark, "/api/v1/oauth/");
  }

  private List<RecordedRequest> searches(String cloudId) {
    return since(atlassian, atlassianMark, "/ex/jira/" + cloudId + "/rest/api/2/search/jql");
  }

  private List<EventBus.GatewayEvent> published() throws InterruptedException {
    for (Optional<EventBus.GatewayEvent> e = events.next(Duration.ofMillis(200)); e.isPresent();
        e = events.next(Duration.ofMillis(200))) {
      published.add(e.get());
    }
    return published;
  }

  /** What the person reads when the sign-in service, or the provider behind it, can't take a call now. */
  private static String busy() {
    return URI.create(service.address()).getHost() + " is busy. Try again in a minute, or connect with an API token.";
  }

  /** What the person reads when the sign-in service can't be reached, named by its host. */
  private static String unreachable() {
    return "Couldn't reach GateRook's sign-in service at " + URI.create(service.address()).getHost() + ". Try again "
        + "in a moment, or connect with an API token.";
  }

  private static String sql(String q, Object... args) {
    return String.join("|", core.jdbc().queryForList(q, String.class, args));
  }

  private static void await(CountDownLatch latch) {
    try {
      assertThat(latch.await(30, TimeUnit.SECONDS)).isTrue();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
  }

  private static void sleep(long millis) {
    try {
      Thread.sleep(millis);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
  }

  // ── Signing in ──────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void atlassianConnectsTheOnlySiteAndItsCallsGoToAtlassiansApiForThatSite() throws Exception {
    Started s = start("jira");

    assertThat(s.url()).startsWith("https://auth.atlassian.com/authorize?");
    assertThat(s.query()).containsEntry("client_id", OAuthApps.ATLASSIAN_CLIENT_ID)
        .containsEntry("redirect_uri", "http://localhost:" + atlassianPort + "/callback")
        .containsEntry("scope", "read:jira-work write:jira-work read:jira-user read:sprint:jira-software "
            + "read:board-scope:jira-software read:project:jira offline_access")
        .containsEntry("audience", "api.atlassian.com").containsEntry("response_type", "code")
        .containsEntry("prompt", "consent").doesNotContainKeys("code_challenge", "client_secret");
    assertThat(s.state()).matches("[A-Za-z0-9_-]{43}");

    HttpResponse<String> page = allow(s, "atl-code-only-site");

    assertThat(page.statusCode()).isEqualTo(200);
    assertThat(page.body()).contains("Connected");
    assertThat(page.headers().firstValue("Referrer-Policy")).contains("no-referrer");
    JsonNode made = view(s).path("connection");
    String id = made.path("id").asString();
    assertThat(made.path("kind").asString()).isEqualTo("jira");
    assertThat(made.path("auth").asString()).isEqualTo("oauth");
    assertThat(made.path("deployment").asString()).isEqualTo("cloud");
    assertThat(made.path("baseUrl").asString()).isEqualTo("https://example-one.atlassian.net");
    assertThat(made.path("name").asString()).isEqualTo("jira-example-one");
    assertThat(made.path("accountName").asString()).isEqualTo("Ada");
    assertThat(view(s).path("accountName").asString()).isEqualTo("Ada");
    assertThat(made.path("state").asString()).isEqualTo("connected");
    assertThat(made.path("settings").size()).isZero();
    assertThat(exchanges()).hasSize(1);
    assertThat(exchanges().getFirst().getUrl().encodedPath()).isEqualTo("/api/v1/oauth/atlassian/token");
    assertThat(JSON.readTree(exchanges().getFirst().getBody().utf8()).toString())
        .isEqualTo("{\"grantType\":\"authorization_code\",\"code\":\"atl-code-only-site\",\"redirectUri\":"
            + "\"http://localhost:" + atlassianPort + "/callback\"}");
    assertThat(since(atlassian, atlassianMark, "/ex/jira/" + SITE_ONE + "/rest/api/2/myself")).hasSize(1);

    JsonNode issues = api.ok("/api/development/issues?connection=" + id);

    assertThat(issues.path("items").get(0).path("url").asString())
        .isEqualTo("https://example-one.atlassian.net/browse/PAY-1");
    assertThat(searches(SITE_ONE)).singleElement().satisfies(r -> assertThat(r.getHeaders().get("Authorization"))
        .isEqualTo("Bearer " + stored(id).path("access").asString()));
    assertThat(sql("select subject from setup_change where subject like 'Ticket system jira-example-one%'"))
        .contains("connected");
    assertThat(published()).filteredOn(e -> e.type().equals("development.sign-in")).last().satisfies(e -> {
      assertThat(e.data().path("flowId").asString()).isEqualTo(s.flowId());
      assertThat(e.data().path("state").asString()).isEqualTo("done");
      assertThat(e.data().size()).isEqualTo(2);
    });
    for (JsonNode kind : api.ok("/api/development/trackers")) {
      assertThat(kind.path("connectForm").path("signIn").path("available").asBoolean()).as(kind.toString()).isTrue();
    }
  }

  @Test
  void gitHubProvesTheCodeWithPkceThroughTheService() throws Exception {
    Started s = start("github");

    assertThat(s.url()).startsWith("https://github.com/login/oauth/authorize?");
    assertThat(s.query()).containsEntry("client_id", OAuthApps.GITHUB_CLIENT_ID)
        .containsEntry("scope", "repo read:user").containsEntry("code_challenge_method", "S256")
        .doesNotContainKeys("client_secret");
    assertThat(s.redirect()).matches("http://127\\.0\\.0\\.1:\\d+/callback");

    assertThat(allow(s, "gh-code-pkce-1").statusCode()).isEqualTo(200);

    JsonNode sent = JSON.readTree(exchanges().getFirst().getBody().utf8());
    assertThat(exchanges().getFirst().getUrl().encodedPath()).isEqualTo("/api/v1/oauth/github/token");
    assertThat(sent.path("redirectUri").asString()).isEqualTo(s.redirect());
    assertThat(sent.path("codeVerifier").asString()).matches("[A-Za-z0-9._~-]{43,128}");
    assertThat(s256(sent.path("codeVerifier").asString())).isEqualTo(s.query().get("code_challenge"));
    JsonNode made = view(s).path("connection");
    assertThat(made.path("name").asString()).isEqualTo("github-ada-dev");
    assertThat(view(s).path("accountName").asString()).isEqualTo("Ada");
    assertThat(made.path("auth").asString()).isEqualTo("oauth");
    assertThat(made.path("baseUrl").asString()).isEqualTo(github.address());
    String id = made.path("id").asString();
    api.ok("/api/development/issues?connection=" + id);
    assertThat(github.to("GET", "/issues").getLast().getHeaders().get("Authorization"))
        .isEqualTo("Bearer " + stored(id).path("access").asString());
    assertThat(stored(id).has("refresh")).isFalse();
    assertThat(stored(id).has("expiresAt")).isFalse();
  }

  @Test
  void severalSitesWaitForTheChoiceAndOnlyAListedOneConnects() throws Exception {
    sites.set("[" + ONE + "," + TWO + "," + site("0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
        "https://wiki-only.atlassian.net", "Wiki", "read:confluence-content.all") + "," + site("../admin",
        "https://odd.atlassian.net", "Odd", "read:jira-work") + "," + ONE + "]");
    Started s = start("jira");

    HttpResponse<String> page = allow(s, "atl-code-several");

    assertThat(page.statusCode()).isEqualTo(200);
    assertThat(page.body()).contains("Choose a site");
    JsonNode waiting = view(s);
    assertThat(waiting.path("state").asString()).isEqualTo("choose-site");
    assertThat(waiting.path("sites")).extracting(n -> n.path("cloudId").asString())
        .containsExactly(SITE_ONE, SITE_TWO);
    assertThat(waiting.path("sites").get(1).path("name").asString()).isEqualTo("Example Two");
    // Who signed in, before a site is chosen: Atlassian's own profile needs a scope GateRook doesn't ask for, so the
    // first site listed says.
    assertThat(waiting.path("accountName").asString()).isEqualTo("Ada");
    assertThat(sql("select id from tracker_connection")).isEmpty();
    api.expect(409, HttpMethod.GET, "/internal/development-sign-ins/" + s.flowId() + "/authorization", null);
    api.expect(422, HttpMethod.POST, "/api/development/sign-ins/" + s.flowId() + "/site",
        "{\"cloudId\":\"0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0\"}");

    JsonNode done = api.expect(200, HttpMethod.POST, "/api/development/sign-ins/" + s.flowId() + "/site",
        "{\"cloudId\":\"" + SITE_TWO + "\"}");

    assertThat(done.path("state").asString()).isEqualTo("done");
    assertThat(done.path("connection").path("baseUrl").asString()).isEqualTo("https://example-two.atlassian.net");
    assertThat(done.path("accountName").asString()).isEqualTo("Ada");
    assertThat(since(atlassian, atlassianMark, "/ex/jira/" + SITE_TWO + "/rest/api/2/myself")).hasSize(1);
    // Of the site not chosen, only who the account is was asked.
    assertThat(since(atlassian, atlassianMark, "/ex/jira/" + SITE_ONE)).extracting(r -> r.getUrl().encodedPath())
        .containsExactly("/ex/jira/" + SITE_ONE + "/rest/api/2/myself");
    api.expect(409, HttpMethod.POST, "/api/development/sign-ins/" + s.flowId() + "/site",
        "{\"cloudId\":\"" + SITE_ONE + "\"}");
    assertThat(exchanges()).hasSize(1);
  }

  @Test
  void aNameThatCanNotBeReadOrIsAnEmailAddressIsNotShownAndTheSignInGoesOn() throws Exception {
    sites.set("[" + ONE + "," + TWO + "]");
    myselfDown.add(SITE_ONE);
    Started s = start("jira");

    assertThat(allow(s, "atl-code-unnamed").statusCode()).isEqualTo(200);

    JsonNode waiting = view(s);
    assertThat(waiting.path("state").asString()).isEqualTo("choose-site");
    assertThat(waiting.path("accountName").isNull()).isTrue();

    displayName.set("ada@example.test");
    JsonNode done = api.expect(200, HttpMethod.POST, "/api/development/sign-ins/" + s.flowId() + "/site",
        "{\"cloudId\":\"" + SITE_TWO + "\"}");

    assertThat(done.path("state").asString()).isEqualTo("done");
    assertThat(done.path("accountName").isNull()).isTrue();
  }

  @Test
  void anAccountThatAllowedNoSiteConnectsNothing() throws Exception {
    sites.set("[]");
    Started s = start("jira");

    assertThat(allow(s, "atl-code-no-site").statusCode()).isEqualTo(400);

    JsonNode v = view(s);
    assertThat(v.path("state").asString()).isEqualTo("failed");
    assertThat(v.path("error").asString()).contains("no Jira Cloud site").contains("API token");
    assertThat(v.path("accountName").isNull()).isTrue();
    assertThat(sql("select id from tracker_connection")).isEmpty();
    assertThat(sql("select id from secret where owner_kind = 'tracker'")).isEmpty();
  }

  @Test
  void anotherSignInsStateIsTurnedAwayAndACallbackIsUsedOnce() throws Exception {
    Started s = start("jira");

    HttpResponse<String> wrong = back(s, "code=atl-code-forged&state=" + "A".repeat(43));

    assertThat(wrong.statusCode()).isEqualTo(400);
    assertThat(wrong.body()).contains("Not this sign-in");
    assertThat(view(s).path("state").asString()).isEqualTo("waiting");
    assertThat(exchanges()).isEmpty();
    assertThat(allow(s, "atl-code-right").statusCode()).isEqualTo(200);
    assertThat(view(s).path("state").asString()).isEqualTo("done");
    assertThatThrownBy(() -> allow(s, "atl-code-right")).as("the listener closed").isInstanceOf(IOException.class);
    assertThat(exchanges()).hasSize(1);
  }

  @Test
  void aCancelledSignInTakesNoCallbackAndANewOneCancelsTheOneUnderWay() throws Exception {
    Started s = start("github");

    api.expect(204, HttpMethod.DELETE, "/api/development/sign-ins/" + s.flowId(), null);

    assertThat(view(s).path("state").asString()).isEqualTo("cancelled");
    api.expect(409, HttpMethod.GET, "/internal/development-sign-ins/" + s.flowId() + "/authorization", null);
    assertThatThrownBy(() -> allow(s, "gh-code-cancelled")).isInstanceOf(IOException.class);
    Started first = start("jira");
    start("github");
    JsonNode superseded = view(first);
    assertThat(superseded.path("state").asString()).isEqualTo("cancelled");
    assertThat(superseded.path("error").asString()).isEqualTo("Another sign-in was started.");
    assertThatThrownBy(() -> allow(first, "atl-code-superseded")).isInstanceOf(IOException.class);
    api.expect(404, HttpMethod.GET, "/api/development/sign-ins/dsi_000000000000", null);
    api.expect(422, HttpMethod.POST, "/api/development/connections/sign-in", "{\"kind\":\"linear\"}");
    api.expect(422, HttpMethod.POST, "/api/development/connections/sign-in",
        "{\"kind\":\"jira\",\"baseUrl\":\"https://example.test\"}");
    assertThat(exchanges()).isEmpty();
  }

  @Test
  void aSignInEndsAfterTenMinutesAndIsForgottenTenMinutesLater() throws Exception {
    MovableClock clock = new MovableClock();
    TrackerSignIns signIns = new TrackerSignIns(core.bean(OAuthApps.class), core.bean(SignInBroker.class),
        core.bean(SignInTokens.class), core.bean(TrackerConnections.class), core.bean(TrackerRegistry.class),
        core.bean(TrackerHttp.class), core.bean(EventBus.class), clock, JSON);
    try {
      SignInView started = signIns.start("github");
      Map<String, String> q = LoopbackCallback.query(URI.create(signIns.authorizationUrl(started.flowId()))
          .getRawQuery());
      secret(q.get("state"));
      Started s = new Started(started.flowId(), "", q);

      clock.advance(Duration.ofMinutes(9));
      assertThat(signIns.view(started.flowId()).state()).isEqualTo("waiting");
      clock.advance(Duration.ofMinutes(2));
      SignInView ended = signIns.view(started.flowId());

      assertThat(ended.state()).isEqualTo("failed");
      assertThat(ended.error()).isEqualTo("The sign-in took too long. Start a new one.");
      assertThatThrownBy(() -> signIns.authorizationUrl(started.flowId())).isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> allow(s, "gh-code-too-late")).isInstanceOf(IOException.class);
      clock.advance(Duration.ofMinutes(11));
      assertThatThrownBy(() -> signIns.view(started.flowId())).isInstanceOfSatisfying(ProblemException.class,
          e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.NOT_FOUND));
    } finally {
      signIns.destroy();
    }
    assertThat(exchanges()).isEmpty();
  }

  @Test
  void theSignInServicesRefusalsReadAsWhatToDoAndStoreNothing() throws Exception {
    String unreachable = unreachable();
    try (TrackerServer elsewhere = new TrackerServer()) {
      elsewhere.json("POST", "/", 200, "{}");
      Map<MockResponse, String> cases = new LinkedHashMap<>();
      cases.put(invalidGrant(), "Sign-in didn't complete. Try again.");
      cases.put(unavailable(), busy());
      cases.put(page(502), busy());
      // Tried three times in all, a second and two more apart.
      cases.put(page(429), busy());
      cases.put(new MockResponse.Builder().code(307).addHeader("Location", elsewhere.address() + "/token").build(),
          unreachable);
      cases.put(invalidRequest(), "GateRook couldn't finish the sign-in. Try again, or connect with an API token.");
      cases.put(page(413), "GateRook couldn't finish the sign-in. Try again, or connect with an API token.");
      int n = 0;
      for (Map.Entry<MockResponse, String> c : cases.entrySet()) {
        answers.put("atlassian authorization_code", b -> c.getKey());
        Started s = start("jira");

        assertThat(allow(s, "atl-code-refused-" + n++).statusCode()).isEqualTo(400);

        JsonNode v = view(s);
        assertThat(v.path("state").asString()).isEqualTo("failed");
        assertThat(v.path("error").asString()).as(c.getKey().toString()).isEqualTo(c.getValue());
      }
      assertThat(elsewhere.requests()).isEmpty();
    }
    Started denied = start("jira");
    assertThat(back(denied, "error=access_denied&state=" + denied.state()).statusCode()).isEqualTo(400);
    assertThat(view(denied).path("error").asString()).isEqualTo("You didn't allow GateRook to connect.");
    assertThat(sql("select id from tracker_connection")).isEmpty();
    assertThat(sql("select id from secret where owner_kind = 'tracker'")).isEmpty();
  }

  @Test
  void atlassiansPortInUseSaysWhatToDo() throws Exception {
    // No sign-in holds the port: a GitHub one cancels any other, and is cancelled itself.
    api.expect(204, HttpMethod.DELETE, "/api/development/sign-ins/" + start("github").flowId(), null);
    try (ServerSocket taken = new ServerSocket()) {
      taken.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), atlassianPort));

      JsonNode refused = api.expect(409, HttpMethod.POST, "/api/development/connections/sign-in",
          "{\"kind\":\"jira\"}");

      assertThat(refused.path("detail").asString()).contains("port " + atlassianPort)
          .contains("connect with an API token");
    }
    assertThat(start("jira").flowId()).startsWith("dsi_");
  }

  // ── Tokens over time ────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void aRenewalRunsOncePerConnectionAndStoresTheRotatingRefreshToken() throws Exception {
    codeExpiresIn.set(60);
    String id = connect("jira", "atl-code-renewal").path("id").asString();
    String firstRefresh = stored(id).path("refresh").asString();
    AtomicInteger renewals = new AtomicInteger();
    Function<JsonNode, MockResponse> rotate = answers.get("atlassian refresh_token");
    answers.put("atlassian refresh_token", b -> {
      renewals.incrementAndGet();
      sleep(400);
      return rotate.apply(b);
    });
    Trackers trackers = core.bean(Trackers.class);

    try (ExecutorService pool = Executors.newFixedThreadPool(2)) {
      List<Future<IssuePage>> calls = pool.invokeAll(List.<Callable<IssuePage>>of(
          () -> trackers.issues(id, true, null, null), () -> trackers.issues(id, true, null, null)));
      for (Future<IssuePage> call : calls) {
        assertThat(call.get().items()).hasSize(1);
      }
    }

    assertThat(renewals).hasValue(1);
    RecordedRequest renewal = exchanges().getLast();
    assertThat(JSON.readTree(renewal.getBody().utf8()).toString())
        .isEqualTo("{\"grantType\":\"refresh_token\",\"refreshToken\":\"" + firstRefresh + "\"}");
    JsonNode now = stored(id);
    assertThat(now.path("refresh").asString()).isNotEqualTo(firstRefresh);
    assertThat(refreshes).containsKey(now.path("refresh").asString());
    assertThat(searches(SITE_ONE)).hasSize(2).allSatisfy(r -> assertThat(r.getHeaders().get("Authorization"))
        .isEqualTo("Bearer " + now.path("access").asString()));
    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(renewals).as("an hour's token isn't renewed").hasValue(1);
  }

  @Test
  void aRefusedRenewalAsksToSignInAgainKeepsTheConnectionAndSigningInAgainRestoresIt() throws Exception {
    codeExpiresIn.set(60);
    JsonNode made = connect("jira", "atl-code-stale");
    String id = made.path("id").asString();
    String name = made.path("name").asString();
    answers.put("atlassian refresh_token", b -> invalidGrant());

    AdminMvc.Answer refused = issues(id);

    assertThat(refused.status()).isEqualTo(422);
    assertThat(refused.json().path("detail").asString())
        .isEqualTo("Atlassian no longer accepts GateRook's sign-in for " + name + ". Sign in again.");
    assertThat(state(id)).isEqualTo("needs-sign-in");
    assertThat(sql("select id from tracker_connection")).isEqualTo(id);
    assertThat(stored(id).path("needsSignIn").asBoolean()).isTrue();
    assertThat(stored(id).has("access")).isFalse();
    assertThat(published()).anySatisfy(e -> {
      assertThat(e.type()).isEqualTo("development.trackers");
      assertThat(e.data().path("connectionId").asString()).isEqualTo(id);
    });
    int tried = exchanges().size();
    assertThat(issues(id).status()).isEqualTo(422);
    assertThat(exchanges()).as("no renewal while it waits for a sign-in").hasSize(tried);

    codeExpiresIn.set(3600);
    Started s = again(id);
    assertThat(allow(s, "atl-code-again").statusCode()).isEqualTo(200);

    assertThat(view(s).path("connection").path("id").asString()).isEqualTo(id);
    assertThat(state(id)).isEqualTo("connected");
    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(sql("select subject from setup_change where subject = ?", "Ticket system " + name + " signed in again"))
        .isNotEmpty();
  }

  @Test
  void whileTheSignInServiceIsUnreachableTheTokenServesAndRenewalsWait() throws Exception {
    codeExpiresIn.set(120);
    String id = connect("jira", "atl-code-unreachable").path("id").asString();
    JsonNode before = stored(id);
    AtomicInteger tries = new AtomicInteger();
    answers.put("atlassian refresh_token", b -> {
      tries.incrementAndGet();
      return unavailable();
    });

    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(tries).hasValue(1);
    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(tries).as("the service asked to wait a second").hasValue(1);
    sleep(1_100);
    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(tries).hasValue(2);

    assertThat(searches(SITE_ONE)).hasSize(3).allSatisfy(r -> assertThat(r.getHeaders().get("Authorization"))
        .isEqualTo("Bearer " + before.path("access").asString()));
    assertThat(stored(id)).isEqualTo(before);
    assertThat(state(id)).isEqualTo("connected");
  }

  @Test
  void aRenewalTurnedAwayAsOneOfTooManyIsTriedTwiceMoreThenWaitsWhileTheTokenServes() throws Exception {
    codeExpiresIn.set(120);
    String id = connect("jira", "atl-code-too-many").path("id").asString();
    JsonNode before = stored(id);
    AtomicInteger tries = new AtomicInteger();
    answers.put("atlassian refresh_token", b -> {
      tries.incrementAndGet();
      return page(429);
    });

    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(tries).as("tried again after a second and after two more").hasValue(3);
    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(tries).as("then GateRook waits on its own before the next renewal").hasValue(3);

    assertThat(searches(SITE_ONE)).hasSize(2).allSatisfy(r -> assertThat(r.getHeaders().get("Authorization"))
        .isEqualTo("Bearer " + before.path("access").asString()));
    assertThat(stored(id)).isEqualTo(before);
    assertThat(state(id)).isEqualTo("connected");
    assertThat(List.copyOf(logs.list)).extracting(ILoggingEvent::getFormattedMessage)
        .noneMatch(m -> m.contains("front-page-4e1b"));
  }

  @Test
  void anEndedTokenWithTheSignInServiceBusySaysSoAndKeepsTheConnection() throws Exception {
    codeExpiresIn.set(1);
    String id = connect("jira", "atl-code-ended").path("id").asString();
    JsonNode before = stored(id);
    Function<JsonNode, MockResponse> rotate = answers.get("atlassian refresh_token");
    answers.put("atlassian refresh_token", b -> unavailable());
    sleep(1_100);

    AdminMvc.Answer failed = issues(id);

    assertThat(failed.status()).isEqualTo(409);
    assertThat(failed.json().path("detail").asString()).isEqualTo(busy());
    assertThat(state(id)).isEqualTo("connected");
    assertThat(stored(id)).isEqualTo(before);
    assertThat(searches(SITE_ONE)).isEmpty();

    answers.put("atlassian refresh_token", rotate);
    sleep(1_100);
    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(stored(id).path("refresh").asString()).isNotEqualTo(before.path("refresh").asString());
  }

  @Test
  void aRenewalThatEndsAfterADisconnectStoresNothing() throws Exception {
    codeExpiresIn.set(60);
    String id = connect("jira", "atl-code-disconnected").path("id").asString();
    CountDownLatch renewing = new CountDownLatch(1);
    CountDownLatch disconnected = new CountDownLatch(1);
    Function<JsonNode, MockResponse> rotate = answers.get("atlassian refresh_token");
    answers.put("atlassian refresh_token", b -> {
      renewing.countDown();
      await(disconnected);
      return rotate.apply(b);
    });
    Trackers trackers = core.bean(Trackers.class);

    try (ExecutorService pool = Executors.newSingleThreadExecutor()) {
      Future<IssuePage> call = pool.submit(() -> trackers.issues(id, true, null, null));
      await(renewing);
      api.expect(204, HttpMethod.DELETE, "/api/development/connections/" + id, "{\"reason\":\"done with it\"}");
      disconnected.countDown();
      try {
        call.get(30, TimeUnit.SECONDS);
      } catch (ExecutionException e) {
        // The call may end either way: what matters is what stays stored.
      }
    }

    assertThat(sql("select id from tracker_connection")).isEmpty();
    assertThat(sql("select id from secret where owner_kind = 'tracker'")).as("no token outlives its connection")
        .isEmpty();
  }

  @Test
  void aTokenTheTrackerRefusesIsRenewedOnceForAtlassianAndAsksGitHubsToSignInAgain() throws Exception {
    String id = connect("jira", "atl-code-revoked").path("id").asString();
    String first = stored(id).path("access").asString();
    accounts.remove(first);

    assertThat(issues(id).status()).isEqualTo(200);

    String renewed = stored(id).path("access").asString();
    assertThat(renewed).isNotEqualTo(first);
    assertThat(since(atlassian, atlassianMark, "/ex/jira/" + SITE_ONE + "/rest/api/2/field"))
        .extracting(r -> r.getHeaders().get("Authorization"))
        .containsExactly("Bearer " + first, "Bearer " + renewed);
    assertThat(searches(SITE_ONE)).extracting(r -> r.getHeaders().get("Authorization"))
        .containsExactly("Bearer " + renewed);

    String gh = connect("github", "gh-code-revoked").path("id").asString();
    accounts.remove(stored(gh).path("access").asString());
    AdminMvc.Answer refused = issues(gh);

    assertThat(refused.status()).isEqualTo(422);
    assertThat(refused.json().path("detail").asString())
        .isEqualTo("GitHub no longer accepts GateRook's sign-in for github-ada-dev. Sign in again.");
    assertThat(state(gh)).isEqualTo("needs-sign-in");
    assertThat(state(id)).isEqualTo("connected");
  }

  // ── Who may change what ─────────────────────────────────────────────────────────────────────────────────────

  @Test
  void signingInAgainKeepsAConnectionOnlyForTheSameAccountAndSite() throws Exception {
    String id = connect("jira", "atl-code-same").path("id").asString();
    JsonNode before = stored(id);
    String signedInAgain = sql("select count(*) from setup_change where subject like '%signed in again'");

    atlassianAccount.set("6c21bd9e93f16c33dd8e5f06");
    Started other = again(id);
    assertThat(allow(other, "atl-code-other-account").statusCode()).isEqualTo(400);
    assertThat(view(other).path("error").asString()).isEqualTo("You signed in as another account than the one "
        + "connected. To switch accounts, disconnect this connection and connect it again.");

    atlassianAccount.set(ATLASSIAN_ACCOUNT);
    sites.set("[" + TWO + "]");
    Started otherSite = again(id);
    assertThat(allow(otherSite, "atl-code-other-site").statusCode()).isEqualTo(400);
    assertThat(view(otherSite).path("error").asString()).isEqualTo("Your Atlassian account has allowed GateRook on "
        + "example-two.atlassian.net, not on example-one.atlassian.net. Sign in again and choose "
        + "example-one.atlassian.net on Atlassian's page; if it isn't offered there, your account can't use that site.");

    // Atlassian signs in with the account the browser is signed in to: one that allowed only sites of its own is
    // named as another account, with the account to switch to.
    atlassianAccount.set("6c21bd9e93f16c33dd8e5f06");
    sites.set("[" + TWO + "," + THREE + "]");
    Started otherAccountsSites = again(id);
    assertThat(allow(otherAccountsSites, "atl-code-other-accounts-sites").statusCode()).isEqualTo(400);
    assertThat(view(otherAccountsSites).path("error").asString()).isEqualTo("You signed in to Atlassian as another "
        + "account than Ada: it has allowed GateRook on example-two.atlassian.net and example-three.atlassian.net, not "
        + "on example-one.atlassian.net. In your browser, switch Atlassian to Ada, then sign in again and choose "
        + "example-one.atlassian.net.");

    // Who signed in can't be told: what to check is said all the same, and long lists are cut short.
    myselfDown.add(SITE_TWO);
    sites.set("[" + TWO + "," + THREE + "," + site("1a2b3c4d-0000-4000-8000-000000000004",
        "https://example-four.atlassian.net", "Example Four", "read:jira-work") + "," + site(
        "1a2b3c4d-0000-4000-8000-000000000005", "https://example-five.atlassian.net", "Example Five",
        "read:jira-work") + "]");
    Started unknown = again(id);
    assertThat(allow(unknown, "atl-code-unknown-account").statusCode()).isEqualTo(400);
    assertThat(view(unknown).path("error").asString()).isEqualTo("The Atlassian account you signed in with has "
        + "allowed GateRook on example-two.atlassian.net, example-three.atlassian.net, example-four.atlassian.net and "
        + "1 more site, not on example-one.atlassian.net. Make sure your browser is signed in to Atlassian as Ada, "
        + "then sign in again and choose example-one.atlassian.net.");

    sites.set("[]");
    Started noSite = again(id);
    assertThat(allow(noSite, "atl-code-again-no-site").statusCode()).isEqualTo(400);
    assertThat(view(noSite).path("error").asString()).isEqualTo("The Atlassian account you signed in with has "
        + "allowed GateRook on no Jira site. Make sure your browser is signed in to Atlassian as Ada, then sign in "
        + "again and choose example-one.atlassian.net.");
    atlassianAccount.set(ATLASSIAN_ACCOUNT);

    assertThat(stored(id)).isEqualTo(before);
    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(searches(SITE_ONE).getLast().getHeaders().get("Authorization"))
        .isEqualTo("Bearer " + before.path("access").asString());
    assertThat(sql("select count(*) from setup_change where subject like '%signed in again'"))
        .isEqualTo(signedInAgain);
  }

  @Test
  void aCloudTokenJiraNoLongerTakesIsSaidAsRefusedAndASignInTakesItsPlaceForTheSameAccountAndSite() throws Exception {
    secret(CLOUD_TOKEN);
    JsonNode made = api.expect(201, HttpMethod.POST, "/api/development/connections", "{\"kind\":\"jira\",\"name\":"
        + "\"cloud-token\",\"baseUrl\":\"" + cloudSite.address() + "\",\"fields\":{\"email\":\"" + CLOUD_EMAIL
        + "\",\"token\":\"" + CLOUD_TOKEN + "\"}}");
    String id = made.path("id").asString();
    assertThat(made.path("auth").asString()).isEqualTo("token");
    assertThat(made.path("deployment").asString()).isEqualTo("cloud");
    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(state(id)).isEqualTo("connected");
    // A wrong token typed into Replace token is refused, and says nothing of the stored one.
    secret("typed-wrong-token-1234");
    api.expect(422, HttpMethod.PUT, "/api/development/connections/" + id + "/credential",
        "{\"token\":\"typed-wrong-token-1234\",\"reason\":\"rotate\"}");
    assertThat(state(id)).isEqualTo("connected");

    cloudTokenRevoked.set(true);
    AdminMvc.Answer refused = issues(id);
    assertThat(refused.status()).as("not an empty list").isEqualTo(422);
    assertThat(refused.json().path("detail").asString()).contains("didn't accept the token")
        .contains("sign in with Atlassian");
    assertThat(state(id)).isEqualTo("token-refused");
    assertThat(published()).anySatisfy(e -> assertThat(e.type()).isEqualTo("development.trackers"));

    // The browser was signed in to Atlassian as another account, which allowed GateRook on a site of its own only:
    // the person reads which account to switch to, in GateRook and on the browser's page, and the token stays.
    String host = URI.create(cloudSite.address()).getHost();
    String elsewhere = "You signed in to Atlassian as another account than " + CLOUD_EMAIL + ": it has allowed "
        + "GateRook on example-two.atlassian.net, not on " + host + ". In your browser, switch Atlassian to "
        + CLOUD_EMAIL + ", then sign in again and choose " + host + ".";
    sites.set("[" + TWO + "]");
    atlassianAccount.set("5b10ac8d82e05b22cc7d0000");
    Started otherAccountsSite = again(id);
    HttpResponse<String> page = allow(otherAccountsSite, "atl-code-other-accounts-site");
    assertThat(page.statusCode()).isEqualTo(400);
    assertThat(page.body()).contains("switch Atlassian to " + CLOUD_EMAIL);
    assertThat(view(otherAccountsSite).path("error").asString()).isEqualTo(elsewhere);
    assertThat(state(id)).isEqualTo("token-refused");
    assertThat(sql("select field from secret where owner_kind = 'tracker' and owner_id = ?", id)).isEqualTo("token");

    // Another account can't take the connection over: it keeps its token.
    sites.set("[" + site(SITE_ONE, cloudSite.address(), "Example Local", "read:jira-work", "write:jira-work") + "]");
    atlassianAccount.set("5b10ac8d82e05b22cc7d0000");
    Started other = again(id);
    assertThat(allow(other, "atl-code-other-account").statusCode()).isEqualTo(400);
    assertThat(view(other).path("error").asString()).contains("another account");
    assertThat(state(id)).isEqualTo("token-refused");
    assertThat(sql("select field from secret where owner_kind = 'tracker' and owner_id = ?", id)).isEqualTo("token");

    atlassianAccount.set(ATLASSIAN_ACCOUNT);
    Started s = again(id);
    assertThat(allow(s, "atl-code-token-to-sign-in").statusCode()).isEqualTo(200);
    JsonNode switched = view(s).path("connection");

    assertThat(switched.path("id").asString()).as("the same connection, with its tasks").isEqualTo(id);
    assertThat(switched.path("name").asString()).isEqualTo("cloud-token");
    assertThat(switched.path("auth").asString()).isEqualTo("oauth");
    assertThat(switched.path("login").isNull()).isTrue();
    assertThat(state(id)).isEqualTo("connected");
    assertThat(sql("select field from secret where owner_kind = 'tracker' and owner_id = ?", id))
        .as("the token is deleted").isEqualTo(SignInTokens.FIELD);
    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(searches(SITE_ONE)).singleElement().satisfies(r -> assertThat(r.getHeaders().get("Authorization"))
        .startsWith("Bearer "));
    assertThat(sql("select subject from setup_change where subject like '%instead of its token'"))
        .isEqualTo("Ticket system cloud-token signs in with Atlassian instead of its token");
  }

  @Test
  void aTokenConnectionAndASignedInOneKeepToTheirOwnWay() throws Exception {
    JsonNode dc = api.expect(201, HttpMethod.POST, "/api/development/connections", "{\"kind\":\"jira\",\"name\":"
        + "\"data-center\",\"baseUrl\":\"" + atlassian.address() + "\",\"fields\":{\"token\":\"" + DC_TOKEN + "\"}}");
    secret(DC_TOKEN);
    assertThat(dc.path("auth").asString()).isEqualTo("token");
    api.expect(409, HttpMethod.POST, "/api/development/connections/" + dc.path("id").asString() + "/sign-in", null);

    JsonNode made = connect("jira", "atl-code-own-way");
    String id = made.path("id").asString();
    long version = made.path("version").asLong();
    String path = "/api/development/connections/" + id;
    api.expect(409, HttpMethod.PUT, path + "/credential", "{\"token\":\"typed-token-00000000\",\"reason\":\"rotate\"}");
    api.expect(422, HttpMethod.PATCH, path, "{\"version\":" + version + ",\"allowPrivate\":true}");
    api.expect(422, HttpMethod.PATCH, path, "{\"version\":" + version
        + ",\"fields\":{\"email\":\"ada@example.test\"}}");
    JsonNode renamed = api.expect(200, HttpMethod.PATCH, path, "{\"version\":" + version + ",\"name\":\"work\"}");

    assertThat(renamed.path("auth").asString()).isEqualTo("oauth");
    assertThat(renamed.path("allowPrivate").asBoolean()).isFalse();
    assertThat(issues(id).status()).isEqualTo(200);
    assertThat(searches(SITE_ONE)).hasSize(1);
  }

  @Test
  void aSignedInRowChangedOutsideGateRookIsRefusedAndCanNotBeSignedInAgain() throws Exception {
    String id = connect("jira", "atl-code-tampered").path("id").asString();
    core.jdbc().update("update tracker_connection set settings = replace(settings, ?, ?) where id = ?", SITE_ONE,
        SITE_TWO, id);

    assertThat(state(id)).isEqualTo("changed");
    assertThat(issues(id).status()).isEqualTo(409);
    api.expect(409, HttpMethod.POST, "/api/development/connections/" + id + "/sign-in", null);
    assertThat(since(atlassian, atlassianMark, "/ex/jira/" + SITE_TWO)).isEmpty();
    api.expect(204, HttpMethod.DELETE, "/api/development/connections/" + id, "{\"reason\":\"tampered\"}");
    assertThat(sql("select id from secret where owner_kind = 'tracker'")).isEmpty();
  }

  /** A clock the test moves. */
  private static final class MovableClock extends Clock {
    private volatile Instant now = Instant.now();

    void advance(Duration d) {
      now = now.plus(d);
    }

    @Override
    public ZoneId getZone() {
      return ZoneOffset.UTC;
    }

    @Override
    public Clock withZone(ZoneId zone) {
      return this;
    }

    @Override
    public Instant instant() {
      return now;
    }
  }
}
