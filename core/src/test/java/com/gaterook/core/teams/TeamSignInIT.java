package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.LoopbackCallback;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Cic;
import com.gaterook.core.teams.internal.TeamPins;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Dpop;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.IdTokens;
import com.gaterook.teams.protocol.IdentityProvider;
import com.gaterook.teams.protocol.Jcs;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.math.BigInteger;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.interfaces.RSAPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import mockwebserver3.Dispatcher;
import mockwebserver3.MockResponse;
import mockwebserver3.MockWebServer;
import mockwebserver3.RecordedRequest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Signing in to team features end to end, against a fake identity provider and a fake Team Service: the browser's
 * redirect reaches the core's loopback listener, the ID token binds the device key, the service receives a device
 * certificate it can verify and DPoP proofs of the same key, tokens are sealed at rest, and an account switch gets a
 * new device key while the same account keeps its own.
 */
class TeamSignInIT {

  private static final String ISSUER = "https://idp.test";
  private static final String CLIENT = "gaterook-test";

  private final MockWebServer idp = new MockWebServer();
  private final MockWebServer service = new MockWebServer();
  private final HttpClient browser = HttpClient.newHttpClient();
  private final SecureRandom random = new SecureRandom();
  private KeyPair rsa;
  private final AtomicReference<String> subject = new AtomicReference<>("alice");
  private final AtomicReference<String> nonce = new AtomicReference<>();
  private final AtomicReference<String> codeChallenge = new AtomicReference<>();
  private final List<String> enrolled = new CopyOnWriteArrayList<>();
  private final List<String> problems = new CopyOnWriteArrayList<>();
  private final AtomicInteger sessions = new AtomicInteger();
  private final AtomicInteger signOuts = new AtomicInteger();
  private final Map<String, ObjectNode> orgs = new java.util.concurrent.ConcurrentHashMap<>();
  private final Map<String, java.security.interfaces.ECPublicKey> deviceKeys =
      new java.util.concurrent.ConcurrentHashMap<>();
  private final List<String> removals = new CopyOnWriteArrayList<>();

  @BeforeEach
  void start() throws Exception {
    KeyPairGenerator g = KeyPairGenerator.getInstance("RSA");
    g.initialize(2048);
    rsa = g.generateKeyPair();
    idp.setDispatcher(new Dispatcher() {
      @Override
      public MockResponse dispatch(RecordedRequest r) {
        return identityProvider(r);
      }
    });
    service.setDispatcher(new Dispatcher() {
      @Override
      public MockResponse dispatch(RecordedRequest r) {
        try {
          return teamService(r);
        } catch (RuntimeException e) {
          problems.add(r.getTarget() + ": " + e);
          return json(400, TeamsJson.object().put("code", "invalid-request").put("title", "Refused")
              .put("detail", String.valueOf(e.getMessage())));
        }
      }
    });
    idp.start();
    service.start();
  }

  @AfterEach
  void stop() {
    idp.close();
    service.close();
  }

