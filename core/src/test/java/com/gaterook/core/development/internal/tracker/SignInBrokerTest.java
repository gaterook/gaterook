package com.gaterook.core.development.internal.tracker;

import static org.assertj.core.api.Assertions.assertThat;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.gaterook.connectors.support.egress.EgressClients;
import com.gaterook.connectors.support.egress.HostResolver;
import com.gaterook.core.development.TrackerHarness;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.platform.Bootstrap;
import com.gaterook.core.platform.TestGateway;
import java.net.URI;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Collectors;
import mockwebserver3.MockResponse;
import mockwebserver3.RecordedRequest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;

/**
 * GateRook's sign-in service as a fake on this computer: what the exchange and the renewal send, nothing more, how
 * each answer reads, that a redirect isn't followed, and that no code, verifier or token reaches a log.
 */
class SignInBrokerTest {

  private static final String CODE = "atl-code-5d1c9a7e";
  private static final String VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  private static final String ACCESS = "access-token-7f3a9c2e1b";
  private static final String REFRESH = "refresh-token-4b8d0e6f2a";
  private static final URI ATLASSIAN_REDIRECT = URI.create("http://localhost:47465/callback");
  private static final URI GITHUB_REDIRECT = URI.create("http://127.0.0.1:53117/callback");
  private static final Set<String> TRANSPORT = Set.of("host", "content-length", "connection", "upgrade",
      "http2-settings", "accept-encoding");

  private TrackerHarness harness;
  private TrackerServer service;
  private OAuthApps apps;
  private SignInBroker broker;
  private ListAppender<ILoggingEvent> logs;
  private Level previous;

  @BeforeEach
  void start() {
    harness = new TrackerHarness();
    service = new TrackerServer();
    apps = new OAuthApps(service.address(), "", "", OAuthApps.ATLASSIAN_PORT, true);
    broker = new SignInBroker(apps, harness.http, TrackerHarness.JSON);
    Logger root = (Logger) LoggerFactory.getLogger(Logger.ROOT_LOGGER_NAME);
    previous = root.getLevel();
    root.setLevel(Level.DEBUG);
    logs = new ListAppender<>();
    logs.start();
    root.addAppender(logs);
  }

  @AfterEach
  void stop() {
    Logger root = (Logger) LoggerFactory.getLogger(Logger.ROOT_LOGGER_NAME);
    root.detachAppender(logs);
    root.setLevel(previous);
    String logged = logs.list.stream().map(e -> e.getFormattedMessage() + " " + e.getThrowableProxy())
        .collect(Collectors.joining("\n"));
    assertThat(logged).doesNotContain(CODE).doesNotContain(VERIFIER).doesNotContain(ACCESS).doesNotContain(REFRESH);
    service.close();
    harness.close();
  }

  private static String issued(String refresh, Object expiresIn) {
    return "{\"accessToken\":\"" + ACCESS + "\",\"tokenType\":\"Bearer\",\"refreshToken\":"
        + (refresh == null ? "null" : "\"" + refresh + "\"") + ",\"expiresIn\":" + expiresIn + ",\"scope\":null}";
  }

  private static JsonNode body(RecordedRequest r) {
    return TrackerHarness.JSON.readTree(r.getBody().utf8());
  }

  /** The headers GateRook chose, without those the HTTP client adds for the connection itself. */
  private static Set<String> headers(RecordedRequest r) {
    return r.getHeaders().names().stream().map(n -> n.toLowerCase(Locale.ROOT))
        .filter(n -> !TRANSPORT.contains(n)).collect(Collectors.toSet());
  }

  private SignInBroker.Failure failure(Runnable call) {
    try {
      call.run();
    } catch (SignInBroker.Failure f) {
      return f;
    }
    throw new AssertionError("no failure");
  }

  // ── What is sent ────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void atlassiansExchangeSendsTheCodeAndTheRedirectAndNothingElse() {
    service.json("POST", "/api/v1/oauth/atlassian/token", 200, issued(REFRESH, 3600));

    SignInBroker.Issued got = broker.exchange(apps.app("jira"), CODE, ATLASSIAN_REDIRECT, null);

