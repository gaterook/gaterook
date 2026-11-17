package com.gaterook.core.teams;

import com.gaterook.core.platform.LoopbackCallback;
import com.gaterook.core.teams.internal.PeerLink;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Dpop;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.IdTokens;
import com.gaterook.teams.protocol.IdentityProvider;
import com.gaterook.teams.protocol.Jcs;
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
import java.security.interfaces.ECPublicKey;
import java.security.interfaces.RSAPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import mockwebserver3.Dispatcher;
import mockwebserver3.MockResponse;
import mockwebserver3.MockWebServer;
import mockwebserver3.RecordedRequest;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * A fake identity provider and a fake Team Service for integration tests of team features: ID tokens with the nonce
 * a sign-in asked for, enrollment that checks the device certificate and the DPoP proof, and the share routes, which
 * record what the core sent and answer with what a test prepared. Problems the fakes find are collected in
 * {@link #problems}.
 */
final class TeamWorld implements AutoCloseable {

  static final String ISSUER = "https://idp.test";
  static final String CLIENT = "gaterook-test";
  static final String ORG = "og_acme00000000000000000000";

  final MockWebServer idp = new MockWebServer();
  final MockWebServer service = new MockWebServer();
  final List<String> problems = new CopyOnWriteArrayList<>();
  final Map<String, ECPublicKey> deviceKeys = new ConcurrentHashMap<>();
  final Map<String, String> offers = new ConcurrentHashMap<>();
  final Map<String, ArrayNode> requests = new ConcurrentHashMap<>();
  final Map<String, String> approvals = new ConcurrentHashMap<>();
  final List<String> revocations = new CopyOnWriteArrayList<>();
  final Map<String, ObjectNode> proxies = new ConcurrentHashMap<>();
  final Map<String, ObjectNode> enrollCertificates = new ConcurrentHashMap<>();
  /** The organization's name as the Team Service reports it: nothing vouches for it. */
  volatile String orgName = "Acme";
  final SecureRandom random = new SecureRandom();
  private final HttpClient browser = HttpClient.newHttpClient();
  private final KeyPair rsa;
  private volatile String subject = "alice";
  private volatile String nonce;
  private volatile String codeChallenge;

  TeamWorld() throws Exception {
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

  TestCore start(String name) {
    return TestCore.start(name, "--gateway.teams.url=" + service.url("/"), "--gateway.teams.test.enabled=true",
        "--gateway.teams.test.issuer=" + ISSUER, "--gateway.teams.test.client-id=" + CLIENT,
        "--gateway.teams.test.key-set=" + idp.url("/jwks"), "--gateway.teams.test.authorize=" + idp.url("/authorize"),
        "--gateway.teams.test.token=" + idp.url("/token"));
  }

  /** Signs {@code core} in as {@code sub}@acme.test, the browser's part included. */
  Teams.SignIn signIn(TestCore core, String sub) throws Exception {
    subject = sub;
    Teams teams = core.bean(Teams.class);
    Teams.SignIn s = teams.startSignIn("test", false);
    Map<String, String> q = LoopbackCallback.query(URI.create(teams.signInPage(s.id())).getRawQuery());
    nonce = q.get("nonce");
    codeChallenge = q.get("code_challenge");
    browser.send(HttpRequest.newBuilder(URI.create(q.get("redirect_uri") + "?code=code-" + sub + "&state="
        + URLEncoder.encode(q.get("state"), StandardCharsets.UTF_8))).build(), HttpResponse.BodyHandlers.ofString());
    return teams.signIn(s.id());
  }

  /** An {@code accept} certificate of {@code key} for {@code sub}@acme.test, made for request {@code ctx}. */
  DeviceCertificates.Certificate certificate(DeviceKey key, String sub, String ctx) {
    ObjectNode cic = Cic.create(Cic.Purpose.ACCEPT, key.publicKey(), ctx, Instant.now(), random);
    Instant now = Instant.now();
    ObjectNode claims = TeamsJson.object().put("iss", ISSUER).put("aud", CLIENT).put("sub", sub)
        .put("email", sub + "@acme.test").put("email_verified", true).put("hd", "acme.test").put("name", sub)
        .put("nonce", Cic.nonce(cic)).put("iat", now.getEpochSecond()).put("exp", now.plusSeconds(3600)
            .getEpochSecond());
    return DeviceCertificates.create(key, idToken(claims), cic);
  }

  /** An {@code enroll} certificate of {@code key} for {@code sub}@acme.test, as the Team Service keeps it. */
  void enroll(DeviceKey key, String sub) {
    ObjectNode cic = Cic.create(Cic.Purpose.ENROLL, key.publicKey(), "ch_" + sub + "_challenge0001", Instant.now(),
        random);
    Instant now = Instant.now();
    ObjectNode claims = TeamsJson.object().put("iss", ISSUER).put("aud", CLIENT).put("sub", sub)
        .put("email", sub + "@acme.test").put("email_verified", true).put("hd", "acme.test").put("name", sub)
        .put("nonce", Cic.nonce(cic)).put("iat", now.getEpochSecond()).put("exp", now.plusSeconds(3600)
            .getEpochSecond());
    enrollCertificates.put(key.id(), DeviceCertificates.create(key, idToken(claims), cic).toJson());
    deviceKeys.put(key.id(), key.publicKey());
  }

  /** A teammate's request to {@code share}, as the Team Service lists it to the source. */
  void request(String share, DeviceKey key, String sub, String requestId) {
    DeviceCertificates.Certificate cert = certificate(key, sub, requestId);
    ObjectNode body = TeamsJson.object().put("share", share).put("request", requestId)
        .put("address", sub + "@acme.test");
    Statements.Statement request = Statements.sign(key, Statements.Type.ACCESS_REQUEST, ORG, null, body,
        Instant.now(), random);
    ObjectNode r = TeamsJson.object().put("id", requestId).put("request", request.jws()).put("state", "pending");
    r.set("certificate", cert.toJson());
    requests.computeIfAbsent(share, k -> TeamsJson.MAPPER.createArrayNode()).add(r);
  }

  @Override
  public void close() {
    idp.close();
    service.close();
  }

  private MockResponse identityProvider(RecordedRequest r) {
    if (r.getTarget().equals("/jwks")) {
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
          .body(new String(keySet(), StandardCharsets.UTF_8)).build();
    }
    if (r.getTarget().equals("/token") && "POST".equals(r.getMethod())) {
      Map<String, String> form = LoopbackCallback.query(r.getBody().utf8());
      if (!form.get("code").equals("code-" + subject)
          || !B64.encode(Hashes.sha256(form.get("code_verifier"))).equals(codeChallenge)) {
        return json(400, TeamsJson.object().put("error", "invalid_grant"));
      }
      Instant now = Instant.now();
      ObjectNode claims = TeamsJson.object().put("iss", ISSUER).put("aud", CLIENT).put("sub", subject)
          .put("email", subject + "@acme.test").put("email_verified", true).put("hd", "acme.test")
          .put("name", subject).put("nonce", nonce).put("iat", now.getEpochSecond())
          .put("exp", now.plusSeconds(3600).getEpochSecond());
      return json(200, TeamsJson.object().put("id_token", idToken(claims)).put("refresh_token", "idp-refresh-1"));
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
          body.get("certificate")), List.of(new IdentityProvider.Fixed("test", ISSUER, CLIENT,
              URI.create(idp.url("/jwks").toString()))), keySource(),
          DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), Clock.systemUTC());
      Dpop.Proof proof = Dpop.verify(r.getHeaders().get("DPoP"), "POST", url, null, null, Instant.now());
      if (!proof.jkt().equals(v.deviceId())) {
        throw new IllegalStateException("DPoP key isn't the certificate's device key");
      }
      deviceKeys.put(v.deviceId(), v.deviceKey());
      ObjectNode answer = TeamsJson.object();
      answer.set("session", tokens());
      answer.set("account", TeamsJson.object().put("id", "ac_" + v.identity().accountKey().replace(":", "_"))
          .put("provider", "test").put("accountKey", v.identity().accountKey()).put("organization", "acme.test")
          .put("email", v.identity().email()).put("name", v.identity().name()));
      answer.set("device", TeamsJson.object().put("id", v.deviceId()).put("state", "active"));
      return json(201, answer);
    }
    if (method.equals("POST") && target.equals("/v1/auth/tokens")) {
      return json(200, tokens());
    }
    String token = r.getHeaders().get("Authorization");
    if (token == null || !token.startsWith("DPoP gts_")) {
      return json(401, TeamsJson.object().put("code", "unauthorized").put("title", "Unauthorized"));
    }
    Dpop.Proof proof = Dpop.verify(r.getHeaders().get("DPoP"), method, url, token.substring(5), null, Instant.now());
    if (method.equals("POST") && target.equals("/v1/shares")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      Statements.Statement offer = Statements.verify(body.get("offer").asString(), Statements.Type.OFFER,
          id -> id.equals(proof.jkt()) ? deviceKeys.get(id) : null);
      offers.put(offer.payload().get("share").asString(), offer.jws());
      return json(201, TeamsJson.object().put("id", offer.payload().get("share").asString()));
    }
    if (method.equals("GET") && target.matches("/v1/shares/sh_[A-Za-z0-9_-]{22}/requests")) {
      ArrayNode list = requests.getOrDefault(target.split("/")[3], TeamsJson.MAPPER.createArrayNode());
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
          .body(list.toString()).build();
    }
    if (method.equals("POST") && target.matches("/v1/requests/req_[a-z0-9]{12}/approval")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      Statements.Statement approval = Statements.verify(body.get("approval").asString(), Statements.Type.APPROVAL,
          id -> id.equals(proof.jkt()) ? deviceKeys.get(id) : null);
      String grant = approval.payload().get("grant").asString();
      if (!grant.matches("gr_[A-Za-z0-9_-]{22}") || approvals.containsKey(grant)
          || !target.contains(approval.payload().get("request").asString())) {
        throw new IllegalStateException("bad approval");
      }
      approvals.put(grant, approval.jws());
      return json(201, TeamsJson.object().put("id", grant));
    }
    if (method.equals("POST") && target.equals("/v1/revocations")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      Statements.Statement revocation = Statements.verify(body.get("revocation").asString(),
          Statements.Type.REVOCATION, id -> id.equals(proof.jkt()) ? deviceKeys.get(id) : null);
      JsonNode grants = revocation.payload().path("grants");
      revocations.add(grants.isArray() && !grants.isEmpty() ? grants.get(0).asString()
          : revocation.payload().get("share").asString());
      return new MockResponse.Builder().code(204).build();
    }
    if (method.equals("GET") && target.equals("/v1/orgs")) {
      ArrayNode list = TeamsJson.MAPPER.createArrayNode();
      list.addObject().put("id", ORG).put("kind", "company").put("name", orgName).put("role", "member")
          .put("version", "1");
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
          .body(list.toString()).build();
    }
    if (method.equals("GET") && target.equals("/v1/org-invitations")) {
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json").body("[]").build();
    }
    if (method.equals("GET") && target.equals("/v1/orgs/" + ORG)) {
      return json(200, TeamsJson.object().put("id", ORG).put("kind", "company").put("name", orgName)
          .put("role", "member").put("version", "1"));
    }
    if (method.equals("GET") && target.equals("/v1/orgs/" + ORG + "/proxies")) {
      ArrayNode list = TeamsJson.MAPPER.createArrayNode();
      proxies.values().forEach(list::add);
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
          .body(list.toString()).build();
    }
    if (method.equals("POST") && target.matches("/v1/orgs/" + ORG + "/proxies/ac_[A-Za-z0-9_]+/acceptance")) {
      String account = target.split("/")[5];
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      Statements.Statement acceptance = Statements.verify(body.get("acceptance").asString(),
          Statements.Type.PROXY_ACCEPTANCE, id -> id.equals(proof.jkt()) ? deviceKeys.get(id) : null);
      ObjectNode p = proxies.get(account);
      if (p == null || !acceptance.payload().get("account").asString().equals(account)) {
        throw new IllegalStateException("no designation for " + account);
      }
      p.put("state", "active").put("acceptance", acceptance.jws()).put("device", acceptance.signer());
      return json(200, p);
    }
    if (method.equals("DELETE") && target.matches("/v1/orgs/" + ORG + "/proxies/ac_[A-Za-z0-9_]+")) {
      ObjectNode p = proxies.get(target.split("/")[5]);
      if (p != null) {
        p.put("state", "withdrawn");
      }
      return new MockResponse.Builder().code(204).build();
    }
    if (method.equals("GET") && target.matches("/v1/devices/[A-Za-z0-9_-]{8,64}/certificates")) {
      ObjectNode cert = enrollCertificates.get(target.split("/")[3]);
      if (cert == null) {
        return json(404, TeamsJson.object().put("code", "not-found").put("title", "Not found"));
      }
      ObjectNode answer = TeamsJson.object();
      answer.set("enroll", cert);
      answer.putNull("reconfirm");
      return json(200, answer);
    }
    if (method.equals("DELETE") && target.equals("/v1/auth/sessions/current")) {
      return new MockResponse.Builder().code(204).build();
    }
    return json(404, TeamsJson.object().put("code", "not-found").put("title", "Not found"));
  }

  private static ObjectNode tokens() {
    Instant now = Instant.now();
    return TeamsJson.object().put("accessToken", "gts_access").put("accessExpiresAt",
        now.plus(Duration.ofMinutes(10)).toString()).put("refreshToken", "gtr_refresh")
        .put("refreshExpiresAt", now.plus(Duration.ofDays(30)).toString())
        .put("revalidateBy", now.plus(Duration.ofHours(24)).toString());
  }

  static MockResponse json(int code, JsonNode body) {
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

  String idToken(ObjectNode claims) {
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

  /** Two ends of an in-memory link that keeps order and delivers on a thread of its own, as a data channel does. */
  static final class Pipe implements PeerLink {
    private final ExecutorService out = Executors.newSingleThreadExecutor(Thread.ofVirtual().factory());
    private Pipe other;
    private volatile Consumer<byte[]> receiver;
    private volatile Consumer<String> closed;
    private volatile boolean done;

    static Pipe[] pair() {
      Pipe a = new Pipe();
      Pipe b = new Pipe();
      a.other = b;
      b.other = a;
      return new Pipe[] {a, b};
    }

    @Override
    public void send(byte[] message) {
      if (!done) {
        out.execute(() -> other.deliver(message.clone()));
      }
    }

    private void deliver(byte[] message) {
      Consumer<byte[]> r = receiver;
      if (!done && r != null) {
        r.accept(message);
      }
    }

    @Override
    public void onReceive(Consumer<byte[]> receiver) {
      this.receiver = receiver;
    }

    @Override
    public void onClose(Consumer<String> closed) {
      this.closed = closed;
    }

    @Override
    public void close(String reason) {
      if (!done) {
        done = true;
        out.shutdown();
        other.peerClosed(reason);
      }
    }

    private void peerClosed(String reason) {
      if (!done) {
        done = true;
        out.shutdown();
        Consumer<String> c = closed;
        if (c != null) {
          c.accept(reason);
        }
      }
    }
  }
}