  @Test
  void signsInWithABoundDeviceKeyAndSignsOut() throws Exception {
    try (TestCore core = start("team-sign-in")) {
      Teams teams = core.bean(Teams.class);
      assertThat(teams.status().providers()).as("Google needs the build's client secret").containsExactly("entra", "test");
      assertThat(teams.status().account()).isNull();

      Teams.SignIn s = signIn(teams, false);
      assertThat(s.state()).isEqualTo("signed-in");
      assertThat(s.email()).isEqualTo("alice@acme.test");
      Teams.Status status = teams.status();
      assertThat(status.account().email()).isEqualTo("alice@acme.test");
      assertThat(status.account().organization()).isEqualTo("acme.test");
      assertThat(status.account().state()).isEqualTo("signed-in");
      assertThat(status.device().id()).isEqualTo(enrolled.getFirst());
      assertThat(problems).isEmpty();

      // Sealed at rest: neither refresh token appears in the database.
      byte[] sessionRefresh = core.jdbc().queryForObject("select session_refresh from team_account", byte[].class);
      byte[] idpRefresh = core.jdbc().queryForObject("select idp_refresh from team_account", byte[].class);
      assertThat(new String(sessionRefresh, StandardCharsets.ISO_8859_1)).doesNotContain("gtr_");
      assertThat(new String(idpRefresh, StandardCharsets.ISO_8859_1)).doesNotContain("idp-refresh");

      // A call carries the access token and a DPoP proof of the device key (checked by the fake service).
      assertThat(core.bean(Organizations.class).list()).extracting(Organizations.Org::name).containsExactly("Acme");
      assertThat(problems).isEmpty();

      teams.signOut(false);
      assertThat(signOuts.get()).isEqualTo(1);
      assertThat(teams.status().account()).isNull();
      assertThat(teams.status().device().accountLabel()).as("the key stays for this account")
          .isEqualTo("alice@acme.test");
      assertThatThrownBy(() -> core.bean(Organizations.class).list()).isInstanceOf(ProblemException.class)
          .hasMessageContaining("Sign in");

      // The same account again keeps the device; another account gets a new key.
      signIn(teams, true);
      assertThat(enrolled.get(1)).isEqualTo(enrolled.getFirst());
      teams.signOut(false);
      subject.set("bob");
      signIn(teams, false);
      assertThat(enrolled.get(2)).isNotEqualTo(enrolled.getFirst());
      assertThat(teams.status().device().id()).isEqualTo(enrolled.get(2));
      assertThat(teams.status().account().email()).isEqualTo("bob@acme.test");
      assertThat(problems).isEmpty();
    }
  }

  @Test
  void refusesAForeignStateAndAnAccountThatIsNotTheKeysOwn() throws Exception {
    try (TestCore core = start("team-sign-in-refusals")) {
      Teams teams = core.bean(Teams.class);
      Teams.SignIn s = teams.startSignIn("test", false);
      Map<String, String> q = LoopbackCallback.query(URI.create(teams.signInPage(s.id())).getRawQuery());
      HttpResponse<String> wrong = browser.send(HttpRequest.newBuilder(URI.create(q.get("redirect_uri")
          + "?code=c&state=forged")).build(), HttpResponse.BodyHandlers.ofString());
      assertThat(wrong.statusCode()).isEqualTo(400);
      assertThat(teams.signIn(s.id()).state()).as("still waiting for its own redirect").isEqualTo("waiting");
      teams.cancelSignIn(s.id());

      signIn(teams, false);
      teams.signOut(false);
      subject.set("mallory");
      Teams.SignIn other = signIn(teams, true);
      assertThat(other.state()).isEqualTo("failed");
      assertThat(other.message()).contains("mallory@acme.test").contains("another account");
      assertThat(sessions.get()).as("never enrolled with the other account's key").isEqualTo(1);
      assertThat(teams.status().account()).isNull();
    }
  }

