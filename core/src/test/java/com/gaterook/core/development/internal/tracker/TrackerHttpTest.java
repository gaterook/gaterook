package com.gaterook.core.development.internal.tracker;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connectors.support.egress.EgressClients;
import com.gaterook.connectors.support.egress.HostResolver;
import com.gaterook.core.development.TrackerHarness;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.development.internal.tracker.TrackerException.Kind;
import com.gaterook.core.platform.Bootstrap;
import com.gaterook.core.platform.TestGateway;
import java.net.URI;
import java.util.Map;
import java.util.Set;
import mockwebserver3.MockResponse;
import org.junit.jupiter.api.Test;

/** The network policy: what a tracker's address may reach, what a reply may be, and what the messages say. */
class TrackerHttpTest {

  private static Link link(String base, boolean allowPrivate) {
    return new Link("tk_httptest00001", "t", base, "server", null, Map.of(), allowPrivate,
        Credential.of("secret-token-value-123".toCharArray()));
  }

  private static TrackerHttp.Request get(String url) {
    return new TrackerHttp.Request("GET", URI.create(url), Map.of(), null);
  }

  private static TrackerHttp http(boolean loopbackFlag, boolean dev, Set<Integer> corePorts, EgressClients[] holder) {
    EgressClients egress = new EgressClients(new EgressClients.Settings("GateRook/test", corePorts, HostResolver.SYSTEM));
    holder[0] = egress;
    Bootstrap b = new Bootstrap(TestGateway.launchSecret(), "instance-nonce-0001", null, "off", 7465, 7466, dev);
    return new TrackerHttp(egress, TrackerHarness.JSON, b, loopbackFlag);
  }

  @Test
  void aMissingJiraBoardScopeNeedsConsentAndDoesNotInvalidateTheConnection() {
    try (TrackerServer s = new TrackerServer(); TrackerHarness h = new TrackerHarness()) {
      String boards = "/ex/jira/site/rest/agile/1.0/board";
      s.json("GET", boards, 401, """
          {"code":401,"message":"Unauthorized; scope does not match"}
          """);
      Credential credential = new Credential() {
        @Override
        public Held open() {
          return Credential.of("test-access".toCharArray()).open();
        }

        @Override
        public boolean renew(char[] refused) {
          throw new AssertionError("Refreshing a token cannot add a missing scope");
        }
      };
      Link oauth = new Link("tk_httptest00003", "t", s.address(), s.address() + "/ex/jira/site", "cloud", null,
          Map.of(), true, true, credential);
      TrackerHttp.Request request = get(s.address() + boards + "?projectKeyOrId=PAY&type=scrum");
      TrackerHttp.Reply reply = h.http.signed(oauth, request, t -> "Bearer test", false);
      TrackerException failure = h.http.failure(reply, "read Scrum boards");
      assertThat(failure.kind()).isEqualTo(Kind.REJECTED);
      assertThat(failure.getMessage()).contains("Ticket systems", "Sign in again").doesNotContain("create a new one");

      Link token = new Link("tk_httptest00004", "t", s.address(), "cloud", "ada@example.test", Map.of(), true,
          Credential.stored(credential));
      h.http.signed(token, request, t -> "Basic test", false);
      assertThat(h.http.tokenRefused(token.connectionId())).isFalse();

      s.json("GET", boards + "/7/sprint", 401, "{\"message\":\"Unauthorized\"}");
      h.http.signed(token, get(s.address() + boards + "/7/sprint"), t -> "Basic test", false);
      assertThat(h.http.tokenRefused(token.connectionId())).isTrue();
    }
  }

  @Test
  void aTokenJiraAnswersAsSignedOutIsRefusedAndOnlyTheStoredTokenMarksItsConnection() {
    try (TrackerServer s = new TrackerServer(); TrackerHarness h = new TrackerHarness()) {
      var answer = new java.util.concurrent.atomic.AtomicReference<String>("AUTHENTICATED_FAILED");
      s.on("GET", "/", r -> new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
          .addHeader("X-Seraph-LoginReason", answer.get()).body("{\"issues\":[],\"isLast\":true}").build());
      Credential stored = Credential.stored(Credential.of("stored-token-value-1".toCharArray()));
      Link link = new Link("tk_httptest00002", "t", s.address(), "cloud", "ada@example.test", Map.of(), true, stored);
      Link typed = new Link("tk_httptest00002", "t", s.address(), "cloud", "ada@example.test", Map.of(), true,
          Credential.of("typed-token-value-1".toCharArray()));

      assertThatThrownBy(() -> h.http.signed(typed, get(s.address() + "/x"), t -> "Basic x", false))
          .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.REJECTED));
      assertThat(h.http.tokenRefused("tk_httptest00002")).as("a typed token says nothing of the stored one").isFalse();