    assertThat(got.accessToken()).isEqualTo(ACCESS);
    assertThat(got.refreshToken()).isEqualTo(REFRESH);
    assertThat(got.expiresIn()).isEqualTo(3600L);
    assertThat(got.toString()).doesNotContain(ACCESS).doesNotContain(REFRESH);
    RecordedRequest sent = service.requests().getFirst();
    assertThat(service.requests()).hasSize(1);
    assertThat(sent.getMethod()).isEqualTo("POST");
    assertThat(sent.getUrl().encodedPath()).isEqualTo("/api/v1/oauth/atlassian/token");
    assertThat(sent.getUrl().query()).isNull();
    assertThat(body(sent).toString()).isEqualTo("{\"grantType\":\"authorization_code\",\"code\":\"" + CODE
        + "\",\"redirectUri\":\"http://localhost:47465/callback\"}");
    assertThat(sent.getHeaders().get("Content-Type")).isEqualTo("application/json");
    assertThat(sent.getHeaders().get("Accept")).isEqualTo("application/json");
    assertThat(headers(sent)).containsExactlyInAnyOrder("content-type", "accept", "user-agent");
  }

  @Test
  void githubsExchangeAlsoSendsThePkceVerifier() {
    service.json("POST", "/api/v1/oauth/github/token", 200, issued(null, "null"));

    SignInBroker.Issued got = broker.exchange(apps.app("github"), CODE, GITHUB_REDIRECT, VERIFIER);

    assertThat(got.refreshToken()).isNull();
    assertThat(got.expiresIn()).isNull();
    RecordedRequest sent = service.requests().getFirst();
    assertThat(sent.getUrl().encodedPath()).isEqualTo("/api/v1/oauth/github/token");
    assertThat(body(sent).toString()).isEqualTo("{\"grantType\":\"authorization_code\",\"code\":\"" + CODE
        + "\",\"redirectUri\":\"http://127.0.0.1:53117/callback\",\"codeVerifier\":\"" + VERIFIER + "\"}");
    assertThat(headers(sent)).containsExactlyInAnyOrder("content-type", "accept", "user-agent");
  }

  @Test
  void aRenewalSendsTheRefreshTokenAndNothingElse() {
    service.json("POST", "/api/v1/oauth/atlassian/token", 200, issued("refresh-token-next-9c1d", 3600));

    SignInBroker.Issued got = broker.refresh(apps.app("jira"), REFRESH);

    assertThat(got.refreshToken()).isEqualTo("refresh-token-next-9c1d");
    assertThat(body(service.requests().getFirst()).toString())
        .isEqualTo("{\"grantType\":\"refresh_token\",\"refreshToken\":\"" + REFRESH + "\"}");
  }

  @Test
  void aCodeOrVerifierOfAnotherShapeIsNeverSent() {
    for (String[] bad : new String[][] {{"code with space", null}, {"", null}, {"x".repeat(2049), null},
        {CODE, "short"}, {CODE, VERIFIER + "!"}}) {
      assertThat(failure(() -> broker.exchange(apps.app("github"), bad[0], GITHUB_REDIRECT, bad[1])).kind())
          .isEqualTo(SignInBroker.Failure.Kind.GRANT);
    }
    assertThat(failure(() -> broker.refresh(apps.app("jira"), "refresh token")).kind())
        .isEqualTo(SignInBroker.Failure.Kind.GRANT);
    assertThat(service.requests()).isEmpty();
  }

  // ── How the answers read ────────────────────────────────────────────────────────────────────────────────────

  /** A page in front of the service, as it answers a call it turned away: never the service's JSON. */
  private static MockResponse page(int status, String... retryAfter) {
    MockResponse.Builder b = new MockResponse.Builder().code(status).addHeader("Content-Type", "text/html")
        .body("<html><body><h1>" + status + "</h1><p>front-page-4e1b</p></body></html>");
    for (String seconds : retryAfter) {
      b.addHeader("Retry-After", seconds);
    }
    return b.build();
  }

  @Test
  void refusalsAreReadByTheirStatusFirstAndBecomeSignInAgainTryLaterOrABug() {
    String path = "/api/v1/oauth/atlassian/token";
    record Case(MockResponse answer, SignInBroker.Failure.Kind kind, Duration retryAfter, int tries) {}
    List<Case> cases = List.of(
        new Case(TrackerServer.json(400, "{\"error\":\"invalid_grant\",\"message\":\"The code was refused.\"}"),
            SignInBroker.Failure.Kind.GRANT, null, 1),
        new Case(TrackerServer.json(400, "{\"error\":\"invalid_request\",\"message\":\"x\"}"),
            SignInBroker.Failure.Kind.BUG, null, 1),
        new Case(TrackerServer.json(404, "{\"error\":\"not_found\",\"message\":\"Unknown provider.\"}"),
            SignInBroker.Failure.Kind.BUG, null, 1),
        new Case(new MockResponse.Builder().code(400).addHeader("Content-Type", "application/problem+json")
            .body("{\"error\":\"invalid_grant\"}").build(), SignInBroker.Failure.Kind.GRANT, null, 1),
        // Only a body that says it is JSON is read: a page that names the refusal is a bug, and the sign-in stays.
        new Case(new MockResponse.Builder().code(400).addHeader("Content-Type", "text/html")
            .body("{\"error\":\"invalid_grant\"}").build(), SignInBroker.Failure.Kind.BUG, null, 1),
        new Case(page(400), SignInBroker.Failure.Kind.BUG, null, 1),
        new Case(page(413), SignInBroker.Failure.Kind.BUG, null, 1),
        new Case(TrackerServer.json(503, "{\"error\":\"unavailable\",\"message\":\"Try later.\"}"),
            SignInBroker.Failure.Kind.BUSY, null, 1),
        // The status decides: a 5xx is never a reason to sign in again, whatever its body says.
        new Case(TrackerServer.json(500, "{\"error\":\"invalid_grant\",\"message\":\"x\"}"),
            SignInBroker.Failure.Kind.BUSY, null, 1),
        new Case(TrackerServer.json(502, "{\"error\":\"bad_gateway\",\"message\":\"x\"}"),
            SignInBroker.Failure.Kind.BUSY, null, 1),
        new Case(page(502), SignInBroker.Failure.Kind.BUSY, null, 1),
        new Case(page(503), SignInBroker.Failure.Kind.BUSY, null, 1),
        new Case(page(504), SignInBroker.Failure.Kind.BUSY, null, 1),
        // Too many calls: tried twice more, then left to the caller's own wait.
        new Case(page(429), SignInBroker.Failure.Kind.BUSY, null, 3),
        // Asked to wait longer than the next try would: left to the caller at once.
        new Case(page(429, "7"), SignInBroker.Failure.Kind.BUSY, Duration.ofSeconds(7), 1));
    for (Case c : cases) {
      try (TrackerServer one = new TrackerServer()) {
        one.on("POST", path, r -> c.answer());
        OAuthApps local = new OAuthApps(one.address(), "", "", OAuthApps.ATLASSIAN_PORT, true);
        SignInBroker.Failure f = failure(() -> new SignInBroker(local, harness.http, TrackerHarness.JSON,
            Duration.ofMillis(1)).refresh(local.app("jira"), REFRESH));
        assertThat(f.kind()).as(c.answer().toString()).isEqualTo(c.kind());
        assertThat(f.retryAfter()).as(c.answer().toString()).isEqualTo(c.retryAfter());
        assertThat(f.getMessage()).isEqualTo(c.kind().name());
        assertThat(one.requests()).as(c.answer().toString()).hasSize(c.tries());
      }
    }
    assertThat(logs.list).extracting(ILoggingEvent::getFormattedMessage).isNotEmpty()
        .noneMatch(m -> m.contains("front-page-4e1b") || m.contains("Try later") || m.contains("Unknown provider"));
  }

  @Test
  void aCallTurnedAwayAsOneOfTooManyIsTriedAgainAfterAWhile() {
    AtomicInteger tries = new AtomicInteger();
    service.on("POST", "/api/v1/oauth/github/token", r -> tries.incrementAndGet() < 3 ? page(429)
        : TrackerServer.json(200, issued(null, "null")));
    long began = System.nanoTime();

    SignInBroker.Issued got = new SignInBroker(apps, harness.http, TrackerHarness.JSON, Duration.ofMillis(100))
        .exchange(apps.app("github"), CODE, GITHUB_REDIRECT, VERIFIER);

    assertThat(got.accessToken()).isEqualTo(ACCESS);
    assertThat(Duration.ofNanos(System.nanoTime() - began)).as("a wait of 100 ms, then of 200 ms")
        .isGreaterThanOrEqualTo(Duration.ofMillis(300));
    assertThat(service.requests()).hasSize(3).extracting(r -> body(r).toString()).containsOnly(
        "{\"grantType\":\"authorization_code\",\"code\":\"" + CODE + "\",\"redirectUri\":\"http://127.0.0.1:53117"
            + "/callback\",\"codeVerifier\":\"" + VERIFIER + "\"}");
  }

  @Test
  void anAnswerWithoutUsableTokensIsRefused() {
    for (String bad : new String[] {"{}", "not json", "{\"accessToken\":\"" + ACCESS + "\",\"tokenType\":\"mac\"}",
        "{\"accessToken\":\"with space\",\"tokenType\":\"Bearer\"}",
        "{\"accessToken\":\"" + ACCESS + "\",\"tokenType\":\"Bearer\",\"refreshToken\":42}",
        "{\"accessToken\":\"" + ACCESS + "\",\"tokenType\":\"Bearer\",\"expiresIn\":-5}",
        "{\"accessToken\":\"" + ACCESS + "\",\"tokenType\":\"Bearer\",\"expiresIn\":\"3600\"}"}) {
      try (TrackerServer one = new TrackerServer()) {
        one.json("POST", "/api/v1/oauth/atlassian/token", 200, bad);
        OAuthApps local = new OAuthApps(one.address(), "", "", OAuthApps.ATLASSIAN_PORT, true);
        assertThat(failure(() -> new SignInBroker(local, harness.http, TrackerHarness.JSON)
            .exchange(local.app("jira"), CODE, ATLASSIAN_REDIRECT, null)).kind()).as(bad)
            .isEqualTo(SignInBroker.Failure.Kind.UNAVAILABLE);
      }
    }
    // Tokens in a body that doesn't say it is JSON, such as a page in front of the service, aren't read.
    service.on("POST", "/api/v1/oauth/atlassian/token", r -> new MockResponse.Builder().code(200)
        .addHeader("Content-Type", "text/html").body(issued(REFRESH, 3600)).build());
    assertThat(failure(() -> broker.exchange(apps.app("jira"), CODE, ATLASSIAN_REDIRECT, null)).kind())
        .isEqualTo(SignInBroker.Failure.Kind.UNAVAILABLE);
  }

  @Test
  void aRedirectIsNotFollowed() {
    try (TrackerServer elsewhere = new TrackerServer()) {
      elsewhere.json("POST", "/", 200, issued(REFRESH, 3600));
      AtomicInteger status = new AtomicInteger();
      service.on("POST", "/api/v1/oauth/atlassian/token", r -> new MockResponse.Builder().code(status.get())
          .addHeader("Location", elsewhere.address() + "/token").build());
      for (int s : new int[] {301, 302, 307, 308}) {
        status.set(s);
        assertThat(failure(() -> broker.exchange(apps.app("jira"), CODE, ATLASSIAN_REDIRECT, null)).kind())
            .as("HTTP " + s).isEqualTo(SignInBroker.Failure.Kind.UNAVAILABLE);
      }
      assertThat(elsewhere.requests()).isEmpty();
      assertThat(service.requests()).hasSize(4);
    }
  }

  @Test
  void aServiceThatIsNotReachedIsUnavailable() {
    int port = service.port();
    service.close();
    OAuthApps gone = new OAuthApps("http://127.0.0.1:" + port, "", "", OAuthApps.ATLASSIAN_PORT, true);

    assertThat(failure(() -> new SignInBroker(gone, harness.http, TrackerHarness.JSON).refresh(gone.app("jira"),
        REFRESH)).kind()).isEqualTo(SignInBroker.Failure.Kind.UNAVAILABLE);
  }

  @Test
  void aCoreThatMayNotReachLoopbackSendsNothingToAServiceThere() {
    service.json("POST", "/api/v1/oauth/atlassian/token", 200, issued(REFRESH, 3600));
    EgressClients egress = new EgressClients(new EgressClients.Settings("GateRook/test", Set.of(),
        HostResolver.SYSTEM));
    try {
      TrackerHttp release = new TrackerHttp(egress, TrackerHarness.JSON, new Bootstrap(TestGateway.launchSecret(),
          "instance-nonce-0001", null, "off", 7465, 7466, false), true);
      assertThat(failure(() -> new SignInBroker(apps, release, TrackerHarness.JSON).exchange(apps.app("jira"), CODE,
          ATLASSIAN_REDIRECT, null)).kind()).isEqualTo(SignInBroker.Failure.Kind.UNAVAILABLE);
    } finally {
      egress.close();
    }
    assertThat(service.requests()).isEmpty();
  }
}