  @Test
  void administersACompanyFromTheApp() throws Exception {
    try (TestCore core = start("team-orgs")) {
      Teams teams = core.bean(Teams.class);
      Organizations orgs = core.bean(Organizations.class);
      signIn(teams, false);
      Organizations.Org acme = orgs.create("Acme", "company");
      assertThat(acme.kind()).isEqualTo("company");
      assertThat(acme.role()).as("an organization's creator is its admin").isEqualTo("admin");
      assertThat(acme.sources()).extracting(Organizations.Source::domain).containsExactly("acme.test");
      assertThatThrownBy(() -> orgs.create("Acme", "club")).isInstanceOf(ProblemException.class);

      Organizations.Team platform = orgs.createTeam(acme.id(), "Platform");
      orgs.createTeam(acme.id(), "Data");
      assertThat(orgs.get(acme.id()).teams()).extracting(Organizations.Team::name)
          .containsExactly("Platform", "Data");
      assertThat(platform.org()).isEqualTo(acme.id());

      orgs.invite(acme.id(), List.of(" Bob@Acme.test ", "carol@partner.test"), "member");
      Organizations.Org invited = orgs.get(acme.id());
      assertThat(invited.members()).extracting(m -> m.person().email())
          .contains("bob@acme.test", "carol@partner.test");
      assertThat(invited.members()).filteredOn(Organizations.Member::external).extracting(m -> m.person().email())
          .containsExactly("carol@partner.test");
      assertThatThrownBy(() -> orgs.invite(acme.id(), List.of("not an address"), "member"))
          .isInstanceOf(ProblemException.class);

      assertThat(orgs.update(acme.id(), null, true, acme.version()).allowExternal()).isTrue();
      assertThatThrownBy(() -> orgs.update(acme.id(), null, false, acme.version()))
          .as("a stale version").isInstanceOf(ProblemException.class);

      orgs.removeMember(acme.id(), "ac_bobacmetest");
      assertThat(removals).containsExactly("ac_bobacmetest");
      assertThat(orgs.get(acme.id()).members()).extracting(m -> m.person().email())
          .doesNotContain("bob@acme.test");
      assertThat(problems).isEmpty();
    }
  }

  @Test
  void pinsAPeersDeviceOnceAndNeverForAnotherAccount() {
    try (TestCore core = start("team-pins")) {
      TeamPins pins = core.bean(TeamPins.class);
      DeviceKey peer = DeviceKey.generate(random);
      DeviceCertificates.Expectation accept = new DeviceCertificates.Expectation(Cic.Purpose.ACCEPT,
          "req_abc123def456", Duration.ofMinutes(10));
      TeamPins.Pinned first = pins.verify(certificate(peer, "carol", "req_abc123def456"), accept);
      assertThat(first.newDevice()).isTrue();
      assertThat(first.identity().accountKey()).isEqualTo("test:carol");
      assertThat(pins.verify(certificate(peer, "carol", "req_abc123def456"), accept).newDevice()).isFalse();
      assertThat(pins.key(peer.id())).contains(peer.publicKey());

      assertThatThrownBy(() -> pins.verify(certificate(peer, "mallory", "req_abc123def456"), accept))
          .isInstanceOf(ProtocolException.class).hasMessageContaining("another account");
      assertThatThrownBy(() -> pins.verify(certificate(peer, "carol", "req_other0000000"), accept))
          .as("a certificate made for another request").isInstanceOf(ProtocolException.class);

      // A pin edited outside GateRook isn't used.
      DeviceKey other = DeviceKey.generate(random);
      pins.verify(certificate(other, "dave", "req_abc123def456"), accept);
      core.jdbc().update("update team_pin set account_key = 'test:mallory' where device_id = ?", other.id());
      assertThat(pins.key(other.id())).isEmpty();

      pins.revoke(peer.id(), "test:carol", "{}");
      assertThat(pins.key(peer.id())).isEmpty();
      assertThatThrownBy(() -> pins.verify(certificate(peer, "carol", "req_abc123def456"), accept))
          .isInstanceOf(ProtocolException.class).hasMessageContaining("removed");
    }
  }

  private DeviceCertificates.Certificate certificate(DeviceKey key, String sub, String ctx) {
    ObjectNode cic = Cic.create(Cic.Purpose.ACCEPT, key.publicKey(), ctx, Instant.now(), random);
    Instant now = Instant.now();
    ObjectNode claims = TeamsJson.object().put("iss", ISSUER).put("aud", CLIENT).put("sub", sub)
        .put("email", sub + "@acme.test").put("email_verified", true).put("hd", "acme.test")
        .put("nonce", Cic.nonce(cic)).put("iat", now.getEpochSecond()).put("exp", now.plusSeconds(3600)
            .getEpochSecond());
    return DeviceCertificates.create(key, idToken(claims), cic);
  }