      assertThatThrownBy(() -> h.http.signed(link, get(s.address() + "/x"), t -> "Basic x", false))
          .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.getMessage())
              .contains("didn't accept the token").contains("sign in with Atlassian"));
      assertThat(h.http.tokenRefused("tk_httptest00002")).isTrue();

      answer.set("AUTHENTICATION_DENIED");
      assertThatThrownBy(() -> h.http.signed(link, get(s.address() + "/x"), t -> "Basic x", false))
          .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.getMessage()).contains("CAPTCHA"));

      answer.set("OK");
      assertThat(h.http.signed(typed, get(s.address() + "/x"), t -> "Basic x", false).status()).isEqualTo(200);
      assertThat(h.http.tokenRefused("tk_httptest00002")).as("nor does a typed token that works").isTrue();
      assertThat(h.http.signed(link, get(s.address() + "/x"), t -> "Basic x", false).status()).isEqualTo(200);
      assertThat(h.http.tokenRefused("tk_httptest00002")).isFalse();
    }
  }

  @Test
  void loopbackIsBlockedUnlessADevelopmentCoreAllowsIt() {
    try (TrackerServer s = new TrackerServer()) {
      s.json("GET", "/", 200, "{}");
      for (boolean[] c : new boolean[][] {{false, true}, {true, false}, {false, false}}) {
        EgressClients[] h = new EgressClients[1];
        TrackerHttp http = http(c[0], c[1], Set.of(), h);
        try {
          assertThat(http.loopbackAllowed()).isFalse();
          assertThatThrownBy(() -> http.send(link(s.address(), false), get(s.address() + "/x"), false))
              .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.BLOCKED));
        } finally {
          h[0].close();
        }
      }
      assertThat(s.requests()).isEmpty();
    }
  }

  @Test
  void aCorePortIsBlockedEvenWhenLoopbackIsAllowed() {
    try (TrackerServer s = new TrackerServer()) {
      s.json("GET", "/", 200, "{}");
      try (TrackerHarness h = new TrackerHarness(Set.of(s.port()))) {
        assertThat(h.http.loopbackAllowed()).isTrue();
        assertThatThrownBy(() -> h.http.send(link(s.address(), true), get(s.address() + "/x"), false))
            .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.BLOCKED));
      }
      assertThat(s.requests()).isEmpty();
    }
  }

  @Test
  void privateAndMetadataAddressLiteralsAreBlockedForAPublicConnection() {
    try (TrackerHarness h = new TrackerHarness()) {
      for (String url : new String[] {"https://10.0.0.5/x", "https://192.168.1.1/x", "https://169.254.169.254/latest",
          "https://[fd00::1]/x", "https://100.64.0.1/x", "https://[::ffff:10.0.0.5]/x"}) {
        assertThatThrownBy(() -> h.http.send(link("https://x.test", false), get(url), false)).as(url)
            .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.BLOCKED));
      }
      // The metadata address stays blocked for a private tracker too.
      assertThatThrownBy(() -> h.http.send(link("https://x.test", true), get("https://169.254.169.254/latest"), false))
          .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.BLOCKED));
    }
  }

  @Test
  void aRedirectIsNeverFollowedWithoutTheOptIn() {
    try (TrackerHarness h = new TrackerHarness(); TrackerServer s = new TrackerServer(); TrackerServer t = new TrackerServer()) {
      s.on("GET", "/m", r -> new MockResponse.Builder().code(301).addHeader("Location", s.address() + "/ok").build());
      s.json("GET", "/ok", 200, "{}");
      for (int code : new int[] {301, 307, 308}) {
        s.on("GET", "/c" + code, r -> new MockResponse.Builder().code(code).addHeader("Location", t.address()).build());
        assertThatThrownBy(() -> h.http.send(link(s.address(), false), get(s.address() + "/c" + code), true))
            .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.MOVED));
      }
      assertThatThrownBy(() -> h.http.send(link(s.address(), false), get(s.address() + "/m"), false))
          .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.MOVED));
      assertThat(h.http.send(link(s.address(), false), get(s.address() + "/m"), true).status()).isEqualTo(200);
      assertThat(t.requests()).isEmpty();
    }
  }

  @Test
  void anAddressInAnErrorKeepsNoUserQueryOrFragment() {
    // A sign-in's code and state, and many tokens, travel in an address: none of it reaches the person's page.
    try (TrackerHarness h = new TrackerHarness(); TrackerServer s = new TrackerServer()) {
      s.on("GET", "/m", r -> new MockResponse.Builder().code(308).addHeader("Location",
          "https://agent:pass-5c2e@jira.example.test:8443/rest?state=st-81f2&code=cd-0b7d#top").build());
      assertThatThrownBy(() -> h.http.send(link(s.address(), false), get(s.address() + "/m"), true))
          .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.getMessage()).isEqualTo("The ticket system's "
              + "address has moved to https://jira.example.test:8443/rest. Connect it again with its new address."));
      s.json("GET", "/e", 400, "{\"message\":\"Redirect to http://127.0.0.1:47465/callback?code=cd-0b7d&state=st-81f2 "
          + "failed\"}");
      TrackerHttp.Reply reply = h.http.send(link(s.address(), false), get(s.address() + "/e"), false);
      assertThat(h.http.failure(reply, "sign in").getMessage()).isEqualTo("The ticket system refused to sign in (HTTP 400) "
          + "(Redirect to http://127.0.0.1:47465/callback failed).");
    }
    assertThat(TrackerHttp.clean("See https://agent:pass-5c2e@jira.example.test/x?token=t-1#a and HTTPS://h.test/y."))
        .isEqualTo("See https://jira.example.test/x and HTTPS://h.test/y.");
  }

  @Test
  void statusesBecomeTheErrorsAPersonCanActOn() {
    try (TrackerHarness h = new TrackerHarness(); TrackerServer s = new TrackerServer()) {
      s.json("GET", "/401", 401, "{\"message\":\"Bad credentials\"}");
      s.json("GET", "/403", 403, "{\"message\":\"Forbidden\"}");
      s.on("GET", "/429", r -> new MockResponse.Builder().code(429).addHeader("Retry-After", "30").body("{}").build());
      s.on("GET", "/403rate", r -> new MockResponse.Builder().code(403).addHeader("X-RateLimit-Remaining", "0")
          .body("{}").build());
      s.json("GET", "/404", 404, "{}");
      s.json("GET", "/502", 502, "<html>bad gateway</html>");
      s.json("GET", "/400", 400, "{\"errorMessages\":[\"Field 'x' is required\"]}");
      Map<String, Kind> expected = Map.of("/401", Kind.REJECTED, "/403", Kind.REJECTED, "/429", Kind.LIMITED,
          "/403rate", Kind.LIMITED, "/404", Kind.NOT_FOUND, "/502", Kind.UNAVAILABLE, "/400", Kind.INVALID);
      expected.forEach((path, kind) -> {
        TrackerHttp.Reply reply = h.http.send(link(s.address(), false), get(s.address() + path), false);
        assertThat(h.http.failure(reply, "do it").kind()).as(path).isEqualTo(kind);
      });
      TrackerHttp.Reply bad = h.http.send(link(s.address(), false), get(s.address() + "/400"), false);
      assertThat(h.http.failure(bad, "do it").getMessage()).contains("Field 'x' is required");
    }
  }

  @Test
  void anAnswerOverTheCapIsRefusedAndTextIsCleanedAndMasked() {
    try (TrackerHarness h = new TrackerHarness(); TrackerServer s = new TrackerServer()) {
      s.on("GET", "/big", r -> TrackerServer.json(200, "\"" + "a".repeat(5 * 1024 * 1024) + "\""));
      assertThatThrownBy(() -> h.http.send(link(s.address(), false), get(s.address() + "/big"), false))
          .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
    }
    String cleaned = TrackerHttp.clean("line one\n\u0000line two AKIAIOSFODNN7EXAMPLE " + "x".repeat(1000));
    assertThat(cleaned).doesNotContain("\n").doesNotContain("\u0000").doesNotContain("AKIAIOSFODNN7EXAMPLE");
    assertThat(cleaned.length()).isLessThan(400);
    assertThat(TrackerHttp.clean(null)).isEmpty();
  }

  @Test
  void aTokenEchoedByAnErrorPageIsRemovedFromItsText() {
    try (TrackerHarness h = new TrackerHarness(); TrackerServer s = new TrackerServer()) {
      s.json("GET", "/e", 400, "{\"message\":\"bad token secret-token-value-123 here\"}");

      TrackerHttp.Reply reply = h.http.send(link(s.address(), false), get(s.address() + "/e"), false);

      assertThat(h.http.failure(reply, "x").getMessage()).doesNotContain("secret-token-value-123");
    }
  }
}
