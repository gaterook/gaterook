package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.Dpop;
import com.gaterook.teams.protocol.EcKeys;
import com.gaterook.teams.protocol.EmailIdentity;
import com.gaterook.teams.protocol.IdentityProvider;
import com.gaterook.teams.protocol.OrgCheckpoint;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.net.URI;
import java.security.KeyPair;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import mockwebserver3.Dispatcher;
import mockwebserver3.MockResponse;
import mockwebserver3.MockWebServer;
import mockwebserver3.RecordedRequest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Signing in to team features with a code GateRook emails (docs/teams.md §3), end to end against a fake Team Service
 * with a fake mailbox: the code is bound to this home's device key, the identity that comes back is verified with the
 * email-identity key the build pins, the device enrolls as for any sign-in, and the code reaches no view, event or log.
 */
class TeamEmailSignInIT {

  private static final String ALICE = "alice@outlook.com";

  private final MockWebServer service = new MockWebServer();
  private final SecureRandom random = new SecureRandom();
  private final OrgSigner emailKey = signer(EcKeys.generate(random));
  /** What the fake mailbox received: the address and the code, in order. */
  private final List<String[]> mailbox = new CopyOnWriteArrayList<>();
  private final List<String> problems = new CopyOnWriteArrayList<>();
  private final Map<String, Code> codes = new ConcurrentHashMap<>();
  private final AtomicInteger codeRequests = new AtomicInteger();
  private final AtomicInteger revalidations = new AtomicInteger();
  private final AtomicInteger sessions = new AtomicInteger();
  private volatile String issuer;

  /** One code as the fake service keeps it. */
  private static final class Code {
    final String address;
    final String jkt;
    final String nonce;
    final String value;
    int wrong;
    boolean done;

    Code(String address, String jkt, String nonce, String value) {
      this.address = address;
      this.jkt = jkt;
      this.nonce = nonce;
      this.value = value;
    }
  }

  @BeforeEach
  void start() throws Exception {
    service.setDispatcher(new Dispatcher() {
      @Override
      public MockResponse dispatch(RecordedRequest r) {
        try {
          return teamService(r);
        } catch (RuntimeException e) {
          problems.add(r.getTarget() + ": " + e);
          return json(400, TeamsJson.object().put("code", "invalid-request").put("title", "Refused"));
        }
      }
    });
    service.start();
    String base = service.url("/").toString();
    issuer = base.substring(0, base.length() - 1) + "/email";
  }

  @AfterEach
  void stop() {
    service.close();
  }

  @Test
  void signsInWithAnEmailedCodeThatNoViewEventOrLogHolds() {
    ListAppender<ILoggingEvent> logs = null;
    try (TestCore core = start("team-email-sign-in", emailKey.id())) {
      // After the start, which configures logging anew.
      logs = listen();
      Teams teams = core.bean(Teams.class);
      assertThat(teams.status().providers()).contains("email");

      Teams.SignIn s = teams.startEmailSignIn(" Alice@Outlook.com ", false);
      assertThat(s.state()).isEqualTo("code-sent");
      assertThat(s.provider()).isEqualTo("email");
      assertThat(s.email()).isEqualTo(ALICE);
      assertThat(s.codeExpiresAt()).isAfter(Instant.now());
      assertThat(mailbox).hasSize(1);
      String code = mailbox.getFirst()[1];
      assertThat(mailbox.getFirst()[0]).isEqualTo(ALICE);
      assertThat(TestCore.JSON.writeValueAsString(s)).doesNotContain(code);

      Teams.SignIn wrong = teams.submitCode(s.id(), other(code));
      assertThat(wrong.state()).isEqualTo("code-sent");
      assertThat(wrong.message()).contains("4 tries left").doesNotContain(code);
      assertThat(teams.status().account()).isNull();

      Teams.SignIn done = teams.submitCode(s.id(), code.substring(0, 4) + " " + code.substring(4));
      assertThat(done.state()).as(String.valueOf(done.message())).isEqualTo("signed-in");
      assertThat(TestCore.JSON.writeValueAsString(done)).doesNotContain(code);
      Teams.Account account = teams.status().account();
      assertThat(account.provider()).isEqualTo("email");
      assertThat(account.email()).isEqualTo(ALICE);
      assertThat(account.organization()).isNull();
      assertThat(core.jdbc().queryForObject("select count(*) from team_account where idp_refresh is null",
          Integer.class)).as("no identity provider's refresh token").isEqualTo(1);
      assertThat(sessions).hasValue(1);

      // An account of an emailed code is never asked to confirm itself again (the owner's decision of 2026-11-21).
      assertThat(teams.status().confirmBy()).isNull();
      assertThatThrownBy(teams::reconfirm).isInstanceOf(ProblemException.class)
          .hasMessageContaining("Nothing needs confirming");
      assertThat(revalidations).hasValue(0);

      String finalCode = code;
      List<ILoggingEvent> logged;
      synchronized (logs) {
        logged = List.copyOf(logs.list);
      }
      assertThat(logged).noneMatch(e -> String.valueOf(e.getFormattedMessage()).contains(finalCode));
      assertThat(problems).isEmpty();
    } finally {
      if (logs != null) {
        stopListening(logs);
      }
    }
  }