  private TestCore start(String name) {
    return TestCore.start(name, "--gateway.teams.url=" + service.url("/"), "--gateway.teams.test.enabled=true",
        "--gateway.teams.test.issuer=" + ISSUER, "--gateway.teams.test.client-id=" + CLIENT,
        "--gateway.teams.test.key-set=" + idp.url("/jwks"), "--gateway.teams.test.authorize=" + idp.url("/authorize"),
        "--gateway.teams.test.token=" + idp.url("/token"));
  }

  /** What the browser does: open the page, sign in at the provider, come back to the core's listener. */
  private Teams.SignIn signIn(Teams teams, boolean sameAccount) throws Exception {
    Teams.SignIn s = teams.startSignIn("test", sameAccount);
    URI page = URI.create(teams.signInPage(s.id()));
    assertThat(page.toString()).startsWith(idp.url("/authorize").toString());
    Map<String, String> q = LoopbackCallback.query(page.getRawQuery());
    assertThat(q).containsEntry("client_id", CLIENT).containsEntry("code_challenge_method", "S256")
        .containsEntry("response_type", "code");
    nonce.set(q.get("nonce"));
    codeChallenge.set(q.get("code_challenge"));
    URI back = URI.create(q.get("redirect_uri") + "?code=code-" + subject.get() + "&state="
        + URLEncoder.encode(q.get("state"), StandardCharsets.UTF_8));
    assertThat(back.getHost()).isEqualTo("127.0.0.1");
    browser.send(HttpRequest.newBuilder(back).build(), HttpResponse.BodyHandlers.ofString());
    return teams.signIn(s.id());
  }

  private MockResponse identityProvider(RecordedRequest r) {
    if (r.getTarget().equals("/jwks")) {
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
          .body(new String(keySet(), StandardCharsets.UTF_8)).build();
    }
    if (r.getTarget().equals("/token") && "POST".equals(r.getMethod())) {
      Map<String, String> form = LoopbackCallback.query(r.getBody().utf8());
      if (!form.get("code").equals("code-" + subject.get())
          || !B64.encode(Hashes.sha256(form.get("code_verifier"))).equals(codeChallenge.get())) {
        return json(400, TeamsJson.object().put("error", "invalid_grant"));
      }
      Instant now = Instant.now();
      ObjectNode claims = TeamsJson.object().put("iss", ISSUER).put("aud", CLIENT).put("sub", subject.get())
          .put("email", subject.get() + "@acme.test").put("email_verified", true).put("hd", "acme.test")
          .put("name", subject.get()).put("nonce", nonce.get()).put("iat", now.getEpochSecond())
          .put("exp", now.plusSeconds(3600).getEpochSecond());
      return json(200, TeamsJson.object().put("id_token", idToken(claims)).put("refresh_token", "idp-refresh-1")
          .put("token_type", "Bearer"));
    }
    return new MockResponse.Builder().code(404).build();
  }

