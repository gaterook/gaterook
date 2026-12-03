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
import com.gaterook.teams.protocol.OrgSigner;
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
 *
 * <p>The fake checks signed statements as the Team Service does, not as the core happens to write them: a person is
 * named by the identity provider's account key (never by the service's {@code ac_…} id), a revocation names its
 * grants or {@code "all"}, a designation says until when it holds, and an acceptance names the device that signs it.
 */
final class TeamWorld implements AutoCloseable {

  static final String ISSUER = "https://idp.test";
  static final String CLIENT = "gaterook-test";
  /** The organization most tests share in: a company a test admin's key made, kept as a real log. */
  final DeviceKey rootKey;
  final String org;
  /**
   * Whether a person who signs in joins {@link #org} at once, admitted from the computer they signed in on and made
   * an admin, and their computer follows it. Off for tests of joining itself.
   */
  volatile boolean joinOnSignIn = true;

  final MockWebServer idp = new MockWebServer();
  final MockWebServer service = new MockWebServer();
  final List<String> problems = new CopyOnWriteArrayList<>();
  final Map<String, ECPublicKey> deviceKeys = new ConcurrentHashMap<>();
  final Map<String, String> offers = new ConcurrentHashMap<>();
  private final Map<String, String> anchoredOffers = new ConcurrentHashMap<>();
  final Map<String, ArrayNode> requests = new ConcurrentHashMap<>();
  final Map<String, String> approvals = new ConcurrentHashMap<>();
  final List<String> revocations = new CopyOnWriteArrayList<>();
  /** The signed revocations as they were posted. */
  final List<String> revocationStatements = new CopyOnWriteArrayList<>();
  final Map<String, ObjectNode> proxies = new ConcurrentHashMap<>();
  final Map<String, ObjectNode> enrollCertificates = new ConcurrentHashMap<>();
  /** The latest reconfirmation of each device, as it posted it. */
  final Map<String, ObjectNode> reconfirmCertificates = new ConcurrentHashMap<>();
  /**
   * Whether the service hands out the devices' sign-in certificates. Off, a host learns of a newer confirmation only
   * from a reconfirmation, as when someone's latest sign-in is as old as what the host already holds.
   */
  volatile boolean signInCertificates = true;
  /** Whether the service passes a share's new version on as {@code share.version} events. */
  volatile boolean versionEvents = true;
  /** The policy's reconfirm.days for every environment. */
  volatile int reconfirmDays = 30;
  /** The organization's members: the service's account id of each, and the identity provider's key behind it. */
  final Map<String, String> members = new ConcurrentHashMap<>();
  /** Account keys of members an admin removed, and devices their owners removed. */
  final List<String> removedMembers = new CopyOnWriteArrayList<>();
  final List<String> removedDevices = new CopyOnWriteArrayList<>();
  /** The revocation that removed each device, and the device that signed it. */
  final Map<String, String[]> revocationOf = new ConcurrentHashMap<>();
  /** The signed-in person's role in the organization. */
  volatile String role = "member";
  /** What each account (by the identity provider's key) is to the organization, as the service says it. */
  final Map<String, String> access = new ConcurrentHashMap<>();
  /** The Workspace domain the identity provider reports; {@code null}: a personal account. */
  volatile String domain = "acme.test";
  /**
   * The domain of the address the identity provider vouches for, when it isn't {@link #domain}: a Workspace user of a
   * secondary domain, or an account whose organization says nothing of its address.
   */
  volatile String mailDomain;
  /** While set, the service wants the identity provider to vouch again before it answers anything else. */
  final java.util.concurrent.atomic.AtomicBoolean revalidationRequired = new java.util.concurrent.atomic.AtomicBoolean();
  final java.util.concurrent.atomic.AtomicInteger revalidations = new java.util.concurrent.atomic.AtomicInteger();
  /** How long after a revalidation the service wants the next one (its gaterook.teams.session.revalidation). */
  volatile Duration revalidation = Duration.ofHours(24);
  /** The organization's name as the Team Service reports it: nothing vouches for it. */
  volatile String orgName = "Acme";
  /** Each enrolled device's account (the identity provider's key) and the address its provider vouched for. */
  final Map<String, String> accountOfDevice = new ConcurrentHashMap<>();
  final Map<String, String> addressOfAccount = new ConcurrentHashMap<>();
  /** The Workspace domain each account's certificate names; an account of a personal address has none. */
  final Map<String, String> organizationOfAccount = new ConcurrentHashMap<>();
  /** Invitations by id: {@code {id, share, address, state}}; made when a share is offered. */
  final Map<String, ObjectNode> invitations = new ConcurrentHashMap<>();
  /** The device that offered each share. */
  final Map<String, String> originOfShare = new ConcurrentHashMap<>();
  /** The shares whose offer their source replaced, once for each replacement. */
  final List<String> offerUpdates = new CopyOnWriteArrayList<>();
  /** Grants the service no longer serves, with the state it reports for them ({@code revoked}, {@code ended}). */
  final Map<String, String> endedGrants = new ConcurrentHashMap<>();
  /** What the service answers instead of taking an acceptance, when set: a problem code. */
  volatile String refuseAcceptance;
  /** The realtime connections, by device; what was pushed to each device, by event id. */
  final Map<String, okhttp3.WebSocket> sockets = new ConcurrentHashMap<>();
  /** Upgrades of the realtime channel, per device. */
  final Map<String, java.util.concurrent.atomic.AtomicInteger> upgrades = new ConcurrentHashMap<>();
  /** While set, an upgrade is answered 503 with this Retry-After: the service holds as many channels as it will. */
  volatile String busyRetryAfter;
  final Map<String, List<ObjectNode>> pushed = new ConcurrentHashMap<>();
  /** Rendezvous the service made: the initiator's and the responder's device. */
  final Map<String, String[]> peerSessions = new ConcurrentHashMap<>();
  /** Every session the service arranged, open or ended since, by id: initiator and responder. */
  final Map<String, String[]> startedSessions = new ConcurrentHashMap<>();
  /** Sessions ended at the service, as {@code session:reason}, in order. */
  final List<String> sessionEnds = new CopyOnWriteArrayList<>();
  /** Open sessions one device may have started at once, as the service's limit per account counts them. */
  volatile int openSessionLimit = Integer.MAX_VALUE;
  /** Transport policy returned for new rendezvous. */
  volatile String peerTransport = "auto";
  /** Optional ICE configuration for the initiator alone. Both sides otherwise receive the fixture servers. */
  volatile ArrayNode initiatorIceServers;
  /** How long a rendezvous, and with it its TURN credentials, lasts. */
  volatile Duration peerSessionLife = Duration.ofMinutes(10);
  /** While set, the service takes no rendezvous: the account has too many open. */
  volatile boolean tooManyPeerSessions;
  final java.util.concurrent.atomic.AtomicInteger refusedPeerSessions = new java.util.concurrent.atomic.AtomicInteger();
  /** Signals the service relayed, as text: what a Team Service gets to see of a session. */
  final List<String> relayedSignals = new CopyOnWriteArrayList<>();
  /** While set, the service pushes nothing: a device that is offline, or a service that withholds. */
  volatile boolean silent;
  /** The latest lease of each copy grant, and its sequence, as the source's device posted it. */
  final Map<String, String> leases = new ConcurrentHashMap<>();
  final Map<String, Long> leaseSequences = new ConcurrentHashMap<>();
  /** While set, the service takes no lease: a source that can't renew, or a service that withholds them. */
  volatile boolean refuseLeases;
  /** Receipts as they were posted, and who posted each (the device of the proof). */
  final List<String> receipts = new CopyOnWriteArrayList<>();
  final List<String> receiptPosters = new CopyOnWriteArrayList<>();
  /** Version announcements: {@code share:version:widens}. */
  final List<String> versions = new CopyOnWriteArrayList<>();
  /** The organizations the service keeps as logs (docs/teams.md §11). */
  final FakeOrgLogs logs = new FakeOrgLogs(this);
  /** The organization log's version each device last told in its requests' header. */
  final Map<String, Integer> logVersions = new ConcurrentHashMap<>();
  /** Computers that count as running an older GateRook, whatever they send: a member who didn't update yet. */
  final java.util.Set<String> olderComputers = ConcurrentHashMap.newKeySet();
  /** How many members an organization may have. */
  volatile int memberLimit = 5;
  volatile int offerUpdateStatus;
  final Map<String, ObjectNode> roleRequests = new ConcurrentHashMap<>();
  /** The hashes of the accept certificates each device posted with its requests. */
  final Map<String, List<String>> acceptCertificateHashes = new ConcurrentHashMap<>();
  /** Organization invitations their people declined, by the id of the operation that invited them. */
  final List<String> declinedInvitations = new CopyOnWriteArrayList<>();
  /** The names of devices, where a test gave one. */
  final Map<String, String> deviceNames = new ConcurrentHashMap<>();
  private final java.util.concurrent.atomic.AtomicLong eventIds = new java.util.concurrent.atomic.AtomicLong();
  private final java.util.concurrent.atomic.AtomicInteger rendezvousIds = new java.util.concurrent.atomic.AtomicInteger();
  private final java.util.concurrent.atomic.AtomicInteger invitationIds = new java.util.concurrent.atomic.AtomicInteger();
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
    rootKey = DeviceKey.generate(random);
    enroll(rootKey, "root");
    org = logs.found(rootKey, "root", "Acme");
  }

  /** The hash of the default organization's genesis entry: what a computer pins to follow it. */
  String genesis() {
    return logs.org(org).entries.getFirst().hash();
  }

  /**
   * {@code sub}, signed in on {@code core}, joins the default organization: the test admin admits the computer they
   * signed in on, and, with {@code admin}, puts it into the root set; the core then follows the organization.
   */
  void join(TestCore core, String sub, boolean admin) {
    String device = core.bean(Teams.class).status().device().id();
    logs.admit(org, OrgSigner.of(rootKey), sub, device);
    if (admin) {
      logs.makeAdmin(org, OrgSigner.of(rootKey), sub, device);
    }
    core.bean(com.gaterook.core.teams.internal.OrgLogs.class).follow(org, genesis());
  }

  /** The test admin takes {@code sub}'s computers out of the root set: they are a client from now on. */
  void makeClient(String sub) {
    logs.makeClient(org, OrgSigner.of(rootKey), sub);
  }

  TestCore start(String name) {
    return TestCore.start(name, coreArgs());
  }

  TestCore reopen(java.nio.file.Path home) {
    return TestCore.reopen(home, coreArgs());
  }

  /** The organization log's version a device reads, as the service knows it: what it last told, 1 before. */
  int logVersion(String device) {
    return olderComputers.contains(device) ? 1 : logVersions.getOrDefault(device, 1);
  }

  private String[] coreArgs() {
    return new String[]{"--gateway.teams.url=" + service.url("/"), "--gateway.teams.test.enabled=true",
        "--gateway.teams.test.issuer=" + ISSUER, "--gateway.teams.test.client-id=" + CLIENT,
        "--gateway.teams.test.key-set=" + idp.url("/jwks"), "--gateway.teams.test.authorize=" + idp.url("/authorize"),
        "--gateway.teams.test.token=" + idp.url("/token"), "--gateway.teams.checkpoint-keys=" + logs.pin()};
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
    members.put("ac_test_" + sub, "test:" + sub);
    Teams.SignIn done = teams.signIn(s.id());
    if (joinOnSignIn && "signed-in".equals(done.state()) && !logs.state(org).member("test:" + sub)) {
      join(core, sub, true);
    }
    return done;
  }

  /**
   * The browser's part of a confirmation the signed-in person started (accepting a share): {@code sub} confirms at
   * the identity provider, which commits to the device key through the nonce.
   */
  Teams.SignIn confirm(TestCore core, String sub, Teams.SignIn flow) throws Exception {
    subject = sub;
    Teams teams = core.bean(Teams.class);
    Map<String, String> q = LoopbackCallback.query(URI.create(teams.signInPage(flow.id())).getRawQuery());
    nonce = q.get("nonce");
    codeChallenge = q.get("code_challenge");
    browser.send(HttpRequest.newBuilder(URI.create(q.get("redirect_uri") + "?code=code-" + sub + "&state="
        + URLEncoder.encode(q.get("state"), StandardCharsets.UTF_8))).build(), HttpResponse.BodyHandlers.ofString());
    return teams.signIn(flow.id());
  }

  /** Pushes an event to one device over its realtime connection, as the service does. */
  void push(String device, String type, ObjectNode data) {
    ObjectNode event = TeamsJson.object().put("id", eventIds.incrementAndGet()).put("type", type);
    event.set("data", data.deepCopy());
    pushed.computeIfAbsent(device, k -> new CopyOnWriteArrayList<>()).add(event);
    okhttp3.WebSocket socket = sockets.get(device);
    if (socket != null && !silent) {
      socket.send(event.toString());
    }
  }

  /** Another connection of {@code device} took its realtime channel: the service closes this one with 4001. */
  void takeOver(String device) {
    okhttp3.WebSocket socket = sockets.get(device);
    if (socket != null) {
      socket.close(4001, "replaced");
    }
  }


  /** Pushes an event to every device of an account. */
  void pushAccount(String accountKey, String type, ObjectNode data) {
    accountOfDevice.forEach((device, account) -> {
      if (account.equals(accountKey)) {
        push(device, type, data);
      }
    });
  }

  /** The account that offered {@code share}. */
  private String sourceOf(String share) {
    return accountOfDevice.get(originOfShare.get(share));
  }

  /** The accounts that have a grant with {@code device}, either way round. */
  private java.util.Set<String> counterparts(String device) {
    java.util.Set<String> out = new java.util.LinkedHashSet<>();
    for (String approval : approvals.values()) {
      ObjectNode p = TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(approval, 16384).payload(), 16384,
          "approval");
      String share = p.path("share").asString("");
      if (device.equals(p.path("recipient").path("device").asString(""))) {
        out.add(sourceOf(share));
      }
      if (device.equals(originOfShare.get(share))) {
        out.add(p.path("recipient").path("account").asString(""));
      }
    }
    out.remove(null);
    out.remove("");
    return out;
  }

  /** The id of the invitation of {@code address} to {@code share}. */
  String invitation(String share, String address) {
    return invitations.values().stream().filter(i -> share.equals(i.path("share").asString())
        && address.equals(i.path("address").asString())).map(i -> i.path("id").asString()).findFirst()
        .orElseThrow(() -> new AssertionError("No invitation of " + address + " to " + share));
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
    enroll(key, sub, "acme.test");
  }

  /** An {@code enroll} certificate of {@code key} for {@code sub} of Workspace domain {@code hd}. */
  void enroll(DeviceKey key, String sub, String hd) {
    ObjectNode cic = Cic.create(Cic.Purpose.ENROLL, key.publicKey(), "ch_" + sub + "_challenge0001", Instant.now(),
        random);
    Instant now = Instant.now();
    ObjectNode claims = TeamsJson.object().put("iss", ISSUER).put("aud", CLIENT).put("sub", sub)
        .put("email", sub + "@" + hd).put("email_verified", true).put("hd", hd).put("name", sub)
        .put("nonce", Cic.nonce(cic)).put("iat", now.getEpochSecond()).put("exp", now.plusSeconds(3600)
            .getEpochSecond());
    enrollCertificates.put(key.id(), DeviceCertificates.create(key, idToken(claims), cic).toJson());
    deviceKeys.put(key.id(), key.publicKey());
    members.put("ac_test_" + sub, "test:" + sub);
    accountOfDevice.put(key.id(), "test:" + sub);
    addressOfAccount.put("test:" + sub, sub + "@" + hd);
    organizationOfAccount.put("test:" + sub, hd);
    // Somebody whose computer a test holds the key of is a member of the default organization, admitted from that
    // computer: a client, as most people are.
    if (org != null && joinOnSignIn && !logs.state(org).member("test:" + sub)
        && logs.state(org).attested(key.id(), Instant.now()).isEmpty()) {
      logs.admit(org, OrgSigner.of(rootKey), sub, key.id());
    }
  }

  /** The hash of the enrollment certificate the service holds for a device. */
  String enrollHash(String device) {
    return DeviceCertificates.Certificate.fromJson(enrollCertificates.get(device)).hash();
  }

  /** A teammate's request to {@code share}, as the Team Service lists it to the source. */
  void request(String share, DeviceKey key, String sub, String requestId) {
    // Whoever asks signed in on that computer first.
    if (!deviceKeys.containsKey(key.id())) {
      enroll(key, sub);
    }
    DeviceCertificates.Certificate cert = certificate(key, sub, requestId);
    acceptCertificateHashes.computeIfAbsent(key.id(), k -> new CopyOnWriteArrayList<>()).add(cert.hash());
    ObjectNode body = TeamsJson.object().put("share", share).put("request", requestId)
        .put("address", sub + "@acme.test");
    Statements.Statement request = Statements.sign(key, Statements.Type.ACCESS_REQUEST, org, null, body,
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
      Instant now = Instant.now();
      String hd = domain;
      ObjectNode claims = TeamsJson.object().put("iss", ISSUER).put("aud", CLIENT).put("sub", subject)
          .put("email", subject + "@" + (mailDomain != null ? mailDomain : hd == null ? "mail.test" : hd))
          .put("email_verified", true)
          .put("name", subject).put("iat", now.getEpochSecond()).put("exp", now.plusSeconds(3600).getEpochSecond());
      if (hd != null) {
        claims.put("hd", hd);
      }
      if ("refresh_token".equals(form.get("grant_type"))) {
        // Revalidation: a fresh ID token for the refresh token the sign-in returned.
        if (!"idp-refresh-1".equals(form.get("refresh_token"))) {
          return json(400, TeamsJson.object().put("error", "invalid_grant"));
        }
        return json(200, TeamsJson.object().put("id_token", idToken(claims)));
      }
      if (!("code-" + subject).equals(form.get("code")) || form.get("code_verifier") == null
          || !B64.encode(Hashes.sha256(form.get("code_verifier"))).equals(codeChallenge)) {
        return json(400, TeamsJson.object().put("error", "invalid_grant"));
      }
      claims.put("nonce", nonce);
      return json(200, TeamsJson.object().put("id_token", idToken(claims)).put("refresh_token", "idp-refresh-1"));
    }
    return new MockResponse.Builder().code(404).build();
  }

  private MockResponse teamService(RecordedRequest r) {
    URI url = URI.create(r.getUrl().toString());
    String target = r.getTarget();
    String method = r.getMethod();
    if (method.equals("GET") && target.equals("/.well-known/gaterook-teams-keys")) {
      return logs.keys();
    }
    if (method.equals("POST") && target.equals("/v1/auth/challenges")) {
      byte[] c = new byte[32];
      random.nextBytes(c);
      return json(201, TeamsJson.object().put("challenge", B64.encode(c)).put("expiresAt",
          Instant.now().plusSeconds(600).toString()));
    }
    if (method.equals("POST") && target.equals("/v1/auth/sessions")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      DeviceCertificates.Certificate cert = DeviceCertificates.Certificate.fromJson(body.get("certificate"));
      DeviceCertificates.Verified v = DeviceCertificates.verify(cert, List.of(new IdentityProvider.Fixed("test", ISSUER, CLIENT,
              URI.create(idp.url("/jwks").toString()))), keySource(),
          DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), Clock.systemUTC());
      Dpop.Proof proof = Dpop.verify(r.getHeaders().get("DPoP"), "POST", url, null, null, Instant.now());
      if (!proof.jkt().equals(v.deviceId())) {
        throw new IllegalStateException("DPoP key isn't the certificate's device key");
      }
      deviceKeys.put(v.deviceId(), v.deviceKey());
      accountOfDevice.put(v.deviceId(), v.identity().accountKey());
      if (v.identity().email() != null) {
        addressOfAccount.put(v.identity().accountKey(), v.identity().email());
      }
      if (v.identity().ownOrganization() != null) {
        organizationOfAccount.put(v.identity().accountKey(), v.identity().ownOrganization());
      } else {
        organizationOfAccount.remove(v.identity().accountKey());
      }
      // The certificate a counterpart of a share, a request or a grant may read.
      enrollCertificates.put(v.deviceId(), (ObjectNode) body.get("certificate").deepCopy());
      ObjectNode answer = TeamsJson.object();
      answer.set("session", tokens());
      answer.set("account", TeamsJson.object().put("id", "ac_" + v.identity().accountKey().replace(":", "_"))
          .put("provider", "test").put("accountKey", v.identity().accountKey())
          .put("organization", v.identity().organization()).put("email", v.identity().email())
          .put("name", v.identity().name()));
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
    String logVersion = r.getHeaders().get(com.gaterook.teams.protocol.OrgLog.VERSION_HEADER);
    logVersions.put(proof.jkt(), logVersion != null && logVersion.matches("[1-9]") ? Integer.parseInt(logVersion) : 1);
    if (method.equals("GET") && target.startsWith("/v1/events") && "websocket".equalsIgnoreCase(
        r.getHeaders().get("Upgrade"))) {
      String device = proof.jkt();
      upgrades.computeIfAbsent(device, k -> new java.util.concurrent.atomic.AtomicInteger()).incrementAndGet();
      if (!target.startsWith("/v1/events?log=1")) {
        // As the service: an application that doesn't read organizations from their logs is told to update.
        problems.add("realtime channel without log=1: " + target);
      }
      if (busyRetryAfter != null) {
        return new MockResponse.Builder().code(503).setHeader("Retry-After", busyRetryAfter)
            .body("{\"code\":\"unavailable\",\"title\":\"Unavailable\"}").build();
      }
      long after = target.contains("after=") ? Long.parseLong(target.substring(target.indexOf("after=") + 6)) : -1;
      return new MockResponse.Builder().webSocketUpgrade(new okhttp3.WebSocketListener() {
        @Override
        public void onOpen(okhttp3.WebSocket socket, okhttp3.Response response) {
          sockets.put(device, socket);
          if (after >= 0 && !silent) {
            pushed.getOrDefault(device, List.of()).stream().filter(e -> e.get("id").asLong() > after)
                .forEach(e -> socket.send(e.toString()));
          }
        }

        @Override
        public void onMessage(okhttp3.WebSocket socket, String text) {
          try {
            realtime(device, TeamsJson.parseObject(text.getBytes(StandardCharsets.UTF_8), 32 * 1024, "message"));
          } catch (RuntimeException e) {
            problems.add("realtime: " + e);
          }
        }

        @Override
        public void onClosed(okhttp3.WebSocket socket, int code, String reason) {
          sockets.remove(device, socket);
        }

        @Override
        public void onFailure(okhttp3.WebSocket socket, Throwable t, okhttp3.Response response) {
          sockets.remove(device, socket);
        }
      }).build();
    }
    if (method.equals("POST") && target.equals("/v1/peer-sessions")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      String grant = body.path("grant").asString("");
      String approval = approvals.get(grant);
      String purpose = body.path("purpose").asString("");
      if (approval == null || !("remote".equals(purpose) || "transfer".equals(purpose))) {
        return json(404, TeamsJson.object().put("code", "not-found").put("title", "Not found"));
      }
      ObjectNode p = TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(approval, 16384).payload(), 16384,
          "approval");
      boolean transfer = "transfer".equals(purpose);
      // A remote session for a remote share, a transfer for a copy.
      if (!(transfer ? "copy" : "remote").equals(p.path("mode").asString(""))) {
        return json(409, TeamsJson.object().put("code", "wrong-mode").put("title", "Wrong mode"));
      }
      // Only the grant's recipient device asks for a remote session, only the share's origin device for a transfer,
      // and only while the service serves the grant.
      String asks = transfer ? originOfShare.get(p.path("share").asString()) : p.path("recipient").path("device")
          .asString("");
      if (!proof.jkt().equals(asks)) {
        return json(403, TeamsJson.object().put("code", "forbidden").put("title", "Forbidden"));
      }
      if (endedGrants.containsKey(grant)) {
        return json(410, TeamsJson.object().put("code", "gone").put("title", "Gone")
            .put("detail", "The grant is no longer live"));
      }
      long started = peerSessions.values().stream().filter(d -> d[0].equals(proof.jkt())).count();
      if (tooManyPeerSessions || started >= openSessionLimit) {
        refusedPeerSessions.incrementAndGet();
        return json(429, TeamsJson.object().put("code", "rate-limited").put("title", "Too many requests"));
      }
      String responder = transfer ? p.path("recipient").path("device").asString()
          : originOfShare.get(p.path("share").asString());
      String id = String.format("ps_%022d", rendezvousIds.incrementAndGet());
      peerSessions.put(id, new String[] {proof.jkt(), responder});
      startedSessions.put(id, new String[] {proof.jkt(), responder});
      String expires = Instant.now().plus(peerSessionLife).toString();
      ArrayNode ice = TeamsJson.MAPPER.createArrayNode();
      ice.addObject().putArray("urls").add("stun:" + url.getHost() + ":3478");
      ObjectNode turn = ice.addObject().put("username", Instant.now().plusSeconds(600).getEpochSecond() + ":" + id)
          .put("credential", "turn-credential");
      turn.putArray("urls").add("turn:" + url.getHost() + ":3478?transport=udp");
      ice.addObject().putArray("urls").add("stun:stun.cloudflare.com:3478");
      ice.addObject().put("username", "fixture-user").put("credential", "fixture-cloudflare-credential")
          .putArray("urls").add("turn:turn.cloudflare.com:3478?transport=udp")
          .add("turns:turn.cloudflare.com:443?transport=tcp");
      // A server the Team Service has no business naming: the core must not hand it to the transport.
      ice.addObject().putArray("urls").add("stun:elsewhere.example:3478");
      ObjectNode mine = TeamsJson.object().put("id", id).put("grant", grant).put("share", p.path("share").asString())
          .put("purpose", purpose).put("peerDevice", responder).put("role", "initiator").putNull("via")
          .put("expiresAt", expires).put("transport", peerTransport);
      mine.set("iceServers", ice);
      ObjectNode theirs = mine.deepCopy().put("peerDevice", proof.jkt()).put("role", "responder");
      if (initiatorIceServers != null) mine.set("iceServers", initiatorIceServers);
      push(responder, "peer-session.requested", theirs);
      return json(201, mine);
    }
    if (method.equals("POST") && target.matches("/v1/peer-sessions/ps_[A-Za-z0-9_-]{22}/decline")) {
      String id = target.split("/")[3];
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      String reason = body.path("reason").asString("declined");
      // As the service: the first word ends the session and frees its place; later ones change nothing.
      String[] devices = peerSessions.remove(id);
      if (devices != null) {
        sessionEnds.add(id + ":" + reason);
        for (String d : devices) {
          if (!d.equals(proof.jkt())) {
            push(d, "peer-session.declined", TeamsJson.object().put("id", id).put("reason", reason));
          }
        }
      }
      return new MockResponse.Builder().code(204).build();
    }
    if (method.equals("POST") && target.equals("/v1/auth/revalidations")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      if (body.path("idToken").asString("").isEmpty()) {
        throw new IllegalStateException("A revalidation carries a fresh ID token");
      }
      revalidations.incrementAndGet();
      revalidationRequired.set(false);
      // As the service: the deadline it set, after its own setting.
      return json(200, TeamsJson.object().put("revalidateBy", Instant.now().plus(revalidation)
          .truncatedTo(java.time.temporal.ChronoUnit.SECONDS).toString()));
    }
    if (revalidationRequired.get() && !target.equals("/v1/auth/sessions/current")) {
      return json(401, TeamsJson.object().put("code", "revalidation-required").put("title", "Revalidation required")
          .put("detail", "The identity provider has to vouch for this account again."));
    }
    // Who calls is the account of the device whose key signed the proof, as at the Team Service.
    String caller = accountOfDevice.getOrDefault(proof.jkt(), "test:" + subject);
    if (method.equals("GET") && target.matches("/v1/shares/sh_[A-Za-z0-9_-]+/anchors/[A-Za-z0-9_-]+")) {
      String[] path = target.split("/");
      String offer = anchoredOffers.get(path[3] + "/" + path[5]);
      if (offer == null)
        return json(404, TeamsJson.object());
      return json(200, TeamsJson.object().put("offer", offer));
    }
    if (method.equals("GET") && target.equals("/v1/orgs/" + org + "/shares?view=directory")) {
      var list = TeamsJson.NODES.arrayNode();
      offers.forEach((id, jws) -> {
        var offer = Statements.verify(jws, Statements.Type.OFFER, deviceKeys::get);
        var d = com.gaterook.core.teams.internal.ShareAssignments.of(offer.payload());
        if (d != null && id.equals(d.root())) list.addObject().put("id", id).put("root", id)
            .put("rootOffer", jws).put("state", "active");
      });
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json").body(list.toString()).build();
    }
    if (method.equals("GET") && target.equals("/v1/share-role-requests?org=" + org)) {
      var list = TeamsJson.NODES.arrayNode();
      roleRequests.values().stream().filter(x -> "pending".equals(x.path("state").asString())).forEach(list::add);
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json").body(list.toString()).build();
    }
    if (method.equals("POST") && target.endsWith("/role-requests") && target.startsWith("/v1/shares/")) {
      var json = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "request");
      var intent = Statements.verify(json.path("request").asString(), Statements.Type.SHARE_ROLE,
          d -> proof.jkt().equals(d) ? deviceKeys.get(d) : null);
      var p = intent.payload();
      var request = TeamsJson.object().put("id", intent.id()).put("root", p.path("share").asString())
          .put("role", p.path("role").asString()).put("address", p.path("address").asString())
          .put("revision", p.path("revision").asLong()).put("request", intent.jws()).put("requester", caller)
          .put("state", "pending");
      roleRequests.put(intent.id(), request);
      return json(201, request);
    }
    if (method.equals("POST") && target.startsWith("/v1/share-role-requests/") && target.endsWith("/decision")) {
      var request = roleRequests.get(target.split("/")[3]);
      if (request == null) return json(404, TeamsJson.object());
      request.put("state", "denied");
      return json(200, request);
    }
    MockResponse logged = logs.handle(method, target, r.getBody() == null ? new byte[0] : r.getBody().toByteArray(),
        proof.jkt(), caller);
    if (logged != null) {
      return logged;
    }
    if (method.equals("POST") && target.equals("/v1/shares")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      Statements.Statement offer = Statements.verify(body.get("offer").asString(), Statements.Type.OFFER,
          id -> id.equals(proof.jkt()) ? deviceKeys.get(id) : null);
      String share = offer.payload().get("share").asString();
      offers.put(share, offer.jws());
      anchoredOffers.put(share + "/" + com.gaterook.core.teams.internal.AssignedAuthorities.hash(offer.jws()), offer.jws());
      originOfShare.put(share, proof.jkt());
      for (JsonNode invitee : offer.payload().path("invitees")) {
        String id = String.format("inv_%012d", invitationIds.incrementAndGet());
        invitations.put(id, TeamsJson.object().put("id", id).put("share", share)
            .put("address", invitee.path("address").asString()).put("external", invitee.path("external").asBoolean())
            .put("state", "sent").put("emailState", "sent")
            .put("expiresAt", Instant.now().plus(Duration.ofDays(14)).toString()));
      }
      return json(201, TeamsJson.object().put("id", share));
    }
    if (method.equals("GET") && target.equals("/v1/shares?role=recipient")) {
      String address = addressOfAccount.get(caller);
      ArrayNode list = TeamsJson.MAPPER.createArrayNode();
      for (Map.Entry<String, String> offer : offers.entrySet()) {
        ArrayNode own = TeamsJson.MAPPER.createArrayNode();
        invitations.values().stream().filter(i -> offer.getKey().equals(i.path("share").asString())
            && i.path("address").asString().equals(address)).forEach(own::add);
        if (own.isEmpty()) {
          continue;
        }
        ObjectNode payload = TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(offer.getValue(), 16384)
            .payload(), 16384, "offer");
        ObjectNode view = TeamsJson.object().put("id", offer.getKey()).put("org", payload.get("org").asString())
            .put("mode", payload.get("mode").asString()).put("env", payload.get("env").asString())
            .put("title", payload.get("title").asString()).put("originDevice", originOfShare.get(offer.getKey()))
            .put("state", "active").put("offer", offer.getValue());
        view.set("invitations", own);
        list.add(view);
      }
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
          .body(list.toString()).build();
    }
    if (method.equals("GET") && target.equals("/v1/shares?role=source")) {
      // The caller's own shares, each with every invitation it made, in every state.
      ArrayNode list = TeamsJson.MAPPER.createArrayNode();
      for (Map.Entry<String, String> offer : offers.entrySet()) {
        if (!caller.equals(sourceOf(offer.getKey()))) {
          continue;
        }
        ArrayNode all = TeamsJson.MAPPER.createArrayNode();
        invitations.values().stream().filter(i -> offer.getKey().equals(i.path("share").asString()))
            .forEach(all::add);
        ObjectNode view = TeamsJson.object().put("id", offer.getKey())
            .put("originDevice", originOfShare.get(offer.getKey())).put("state", "active").put("offer", offer.getValue());
        view.set("invitations", all);
        list.add(view);
      }
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
          .body(list.toString()).build();
    }
    if (method.equals("PUT") && target.matches("/v1/shares/sh_[A-Za-z0-9_-]{22}/offer")) {
      // As the service replaces an offer: from the origin device, for the same share, organization, team, mode and
      // environment, and newer than the one it holds. Added addresses are invited, removed ones cancelled with their
      // pending requests.
      String share = target.split("/")[3];
      if (offerUpdateStatus != 0) return json(offerUpdateStatus, TeamsJson.object().put("code", "update-refused"));
      if (!proof.jkt().equals(originOfShare.get(share))) {
        return json(403, TeamsJson.object().put("code", "not-origin-device").put("title", "Refused"));
      }
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      Statements.Statement offer = Statements.verify(body.get("offer").asString(), Statements.Type.OFFER,
          id -> id.equals(proof.jkt()) ? deviceKeys.get(id) : null);
      Statements.Statement before = Statements.verify(offers.get(share), Statements.Type.OFFER, deviceKeys::get);
      if (offer.jws().equals(before.jws())) return json(200, TeamsJson.object());
      var distribution = com.gaterook.core.teams.internal.ShareAssignments.of(offer.payload());
      boolean assignmentEdit = distribution != null && share.equals(distribution.root())
          && logs.state(offer.org()).admin(caller);
      if (!share.equals(offer.payload().path("share").asString("")) || !offer.org().equals(before.org())
          || !java.util.Objects.equals(offer.team(), before.team())
          || !assignmentEdit && !before.payload().path("mode").equals(offer.payload().path("mode"))
          || !before.payload().path("env").equals(offer.payload().path("env"))) {
        return json(400, TeamsJson.object().put("code", "wrong-scope").put("title", "Refused"));
      }
      if (!offer.issuedAt().isAfter(before.issuedAt())) {
        return json(409, TeamsJson.object().put("code", "stale-offer").put("title", "Conflict")
            .put("detail", "The offer is not newer than the share's current one"));
      }
      offers.put(share, offer.jws());
      anchoredOffers.put(share + "/" + com.gaterook.core.teams.internal.AssignedAuthorities.hash(offer.jws()), offer.jws());
      offerUpdates.add(share);
      if (distribution != null) {
        roleRequests.values().stream().filter(q -> share.equals(q.path("root").asString())
            && "pending".equals(q.path("state").asString()) && distribution.assigned(q.path("address").asString(),
                q.path("role").asString())).forEach(q -> q.put("state", "approved"));
      }
      java.util.Set<String> invited = new java.util.HashSet<>();
      for (JsonNode invitee : offer.payload().path("invitees")) {
        String address = invitee.path("address").asString();
        invited.add(address);
        boolean known = invitations.values().stream().anyMatch(i -> share.equals(i.path("share").asString())
            && address.equals(i.path("address").asString()) && !"cancelled".equals(i.path("state").asString()));
        if (!known) {
          String id = String.format("inv_%012d", invitationIds.incrementAndGet());
          invitations.put(id, TeamsJson.object().put("id", id).put("share", share).put("address", address)
              .put("external", invitee.path("external").asBoolean()).put("state", "sent").put("emailState", "sent")
              .put("expiresAt", Instant.now().plus(Duration.ofDays(14)).toString()));
        }
      }
      for (ObjectNode i : invitations.values()) {
        String state = i.path("state").asString();
        if (share.equals(i.path("share").asString()) && !invited.contains(i.path("address").asString())
            && (state.equals("sent") || state.equals("accepted"))) {
          i.put("state", "cancelled");
          requests.getOrDefault(share, TeamsJson.MAPPER.createArrayNode()).forEach(x -> {
            if (i.path("id").asString().equals(x.path("invitation").asString(""))
                && "pending".equals(x.path("state").asString(""))) {
              ((ObjectNode) x).put("state", "lapsed");
            }
          });
        }
      }
      return json(200, TeamsJson.object().put("id", share));
    }
    if (method.equals("POST") && target.matches("/v1/invitations/inv_[a-z0-9]{12}/acceptance")) {
      String problem = refuseAcceptance;
      if (problem != null) {
        return json(409, TeamsJson.object().put("code", problem).put("title", "Refused").put("detail",
            "The Team Service refused the acceptance (" + problem + ")."));
      }
      ObjectNode invitation = invitations.get(target.split("/")[3]);
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      // As the service checks an acceptance: the calling device signed the request, and the certificate was made
      // for that request by the same device for the calling account.
      Statements.Statement request = Statements.verify(body.get("request").asString(),
          Statements.Type.ACCESS_REQUEST, id -> id.equals(proof.jkt()) ? deviceKeys.get(id) : null);
      ObjectNode p = request.payload();
      String requestId = p.path("request").asString("");
      DeviceCertificates.Certificate cert = DeviceCertificates.Certificate.fromJson(body.get("certificate"));
      DeviceCertificates.Verified v = DeviceCertificates.verify(cert, List.of(new IdentityProvider.Fixed("test", ISSUER, CLIENT,
              URI.create(idp.url("/jwks").toString()))), keySource(),
          Cic.parse(cert.cic()).purpose() == Cic.Purpose.ENROLL ? DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL)
              : new DeviceCertificates.Expectation(Cic.Purpose.ACCEPT, requestId, Duration.ofMinutes(15)),
          Clock.systemUTC());
      if (invitation == null || !requestId.matches("req_[a-z0-9]{12}") || !v.deviceId().equals(proof.jkt())
          || !v.identity().accountKey().equals(caller)
          || !invitation.path("share").asString().equals(p.path("share").asString(""))
          || !invitation.path("id").asString().equals(p.path("invitation").asString(""))
          || !invitation.path("address").asString().equals(p.path("address").asString(""))
          || !caller.equals(p.path("account").asString("")) || !proof.jkt().equals(p.path("device").asString(""))
          || !v.hash().equals(p.path("certificate").asString(""))
          || !v.identity().vouchesFor(invitation.path("address").asString())) {
        throw new IllegalStateException("The access request doesn't name this invitation, address, account, "
            + "device and certificate");
      }
      invitation.put("state", "accepted");
      acceptCertificateHashes.computeIfAbsent(proof.jkt(), k -> new CopyOnWriteArrayList<>()).add(v.hash());
      ObjectNode entry = TeamsJson.object().put("id", requestId).put("invitation", invitation.path("id").asString())
          .put("share", invitation.path("share").asString()).put("request", request.jws()).put("state", "pending");
      entry.set("certificate", body.get("certificate").deepCopy());
      requests.computeIfAbsent(invitation.path("share").asString(), k -> TeamsJson.MAPPER.createArrayNode())
          .add(entry);
      pushAccount(sourceOf(invitation.path("share").asString()), "request.created", entry);
      return json(201, entry);
    }
    if (method.equals("POST") && target.matches("/v1/invitations/inv_[a-z0-9]{12}/decline")) {
      ObjectNode invitation = invitations.get(target.split("/")[3]);
      if (invitation == null) {
        return json(404, TeamsJson.object().put("code", "not-found").put("title", "Not found"));
      }
      invitation.put("state", "declined");
      return new MockResponse.Builder().code(204).build();
    }
    if (method.equals("GET") && target.equals("/v1/grants?role=recipient")) {
      ArrayNode list = TeamsJson.MAPPER.createArrayNode();
      approvals.forEach((grant, jws) -> {
        ObjectNode p = TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(jws, 16384).payload(), 16384,
            "approval");
        if (caller.equals(p.path("recipient").path("account").asString(""))) {
          list.add(TeamsJson.object().put("id", grant).put("share", p.path("share").asString())
              .put("request", p.path("request").asString()).put("recipientAccount", caller)
              .put("recipientDevice", p.path("recipient").path("device").asString()).put("approval", jws)
              .put("version", p.path("version").asLong()).put("state", endedGrants.getOrDefault(grant, "live")));
        }
      });
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
          .body(list.toString()).build();
    }
    if (method.equals("GET") && target.matches("/v1/shares/sh_[A-Za-z0-9_-]{22}/requests(\\?state=pending)?")) {
      ArrayNode all = requests.getOrDefault(target.split("[/?]")[3], TeamsJson.MAPPER.createArrayNode());
      ArrayNode list = TeamsJson.MAPPER.createArrayNode();
      all.forEach(x -> {
        if (!target.endsWith("?state=pending") || "pending".equals(x.path("state").asString(""))) {
          list.add(x);
        }
      });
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
      requests.values().forEach(list -> list.forEach(x -> {
        if (approval.payload().get("request").asString().equals(x.path("id").asString())) {
          ((ObjectNode) x).put("state", "approved");
        }
      }));
      String recipient = approval.payload().path("recipient").path("account").asString();
      pushAccount(recipient, "request.decided", TeamsJson.object().put("id", approval.payload().get("request")
          .asString()).put("share", approval.payload().get("share").asString()).put("state", "approved")
          .put("grant", grant));
      return json(201, TeamsJson.object().put("id", grant));
    }
    if (method.equals("POST") && target.matches("/v1/grants/gr_[A-Za-z0-9_-]{22}/leases")) {
      String grant = target.split("/")[3];
      String approval = approvals.get(grant);
      if (approval == null) {
        return json(404, TeamsJson.object().put("code", "not-found").put("title", "Not found"));
      }
      ObjectNode p = TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(approval, 16384).payload(), 16384,
          "approval");
      if (!"copy".equals(p.path("mode").asString(""))) {
        return json(409, TeamsJson.object().put("code", "wrong-mode").put("title", "Wrong mode"));
      }
      if (!proof.jkt().equals(originOfShare.get(p.path("share").asString()))) {
        return json(403, TeamsJson.object().put("code", "not-origin-device").put("title", "Forbidden"));
      }
      if (refuseLeases || endedGrants.containsKey(grant)) {
        return json(409, TeamsJson.object().put("code", "conflict").put("title", "Refused"));
      }
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      String jws = body.path("lease").asString("");
      if (jws.length() > 4096) {
        return json(400, TeamsJson.object().put("code", "invalid-request").put("title", "Too large"));
      }
      Statements.Statement lease = Statements.verify(jws, Statements.Type.LEASE,
          id -> id.equals(proof.jkt()) ? deviceKeys.get(id) : null);
      long seq = lease.payload().path("seq").asLong();
      long until = lease.payload().path("until").asLong();
      if (!grant.equals(lease.payload().path("grant").asString("")) || until <= Instant.now().getEpochSecond()
          || until > p.path("expiresAt").asLong()) {
        throw new IllegalStateException("The lease names another grant, or ends outside the grant");
      }
      if (seq <= leaseSequences.getOrDefault(grant, 0L)) {
        return json(409, TeamsJson.object().put("code", "stale-sequence").put("title", "Stale"));
      }
      leases.put(grant, jws);
      leaseSequences.put(grant, seq);
      push(p.path("recipient").path("device").asString(), "lease.updated", TeamsJson.object().put("grant", grant)
          .put("lease", jws));
      return new MockResponse.Builder().code(204).build();
    }
    if (method.equals("GET") && target.matches("/v1/grants/gr_[A-Za-z0-9_-]{22}/lease")) {
      String grant = target.split("/")[3];
      if (endedGrants.containsKey(grant)) {
        return json(410, TeamsJson.object().put("code", "gone").put("title", "Gone"));
      }
      ObjectNode answer = TeamsJson.object();
      String jws = leases.get(grant);
      if (jws == null) {
        answer.putNull("lease");
      } else {
        answer.put("lease", jws);
      }
      return json(200, answer);
    }
    if (method.equals("POST") && target.equals("/v1/receipts")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      String jws = body.path("receipt").asString("");
      Statements.Statement receipt = Statements.verify(jws, Statements.Type.RECEIPT, deviceKeys::get);
      // As the service reads one: it names the device that signed it, a result code and the statement it answers
      // (refers, required); the grant is the one grant names, else one of the signer's that the revocation refers
      // to names.
      if (!receipt.signer().equals(receipt.payload().path("device").asString(""))) {
        throw new IllegalStateException("A receipt names the device that signed it");
      }
      if (!receipt.payload().path("result").asString("").matches("[a-z][a-z0-9-]{1,39}")) {
        throw new IllegalStateException("A receipt gives its result as a code");
      }
      JsonNode refers = receipt.payload().get("refers");
      if (refers == null || !refers.isString() || refers.asString().isEmpty() || refers.asString().length() > 64) {
        throw new IllegalStateException("The statement lacks refers");
      }
      String grant = receipt.payload().path("grant").isString() ? receipt.payload().path("grant").asString()
          : revocationStatements.stream().map(rv -> TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(rv,
              16384).payload(), 16384, "revocation")).filter(rv -> rv.path("id").asString("").equals(refers
              .asString())).flatMap(rv -> java.util.stream.StreamSupport.stream(rv.path("grants").spliterator(),
              false)).map(JsonNode::asString).filter(g -> approvals.containsKey(g) && receipt.signer().equals(
              TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(approvals.get(g), 16384).payload(), 16384,
                  "approval").path("recipient").path("device").asString(""))).findFirst().orElse("");
      String approval = approvals.get(grant);
      ObjectNode p = approval == null ? null : TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(approval,
          16384).payload(), 16384, "approval");
      // Signed by the grant's recipient device, posted by it or by the source's device that received it.
      if (p == null || !receipt.signer().equals(p.path("recipient").path("device").asString(""))
          || !(proof.jkt().equals(receipt.signer()) || proof.jkt().equals(originOfShare.get(p.path("share")
              .asString())))) {
        throw new IllegalStateException("A receipt is signed by the grant's recipient device");
      }
      receipts.add(jws);
      receiptPosters.add(proof.jkt());
      return new MockResponse.Builder().code(204).build();
    }
    if (method.equals("POST") && target.matches("/v1/shares/sh_[A-Za-z0-9_-]{22}/versions")) {
      String share = target.split("/")[3];
      if (!proof.jkt().equals(originOfShare.get(share))) {
        return json(403, TeamsJson.object().put("code", "not-origin-device").put("title", "Forbidden"));
      }
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      versions.add(share + ":" + body.path("version").asLong() + ":" + body.path("widens").asBoolean());
      approvals.forEach((grant, jws) -> {
        ObjectNode p = TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(jws, 16384).payload(), 16384,
            "approval");
        if (versionEvents && share.equals(p.path("share").asString()) && !endedGrants.containsKey(grant)) {
          push(p.path("recipient").path("device").asString(), "share.version", TeamsJson.object().put("share", share)
              .put("version", body.path("version").asLong()).put("mode", p.path("mode").asString())
              .put("widens", body.path("widens").asBoolean()));
        }
      });
      return new MockResponse.Builder().code(204).build();
    }
    if (method.equals("GET") && target.startsWith("/v1/revocations")) {
      long after = target.contains("after=") ? Long.parseLong(target.substring(target.indexOf("after=") + 6)) : 0;
      ObjectNode answer = TeamsJson.object();
      ArrayNode items = answer.putArray("items");
      for (int i = (int) after; i < revocationStatements.size() && !silent; i++) {
        items.addObject().put("id", "rv" + i).put("jws", revocationStatements.get(i));
      }
      answer.put("next", silent ? after : revocationStatements.size());
      return json(200, answer);
    }
    if (method.equals("POST") && target.equals("/v1/revocations")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      Statements.Statement revocation = Statements.verify(body.get("revocation").asString(),
          Statements.Type.REVOCATION, id -> id.equals(proof.jkt()) ? deviceKeys.get(id) : null);
      JsonNode grants = revocation.payload().path("grants");
      boolean all = grants.isString() && grants.stringValue().equals("all");
      if (!all && (!grants.isArray() || grants.isEmpty() || grants.size() > 100)) {
        throw new IllegalStateException("A revocation names 1 to 100 grants or \"all\"");
      }
      if (!revocation.payload().path("reason").asString("").matches("[a-z][a-z0-9-]{1,39}")) {
        throw new IllegalStateException("A revocation gives its reason as a code");
      }
      revocations.add(all ? revocation.payload().get("share").asString() : grants.get(0).asString());
      String revoked = revocation.payload().get("share").asString();
      approvals.forEach((grant, jws) -> {
        boolean named = all ? jws.equals(approvals.get(grant)) && revoked.equals(TeamsJson.parseObject(
            com.gaterook.teams.protocol.Jws.parse(jws, 16384).payload(), 16384, "approval").path("share").asString())
            : java.util.stream.StreamSupport.stream(grants.spliterator(), false).anyMatch(g -> grant.equals(
                g.asString()));
        if (named) {
          endedGrants.put(grant, "revoked");
        }
      });
      revocationStatements.add(revocation.jws());
      // The signed statement goes to both sides: each verifies it for itself.
      ObjectNode told = TeamsJson.object().put("id", revocation.id()).put("share", revoked)
          .put("reason", revocation.payload().path("reason").asString()).put("jws", revocation.jws());
      ArrayNode named = told.putArray("grants");
      java.util.Set<String> accounts = new java.util.LinkedHashSet<>();
      accounts.add(sourceOf(revoked));
      approvals.forEach((grant, jws) -> {
        if ("revoked".equals(endedGrants.get(grant))) {
          ObjectNode ap = TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(jws, 16384).payload(), 16384,
              "approval");
          if (revoked.equals(ap.path("share").asString())) {
            named.add(grant);
            accounts.add(ap.path("recipient").path("account").asString());
          }
        }
      });
      accounts.stream().filter(java.util.Objects::nonNull).forEach(a -> pushAccount(a, "revocation", told));
      return new MockResponse.Builder().code(204).build();
    }
    if (method.equals("POST") && target.matches("/v1/me/devices/[A-Za-z0-9_-]{43}/revocation")) {
      String device = target.split("/")[4];
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      Statements.Statement revocation = Statements.verify(body.get("statement").asString(),
          Statements.Type.DEVICE_REVOCATION, id -> id.equals(proof.jkt()) ? deviceKeys.get(id) : null);
      // As the service: an organization of the account, or none for an account in none.
      ArrayNode memberships = logs.memberships(caller);
      boolean ofItsOwn = memberships.isEmpty() && "no-organization".equals(revocation.org());
      for (JsonNode o : memberships) {
        ofItsOwn |= o.path("id").asString("").equals(revocation.org());
      }
      if (!device.equals(revocation.payload().path("device").asString("")) || !ofItsOwn
          || !revocation.payload().path("reason").asString("").matches("[a-z][a-z0-9-]{1,39}")
          || !caller.equals(accountOfDevice.get(device))) {
        throw new IllegalStateException("The statement revokes another device, or names no organization of the "
            + "account");
      }
      boolean other = !device.equals(proof.jkt());
      ArrayNode rootOf = logs.rootOrgs(device);
      if (other && !rootOf.isEmpty()) {
        ObjectNode refusal = TeamsJson.object().put("code", "root-device").put("title", "An admin computer")
            .put("detail", "The device signs as an admin of an organization");
        refusal.set("orgs", rootOf);
        return json(409, refusal);
      }
      if (removedDevices.contains(device)) {
        return new MockResponse.Builder().code(204).build();
      }
      removedDevices.add(device);
      logs.removedDevices.add(device);
      revocationOf.put(device, new String[] {revocation.jws(), proof.jkt()});
      ObjectNode data = TeamsJson.object().put("device", device).put("account", "ac_" + caller.replace(":", "_"))
          .put("statement", revocation.jws());
      if (other) {
        ObjectNode certificates = data.putObject("certificates");
        certificates.set("enroll", enrollCertificates.get(proof.jkt()));
        certificates.set("reconfirm", reconfirmCertificates.get(proof.jkt()));
      }
      // Its peers, the account's computers, and the admins whose logs attest it.
      java.util.Set<String> told = new java.util.LinkedHashSet<>(List.of(caller));
      told.addAll(counterparts(device));
      told.addAll(logs.adminsAttesting(device, caller));
      told.forEach(a -> pushAccount(a, "device.revoked", data));
      return new MockResponse.Builder().code(204).build();
    }
    if (method.equals("GET") && target.equals("/v1/me")) {
      ObjectNode answer = TeamsJson.object();
      answer.set("account", TeamsJson.object().put("id", "ac_" + caller.replace(":", "_")).put("provider", "test")
          .put("accountKey", caller).put("email", addressOfAccount.get(caller)));
      ArrayNode devices = answer.putArray("devices");
      accountOfDevice.forEach((d, a) -> {
        if (a.equals(caller)) {
          devices.addObject().put("id", d).put("name", deviceNames.getOrDefault(d, "")).put("platform", "darwin")
              .put("appVersion", "2.0.0").put("state", removedDevices.contains(d) ? "revoked" : "active")
              .put("createdAt", Instant.now().toString()).put("lastSeenAt", Instant.now().toString());
        }
      });
      answer.set("orgs", logs.memberships(caller));
      answer.putArray("teams");
      return json(200, answer);
    }
    if (method.equals("GET") && target.matches("/v1/devices/[A-Za-z0-9_-]{8,64}/certificates")) {
      ObjectNode cert = enrollCertificates.get(target.split("/")[3]);
      if (cert == null) {
        return json(404, TeamsJson.object().put("code", "not-found").put("title", "Not found"));
      }
      ObjectNode answer = TeamsJson.object();
      if (signInCertificates) {
        answer.set("enroll", cert);
      } else {
        answer.putNull("enroll");
      }
      ObjectNode reconfirm = reconfirmCertificates.get(target.split("/")[3]);
      if (reconfirm == null) {
        answer.putNull("reconfirm");
      } else {
        answer.set("reconfirm", reconfirm);
      }
      return json(200, answer);
    }
    if (method.equals("POST") && target.matches("/v1/me/devices/[A-Za-z0-9_-]{8,64}/certificates")) {
      String device = target.split("/")[4];
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      // As the service takes one: a reconfirmation of the calling device, for a challenge, at most 15 minutes old.
      DeviceCertificates.Certificate cert = DeviceCertificates.Certificate.fromJson(body.get("certificate"));
      DeviceCertificates.Verified v = DeviceCertificates.verify(cert, List.of(new IdentityProvider.Fixed("test", ISSUER, CLIENT,
              URI.create(idp.url("/jwks").toString()))), keySource(),
          DeviceCertificates.Expectation.reconfirmed(Duration.ofMinutes(15)), Clock.systemUTC());
      if (!device.equals(proof.jkt()) || !v.deviceId().equals(device)) {
        throw new IllegalStateException("A reconfirmation is the calling device's own");
      }
      reconfirmCertificates.put(device, (ObjectNode) body.get("certificate").deepCopy());
      return new MockResponse.Builder().code(204).build();
    }
    if (method.equals("GET") && target.matches("/v1/orgs/og[a-z2-7]{23}/policy")) {
      ObjectNode policy = TeamsJson.object();
      ObjectNode days = policy.putObject("reconfirm").putObject("days");
      for (String env : new String[] {"dev", "stage", "prod"}) {
        days.put(env, reconfirmDays);
      }
      ObjectNode lease = policy.putObject("lease").putObject("days");
      for (String env : new String[] {"dev", "stage", "prod"}) {
        lease.putObject(env).put("default", 7).put("max", 30);
      }
      return json(200, policy);
    }
    if (method.equals("DELETE") && target.equals("/v1/auth/sessions/current")) {
      return new MockResponse.Builder().code(204).build();
    }
    return json(404, TeamsJson.object().put("code", "not-found").put("title", "Not found"));
  }

  /** A message a device sent over its realtime connection: a signal for the other device of a rendezvous, or an ack. */
  private void realtime(String device, ObjectNode message) {
    if (!"signal".equals(message.path("type").asString(""))) {
      return;
    }
    if (message.size() != 3 || !message.path("payload").isObject()) {
      throw new IllegalStateException("A signal is {type, session, payload}");
    }
    String[] devices = peerSessions.get(message.path("session").asString(""));
    if (devices == null || !(devices[0].equals(device) || devices[1].equals(device))) {
      throw new IllegalStateException("This session doesn't relay signals for this device");
    }
    relayedSignals.add(message.get("payload").toString());
    okhttp3.WebSocket to = sockets.get(devices[0].equals(device) ? devices[1] : devices[0]);
    if (to != null) {
      ObjectNode out = TeamsJson.object().put("type", "signal");
      out.set("data", TeamsJson.object().put("session", message.get("session").asString()).put("from", device)
          .set("payload", message.get("payload")));
      to.send(out.toString());
    }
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