  @Test
  void refusesAddressesNoCodeIsForBeforeAskingTheService() {
    try (TestCore core = start("team-email-refusals", emailKey.id())) {
      Teams teams = core.bean(Teams.class);
      assertThatThrownBy(() -> teams.startEmailSignIn("bob@gmail.com", false)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("Continue with Google");
      assertThatThrownBy(() -> teams.startEmailSignIn("ceo@acme.example", false))
          .isInstanceOf(ProblemException.class).hasMessageContaining("Google Workspace or Microsoft");
      assertThatThrownBy(() -> teams.startEmailSignIn("not an address", false))
          .isInstanceOf(ProblemException.class).hasMessageContaining("Type the address");
      assertThat(codeRequests).hasValue(0);
      assertThat(mailbox).isEmpty();
    }
  }

  @Test
  void anIdentityUnderAKeyTheBuildDoesntPinSignsNobodyIn() {
    String otherKey = EcKeys.thumbprint((ECPublicKey) EcKeys.generate(random).getPublic());
    try (TestCore core = start("team-email-unpinned", otherKey)) {
      Teams teams = core.bean(Teams.class);
      Teams.SignIn s = teams.startEmailSignIn(ALICE, false);
      Teams.SignIn done = teams.submitCode(s.id(), mailbox.getLast()[1]);
      assertThat(done.state()).isEqualTo("failed");
      assertThat(done.message()).contains("couldn't be verified");
      assertThat(teams.status().account()).isNull();
      assertThat(sessions).hasValue(0);
    }
  }

  @Test
  void fiveWrongCodesEndTheCodeAndAFreshOneSignsIn() {
    try (TestCore core = start("team-email-wrong", emailKey.id())) {
      Teams teams = core.bean(Teams.class);
      Teams.SignIn s = teams.startEmailSignIn(ALICE, false);
      String code = mailbox.getLast()[1];
      Teams.SignIn last = s;
      for (int i = 0; i < 5; i++) {
        last = teams.submitCode(s.id(), other(code));
      }
      assertThat(last.state()).isEqualTo("expired");
      assertThat(last.message()).contains("Ask for a new one");
      // The right code doesn't help any more: the service ended it.
      assertThatThrownBy(() -> teams.submitCode(s.id(), code)).isInstanceOf(ProblemException.class);
      Teams.SignIn again = teams.resendCode(s.id());
      assertThat(again.state()).isEqualTo("code-sent");
      assertThat(mailbox).hasSize(2);
      Teams.SignIn done = teams.submitCode(s.id(), mailbox.getLast()[1]);
      assertThat(done.state()).isEqualTo("signed-in");
      assertThat(codes.values()).filteredOn(c -> c.done).hasSize(2);
    }
  }

  @Test
  void aCodeIsOnlyForTheComputerThatAskedForIt() {
    try (TestCore core = start("team-email-two-flows", emailKey.id())) {
      Teams teams = core.bean(Teams.class);
      Teams.SignIn first = teams.startEmailSignIn(ALICE, false);
      String firstCode = mailbox.getLast()[1];
      // A second sign-in supersedes the first: its code signs nobody in here any more.
      Teams.SignIn second = teams.startEmailSignIn("alice@hotmail.com", false);
      assertThat(teams.signIn(first.id()).state()).isEqualTo("cancelled");
      assertThatThrownBy(() -> teams.submitCode(first.id(), firstCode)).isInstanceOf(ProblemException.class);
      // The second sign-in's code is checked against its own claims; the first one's code isn't it.
      Teams.SignIn crossed = teams.submitCode(second.id(), firstCode);
      assertThat(crossed.state()).isEqualTo("code-sent");
      assertThat(teams.submitCode(second.id(), mailbox.getLast()[1]).state()).isEqualTo("signed-in");
      assertThat(teams.status().account().email()).isEqualTo("alice@hotmail.com");
    }
  }

  @Test
  void notOfferedWhereTheBuildPinsNoEmailKey() {
    // An empty value pins nothing, the way a build for a service that signs no email identities says so.
    try (TestCore core = start("team-email-off", "")) {
      Teams teams = core.bean(Teams.class);
      assertThat(teams.status().providers()).doesNotContain("email");
      assertThatThrownBy(() -> teams.startEmailSignIn(ALICE, false)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("doesn't sign in with an emailed code");
      assertThat(codeRequests).hasValue(0);
    }
  }

  // ── The fake Team Service ───────────────────────────────────────────────────────────────────────────────────

  private MockResponse teamService(RecordedRequest r) {
    URI url = URI.create(r.getUrl().toString());
    String target = r.getTarget();
    String method = r.getMethod();
    if (method.equals("GET") && target.equals("/.well-known/gaterook-email-keys")) {
      return json(200, OrgCheckpoint.keySet(List.of(emailKey.publicKey())));
    }
    if (method.equals("POST") && target.equals("/v1/auth/challenges")) {
      byte[] c = new byte[32];
      random.nextBytes(c);
      return json(201, TeamsJson.object().put("challenge", B64.encode(c)).put("expiresAt",
          Instant.now().plusSeconds(600).toString()));
    }
    if (method.equals("POST") && target.equals("/v1/auth/email-codes")) {
      codeRequests.incrementAndGet();
      Dpop.Proof proof = Dpop.verify(r.getHeaders().get("DPoP"), "POST", url, null, null, Instant.now());
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      String address = body.path("address").asString("");
      if (!EmailIdentity.offeredFor(address)) {
        return json(422, TeamsJson.object().put("code", "email-code-not-offered").put("title", "No"));
      }
      // A newer code for the same address and key replaces the earlier one.
      codes.values().stream().filter(c -> c.address.equals(address) && c.jkt.equals(proof.jkt()))
          .forEach(c -> c.done = true);
      String value = String.format("%08d", random.nextInt(100_000_000));
      byte[] id = new byte[16];
      random.nextBytes(id);
      String codeId = "ec_" + B64.encode(id);
      codes.put(codeId, new Code(address, proof.jkt(), body.path("nonce").asString(""), value));
      mailbox.add(new String[] {address, value});
      return json(202, TeamsJson.object().put("id", codeId).put("expiresAt", Instant.now().plusSeconds(600)
          .toString()).put("resendAfter", Instant.now().minusSeconds(1).toString()));
    }
    if (method.equals("POST") && target.startsWith("/v1/auth/email-codes/") && target.endsWith("/token")) {
      String codeId = target.substring("/v1/auth/email-codes/".length(), target.length() - "/token".length());
      Dpop.Proof proof = Dpop.verify(r.getHeaders().get("DPoP"), "POST", url, null, null, Instant.now());
      Code c = codes.get(codeId);
      if (c == null || !c.jkt.equals(proof.jkt())) {
        return json(404, TeamsJson.object().put("code", "not-found").put("title", "Not found"));
      }
      synchronized (c) {
        if (c.done) {
          return json(410, TeamsJson.object().put("code", "code-expired").put("title", "Gone"));
        }
        String typed = TeamsJson.parseObject(r.getBody().toByteArray(), 4096, "body").path("code").asString("");
        if (!typed.equals(c.value)) {
          c.wrong++;
          if (c.wrong >= 5) {
            c.done = true;
          }
          return json(400, TeamsJson.object().put("code", "wrong-code").put("title", "Wrong")
              .put("attemptsLeft", Math.max(0, 5 - c.wrong)));
        }
        c.done = true;
      }
      String token = EmailIdentity.sign(emailKey, issuer, "gaterook", c.address, c.nonce,
          Instant.now().minusSeconds(1));
      return json(200, TeamsJson.object().put("idToken", token));
    }
    if (method.equals("POST") && target.equals("/v1/auth/sessions")) {
      JsonNode body = TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body");
      IdentityProvider email = new IdentityProvider.Email(issuer, "gaterook",
          kid -> kid.equals(emailKey.id()) ? emailKey.publicKey() : null);
      DeviceCertificates.Verified v = DeviceCertificates.verify(DeviceCertificates.Certificate.fromJson(
          body.get("certificate")), List.of(email), (uri, kid) -> null,
          DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), Clock.systemUTC());
      Dpop.Proof proof = Dpop.verify(r.getHeaders().get("DPoP"), "POST", url, null, null, Instant.now());
      if (!proof.jkt().equals(v.deviceId())) {
        throw new IllegalStateException("DPoP key isn't the certificate's device key");
      }
      sessions.incrementAndGet();
      ObjectNode answer = TeamsJson.object();
      answer.set("session", tokens());
      answer.set("account", TeamsJson.object().put("id", "ac_" + v.identity().accountKey().substring(6, 28))
          .put("provider", "email").put("accountKey", v.identity().accountKey()).putNull("organization")
          .put("email", v.identity().email()).putNull("name"));
      answer.set("device", TeamsJson.object().put("id", v.deviceId()).put("state", "active"));
      return json(201, answer);
    }
    if (method.equals("POST") && target.equals("/v1/auth/tokens")) {
      return json(200, tokens());
    }
    if (method.equals("POST") && target.equals("/v1/auth/revalidations")) {
      revalidations.incrementAndGet();
      return json(409, TeamsJson.object().put("code", "conflict").put("title", "No"));
    }
    String token = r.getHeaders().get("Authorization");
    if (token == null || !token.startsWith("DPoP gts_")) {
      return json(401, TeamsJson.object().put("code", "unauthorized").put("title", "Unauthorized"));
    }
    if (method.equals("GET") && (target.equals("/v1/orgs") || target.startsWith("/v1/orgs?"))) {
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json").body("[]").build();
    }
    if (method.equals("DELETE") && target.equals("/v1/auth/sessions/current")) {
      return new MockResponse.Builder().code(204).build();
    }
    return json(404, TeamsJson.object().put("code", "not-found").put("title", "Not found"));
  }

  /** A session of an emailed code: no revalidation is due within its six months. */
  private static ObjectNode tokens() {
    Instant now = Instant.now();
    return TeamsJson.object().put("accessToken", "gts_access").put("accessExpiresAt",
        now.plus(Duration.ofMinutes(10)).toString()).put("refreshToken", "gtr_refresh")
        .put("refreshExpiresAt", now.plus(Duration.ofDays(180)).toString())
        .put("revalidateBy", now.plus(Duration.ofDays(180)).toString());
  }

  private static MockResponse json(int code, JsonNode body) {
    return new MockResponse.Builder().code(code).addHeader("Content-Type", "application/json")
        .body(body.toString()).build();
  }

  private TestCore start(String name, String emailKeys) {
    return TestCore.start(name, "--gateway.teams.url=" + service.url("/"), "--gateway.teams.email-keys=" + emailKeys);
  }

  /** Another eight digits than {@code code}. */
  private static String other(String code) {
    return code.equals("00000000") ? "11111111" : "00000000";
  }

  private static OrgSigner signer(KeyPair pair) {
    ECPublicKey publicKey = (ECPublicKey) pair.getPublic();
    String id = EcKeys.thumbprint(publicKey);
    return new OrgSigner() {
      @Override
      public String id() {
        return id;
      }

      @Override
      public ECPublicKey publicKey() {
        return publicKey;
      }

      @Override
      public byte[] sign(byte[] data) {
        return EcKeys.sign(pair.getPrivate(), data);
      }
    };
  }

  private static ListAppender<ILoggingEvent> listen() {
    ListAppender<ILoggingEvent> appender = new ListAppender<>();
    appender.start();
    ((Logger) LoggerFactory.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME)).addAppender(appender);
    return appender;
  }

  private static void stopListening(ListAppender<ILoggingEvent> appender) {
    ((Logger) LoggerFactory.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME)).detachAppender(appender);
    appender.stop();
  }
}