  private MockResponse teamService(RecordedRequest r) {
    URI url = URI.create(r.getUrl().toString());
    String target = r.getTarget();
    String method = r.getMethod();
    if (method.equals("POST") && target.equals("/v1/auth/challenges")) {
      byte[] c = new byte[32];
      random.nextBytes(c);
      return json(201, TeamsJson.object().put("challenge", B64.encode(c)).put("expiresAt",
          Instant.now().plusSeconds(600).toString()));
    }
    if (method.equals("POST") && target.equals("/v1/auth/sessions")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      DeviceCertificates.Verified v = DeviceCertificates.verify(DeviceCertificates.Certificate.fromJson(
          body.get("certificate")), List.of(new IdentityProvider.Fixed("test", ISSUER, CLIENT, URI.create(
          idp.url("/jwks").toString()))), keySource(), DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL),
          Clock.systemUTC());
      Dpop.Proof proof = Dpop.verify(r.getHeaders().get("DPoP"), "POST", url, null, null, Instant.now());
      if (!proof.jkt().equals(v.deviceId())) {
        throw new IllegalStateException("DPoP key isn't the certificate's device key");
      }
      if (!body.get("device").path("platform").asString("").matches("darwin|win32|linux")) {
        throw new IllegalStateException("no platform");
      }
      enrolled.add(v.deviceId());
      deviceKeys.put(v.deviceId(), v.deviceKey());
      sessions.incrementAndGet();
      ObjectNode answer = TeamsJson.object();
      answer.set("session", tokens(1));
      answer.set("account", TeamsJson.object().put("id", "ac_" + v.identity().accountKey().replace(":", "_"))
          .put("provider", "test").put("accountKey", v.identity().accountKey()).put("organization", "acme.test")
          .put("email", v.identity().email()).put("name", v.identity().name()));
      answer.set("device", TeamsJson.object().put("id", v.deviceId()).put("state", "active"));
      return json(201, answer);
    }
    if (method.equals("POST") && target.equals("/v1/auth/tokens")) {
      return json(200, tokens(2));
    }
    String token = r.getHeaders().get("Authorization");
    if (token == null || !token.startsWith("DPoP gts_")) {
      return json(401, TeamsJson.object().put("code", "unauthorized").put("title", "Unauthorized"));
    }
    Dpop.verify(r.getHeaders().get("DPoP"), method, url, token.substring(5), null, Instant.now());
    if (method.equals("GET") && target.equals("/v1/orgs")) {
      ArrayNode list = TeamsJson.MAPPER.createArrayNode();
      orgs.values().forEach(list::add);
      if (list.isEmpty()) {
        list.addObject().put("id", "og_acme").put("kind", "company").put("name", "Acme").put("role", "owner");
      }
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
          .body(list.toString()).build();
    }
    if (method.equals("POST") && target.equals("/v1/orgs")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      ObjectNode org = TeamsJson.object().put("id", String.format("og_%022d", orgs.size() + 1))
          .put("kind", body.get("kind").asString()).put("name", body.get("name").asString()).put("role", "owner").put("allowExternal", false)
          .put("version", "1");
      org.putArray("sources").addObject().put("id", "src_1").put("provider", "test").put("domain", "acme.test");
      org.putArray("members").addObject().put("role", "owner").put("external", false).put("state", "active")
          .set("account", TeamsJson.object().put("id", "ac_test_alice").put("accountKey", "test:alice")
              .put("name", "alice").put("email", "alice@acme.test"));
      org.putArray("teams");
      orgs.put(org.get("id").asString(), org);
      return json(201, org);
    }
    if (target.matches("/v1/orgs/og_\\d{22}")) {
      ObjectNode org = orgs.get(target.substring("/v1/orgs/".length()));
      if (method.equals("PATCH")) {
        if (!("\"" + org.get("version").asString() + "\"").equals(r.getHeaders().get("If-Match"))) {
          return json(412, TeamsJson.object().put("code", "conflict").put("title", "Changed meanwhile"));
        }
        JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
        if (body.has("allowExternal")) {
          org.put("allowExternal", body.get("allowExternal").asBoolean());
        }
        org.put("version", String.valueOf(Long.parseLong(org.get("version").asString()) + 1));
      }
      return json(200, org);
    }
    if (method.equals("POST") && target.matches("/v1/orgs/og_\\d{22}/teams")) {
      ObjectNode org = orgs.get(target.split("/")[3]);
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      ObjectNode team = TeamsJson.object().put("id", String.format("tm_%022d", org.get("teams").size()))
          .put("org", org.get("id")
          .asString()).put("name", body.get("name").asString()).put("role", "admin");
      team.putArray("members");
      ((ArrayNode) org.get("teams")).add(team);
      return json(201, team);
    }
    if (method.equals("POST") && target.matches("/v1/orgs/og_\\d{22}/invitations")) {
      ObjectNode org = orgs.get(target.split("/")[3]);
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      for (JsonNode a : body.get("addresses")) {
        ((ArrayNode) org.get("members")).addObject().put("role", body.get("role").asString()).put("external",
            !a.asString().endsWith("@acme.test")).put("state", "active").set("account", TeamsJson.object()
                .put("id", "ac_" + a.asString().replaceAll("[^a-z]", ""))
                .put("accountKey", "test:" + a.asString().substring(0, a.asString().indexOf('@')))
                .put("email", a.asString()));
      }
      return new MockResponse.Builder().code(201).build();
    }
    if (method.equals("DELETE") && target.matches("/v1/orgs/og_\\d{22}/members/ac_\\w+")) {
      String[] parts = target.split("/");
      ObjectNode org = orgs.get(parts[3]);
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      Statements.Statement removal = Statements.verify(body.get("statement").asString(),
          Statements.Type.MEMBER_REMOVAL, id -> deviceKeys.get(id));
      // As the Team Service checks it: the statement names the member by the identity provider's account key.
      ArrayNode members = (ArrayNode) org.get("members");
      String key = null;
      for (JsonNode m : members) {
        if (m.path("account").path("id").asString("").equals(parts[5])) {
          key = m.path("account").path("accountKey").asString("");
        }
      }
      if (!removal.org().equals(parts[3]) || key == null
          || !key.equals(removal.payload().path("account").asString(""))) {
        throw new IllegalStateException("the removal statement names another account");
      }
      removals.add(parts[5]);
      for (int i = members.size() - 1; i >= 0; i--) {
        if (members.get(i).path("account").path("id").asString("").equals(parts[5])) {
          members.remove(i);
        }
      }
      return new MockResponse.Builder().code(204).build();
    }
    if (method.equals("DELETE") && target.equals("/v1/auth/sessions/current")) {
      signOuts.incrementAndGet();
      return new MockResponse.Builder().code(204).build();
    }
    return json(404, TeamsJson.object().put("code", "not-found").put("title", "Not found"));
  }

  private static ObjectNode tokens(int n) {
    Instant now = Instant.now();
    return TeamsJson.object().put("accessToken", "gts_access" + n).put("accessExpiresAt",
        now.plus(Duration.ofMinutes(10)).toString()).put("refreshToken", "gtr_refresh" + n)
        .put("refreshExpiresAt", now.plus(Duration.ofDays(30)).toString())
        .put("revalidateBy", now.plus(Duration.ofHours(24)).toString());
  }

  private static MockResponse json(int code, JsonNode body) {
    return new MockResponse.Builder().code(code).addHeader("Content-Type", "application/json")
        .body(body.toString()).build();
  }

  private IdTokens.KeySource keySource() {
    Map<String, RSAPublicKey> keys = IdTokens.parseKeySet(keySet());
    return (uri, kid) -> keys.get(kid);
  }

  private byte[] keySet() {
    RSAPublicKey pub = (RSAPublicKey) rsa.getPublic();
    ObjectNode doc = TeamsJson.object();
    doc.putArray("keys").addObject().put("kty", "RSA").put("use", "sig").put("kid", "k1").put("alg", "RS256")
        .put("n", B64.encode(unsigned(pub.getModulus()))).put("e", B64.encode(unsigned(pub.getPublicExponent())));
    return Jcs.bytes(doc);
  }

  private String idToken(ObjectNode claims) {
    ObjectNode header = TeamsJson.object().put("alg", "RS256").put("kid", "k1").put("typ", "JWT");
    String input = B64.encode(Jcs.bytes(header)) + "." + B64.encode(Jcs.bytes(claims));
    try {
      Signature s = Signature.getInstance("SHA256withRSA");
      s.initSign(rsa.getPrivate());
      s.update(input.getBytes(StandardCharsets.US_ASCII));
      return input + "." + B64.encode(s.sign());
    } catch (java.security.GeneralSecurityException e) {
      throw new IllegalStateException(e);
    }
  }

  private static byte[] unsigned(BigInteger v) {
    byte[] b = v.toByteArray();
    return b[0] == 0 ? java.util.Arrays.copyOfRange(b, 1, b.length) : b;
  }
}
