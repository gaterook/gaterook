package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.LoopbackCallback;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.teams.protocol.VerifiedIdentity;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Supplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * Signing in to team features (docs/teams.md §3, §4): the person signs in at Google or Microsoft in their own browser,
 * as a native app does (RFC 8252: loopback redirect, PKCE, {@code state}), and the ID token's {@code nonce} binds this
 * home's device key through the cic. The core verifies the token itself, signs the certificate with the device key, and
 * enrolls the device at the Team Service with a DPoP proof of the same key.
 *
 * <p>The renderer names a sign-in by its id only; Electron main asks for its authorization page
 * ({@code /internal/team-sign-ins/{id}/authorization}) and opens it.
 */
@Component
public class TeamSignIns implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(TeamSignIns.class);
  private static final Duration LIFETIME = Duration.ofMinutes(10);
  private static final String CALLBACK_PATH = "/callback";
  static final String EVENT = "team.sign-in";

  /**
   * One sign-in as the UI sees it.
   *
   * @param state {@code waiting}, {@code signed-in}, {@code failed}, {@code cancelled} or {@code expired}
   */
  public record View(String id, String state, String provider, String message, String email) {}

  /** What a sign-in sends about this computer when it enrolls the device. */
  public record DeviceFacts(String name, String platform, String appVersion, String protection) {}

  private final TeamsConfig config;
  private final TeamDevices devices;
  private final TeamAccounts accounts;
  private final TeamServiceClient client;
  private final IdpTokens idp;
  private final KeySets keySets;
  private final EventBus events;
  private final Clock clock;
  private final Supplier<DeviceFacts> facts;
  private final SecureRandom random = new SecureRandom();
  private final Map<String, Flow> flows = new ConcurrentHashMap<>();
  /** Held while a finished sign-in becomes this home's account, and while a new sign-in supersedes earlier ones. */
  private final Object signingIn = new Object();

  public TeamSignIns(TeamsConfig config, TeamDevices devices, TeamAccounts accounts, TeamServiceClient client,
      IdpTokens idp, KeySets keySets, EventBus events, Clock clock, TeamDeviceFacts facts) {
    this.config = config;
    this.devices = devices;
    this.accounts = accounts;
    this.client = client;
    this.idp = idp;
    this.keySets = keySets;
    this.events = events;
    this.clock = clock;
    this.facts = facts::current;
  }

  /**
   * Starts a sign-in with {@code provider}. {@code sameAccount}: the account this home's key already serves signs in
   * again and keeps the key; otherwise a sign-in of another account gets a new key.
   */
  public View start(String provider, boolean sameAccount) {
    sweep();
    // One sign-in at a time: an earlier one that still waits gives up its listener, and one whose browser already
    // came back no longer signs anyone in. Otherwise two could finish, and the one started first could win.
    synchronized (signingIn) {
      flows.values().forEach(f -> f.superseded = true);
    }
    flows.values().forEach(f -> f.end("cancelled", "Another sign-in was started."));
    TeamsConfig.Endpoints endpoints = config.endpoints(provider).orElseThrow(() -> ProblemException.unprocessable(
        "Not offered", "This GateRook build doesn't sign in with " + provider + ".", "/provider"));
    Optional<TeamDevices.Stored> stored = devices.stored();
    DeviceKey key = devices.forSignIn(sameAccount);
    String expectedAccount = sameAccount ? stored.map(TeamDevices.Stored::accountKey).orElse(null) : null;
    String loginHint = sameAccount ? stored.map(TeamDevices.Stored::accountLabel).orElse(null) : null;
    String challenge;
    try {
      challenge = TeamsJson.text(client.challenge(), "challenge", 64, "challenge");
    } catch (TeamServiceClient.Failure | ProtocolException e) {
      throw ProblemException.conflict("Team Service unavailable", e.getMessage());
    }
    ObjectNode cic = Cic.create(Cic.Purpose.ENROLL, key.publicKey(), challenge, clock.instant(), random);
    String verifier = B64.encode(randomBytes(32));
    String state = B64.encode(randomBytes(32));
    Flow flow = new Flow(Ids.next("tsi_"), endpoints, key, expectedAccount, cic, challenge, state, verifier);
    try {
      flow.callback = LoopbackCallback.open(endpoints.loopbackHost(), 0, CALLBACK_PATH, flow::handle);
    } catch (IOException e) {
      throw ProblemException.conflict("No free port", "GateRook couldn't listen for the sign-in on this computer: "
          + e.getMessage());
    }
    Map<String, String> q = new LinkedHashMap<>();
    q.put("client_id", endpoints.clientId());
    q.put("response_type", "code");
    q.put("redirect_uri", flow.callback.redirectUri().toString());
    q.put("scope", endpoints.scopes());
    q.put("state", state);
    q.put("nonce", Cic.nonce(cic));
    q.put("code_challenge", B64.encode(Hashes.sha256(verifier)));
    q.put("code_challenge_method", "S256");
    q.put("prompt", "select_account");
    if (loginHint != null) {
      q.put("login_hint", loginHint);
    }
    q.putAll(endpoints.extra());
    flow.authorizationUrl = URI.create(endpoints.authorize() + "?" + IdpTokens.encode(q));
    flows.put(flow.id, flow);
    // The listener closes when the sign-in's time is up, whether or not anyone asks about it again.
    Thread.ofVirtual().name("team-sign-in-" + flow.id).start(() -> {
      try {
        Thread.sleep(LIFETIME);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
      flow.end("expired", "The sign-in took too long. Start a new one.");
    });
    return flow.view();
  }

  public View view(String id) {
    sweep();
    return flow(id).view();
  }

  /** The page Electron opens for {@code id}. */
  public String authorizationUrl(String id) {
    sweep();
    Flow f = flow(id);
    if (!f.phase.equals("waiting")) {
      throw ProblemException.conflict("Sign-in over", "This sign-in is " + f.phase + ". Start a new one.");
    }
    return f.authorizationUrl.toString();
  }

  public void cancel(String id) {
    Flow f = flows.remove(id);
    if (f != null) {
      f.end("cancelled", "Cancelled.");
    }
  }

  @Override
  public void destroy() {
    flows.values().forEach(f -> f.end("cancelled", "GateRook stopped."));
    flows.clear();
  }

  private Flow flow(String id) {
    Flow f = id == null ? null : flows.get(id);
    if (f == null) {
      throw ProblemException.notFound("No such sign-in", "This sign-in isn't known any more. Start a new one.");
    }
    return f;
  }

  private void sweep() {
    Instant now = clock.instant();
    flows.values().removeIf(f -> {
      if (f.expiresAt.isBefore(now.minus(LIFETIME))) {
        f.end("expired", "The sign-in took too long. Start a new one.");
        return true;
      }
      if (f.expiresAt.isBefore(now)) {
        f.end("expired", "The sign-in took too long. Start a new one.");
      }
      return false;
    });
  }

  private byte[] randomBytes(int n) {
    byte[] b = new byte[n];
    random.nextBytes(b);
    return b;
  }

  private void publish(Flow f) {
    ObjectNode data = JsonNodeFactory.instance.objectNode().put("id", f.id).put("state", f.phase);
    events.publish(EVENT, data);
  }

  private final class Flow {
    final String id;
    final TeamsConfig.Endpoints endpoints;
    final DeviceKey key;
    final String expectedAccount;
    final ObjectNode cic;
    final String challenge;
    final String state;
    final String verifier;
    final Instant expiresAt;
    LoopbackCallback callback;
    URI authorizationUrl;
    volatile String phase = "waiting";
    /** The browser's callback is finishing the sign-in outside the monitor. */
    private boolean finishing;
    /** A later sign-in was started: this one signs nobody in any more. */
    private volatile boolean superseded;
    volatile String message;
    volatile String email;

    Flow(String id, TeamsConfig.Endpoints endpoints, DeviceKey key, String expectedAccount, ObjectNode cic,
        String challenge, String state, String verifier) {
      this.id = id;
      this.endpoints = endpoints;
      this.key = key;
      this.expectedAccount = expectedAccount;
      this.cic = cic;
      this.challenge = challenge;
      this.state = state;
      this.verifier = verifier;
      this.expiresAt = clock.instant().plus(LIFETIME);
    }

    View view() {
      return new View(id, phase, endpoints.provider(), message, email);
    }

    synchronized void end(String phase, String message) {
      if (this.phase.equals("waiting") && !finishing) {
        this.phase = phase;
        this.message = message;
        if (callback != null) {
          callback.close();
        }
        publish(this);
      }
    }

    /**
     * The browser came back. The flow's monitor is held only to decide that this callback is the one that finishes
     * the sign-in; the exchanges with the identity provider and the Team Service run outside it, so a server that
     * stalls blocks neither this flow's view nor a later sign-in.
     */
    LoopbackCallback.Page handle(Map<String, String> query) {
      String code;
      synchronized (this) {
        if (!phase.equals("waiting") || finishing) {
          return new LoopbackCallback.Page(400, "Sign-in over", "This sign-in has ended already. Go back to "
              + "GateRook.", true);
        }
        String got = query.getOrDefault("state", "");
        if (!MessageDigest.isEqual(got.getBytes(StandardCharsets.UTF_8), state.getBytes(StandardCharsets.UTF_8))) {
          return new LoopbackCallback.Page(400, "Not this sign-in", "This isn't the sign-in GateRook is waiting "
              + "for. Go back to GateRook and try again.", false);
        }
        if (query.containsKey("error")) {
          String error = query.get("error");
          fail(error.equals("access_denied") ? "You didn't allow GateRook to sign you in." : "The sign-in was "
              + "refused (" + clip(error) + ").");
          return failedPage();
        }
        code = query.get("code");
        if (code == null || code.isEmpty()) {
          fail("The browser came back without a sign-in.");
          return failedPage();
        }
        // From here this callback owns the flow: a second callback, a cancel or the expiry no longer end it.
        finishing = true;
      }
      String failure = null;
      try {
        finish(code);
      } catch (IdpTokens.Refused | TeamServiceClient.Failure | ProtocolException | ProblemException e) {
        failure = e.getMessage();
      } catch (RuntimeException e) {
        log.warn("Team sign-in failed", e);
        failure = "GateRook couldn't finish the sign-in: " + e.getMessage();
      }
      synchronized (this) {
        finishing = false;
        if (failure != null) {
          fail(failure);
          return failedPage();
        }
        phase = "signed-in";
        message = null;
        publish(this);
        return new LoopbackCallback.Page(200, "Signed in to GateRook", "You can close this tab and go back to "
            + "GateRook.", true);
      }
    }

    private void finish(String code) {
      IdpTokens.Issued issued = idp.exchange(endpoints, code, callback.redirectUri(), verifier);
      DeviceCertificates.Certificate cert = DeviceCertificates.create(key, issued.idToken(), cic);
      DeviceCertificates.Verified verified = DeviceCertificates.verify(cert, config.providers(), keySets,
          new DeviceCertificates.Expectation(Cic.Purpose.ENROLL, challenge, LIFETIME.plusMinutes(5)), clock);
      VerifiedIdentity identity = verified.identity();
      email = identity.email() != null ? identity.email() : identity.username();
      if (expectedAccount != null && !expectedAccount.equals(identity.accountKey())) {
        throw ProblemException.conflict("Another account", "You signed in as " + email + ", but this computer's "
            + "team key belongs to another account. Choose Use another account to sign in as " + email + ".");
      }
      DeviceFacts d = facts.get();
      ObjectNode body = TeamsJson.object();
      body.set("certificate", cert.toJson());
      body.set("device", TeamsJson.object().put("name", d.name()).put("platform", d.platform())
          .put("appVersion", d.appVersion()).put("keyClass", "software").put("protection", d.protection()));
      JsonNode answer = client.call("POST", "/v1/auth/sessions", body, key, null);
      JsonNode account = answer == null ? null : answer.get("account");
      if (account == null || !identity.accountKey().equals(account.path("accountKey").asString(""))) {
        throw new TeamServiceClient.Failure(502, "bad-answer", "Wrong account", "The Team Service answered for "
            + "another account.");
      }
      String accountId = account.path("id").asString("");
      if (!accountId.startsWith("ac_") || accountId.length() > 64) {
        throw new TeamServiceClient.Failure(502, "bad-answer", "Unreadable answer", "The Team Service sent no "
            + "account id.");
      }
      TeamAccounts.Tokens tokens = TeamAccounts.Tokens.parse(answer.get("session"));
      synchronized (signingIn) {
        if (superseded) {
          throw ProblemException.conflict("Another sign-in started", "Another sign-in was started meanwhile, so "
              + "this one signed nobody in.");
        }
        devices.bind(key, identity.accountKey(), email);
        accounts.signedIn(identity, accountId, key.id(), issued.refreshToken(), tokens);
      }
    }

    private void fail(String text) {
      phase = "failed";
      message = text;
      publish(this);
    }

    private LoopbackCallback.Page failedPage() {
      return new LoopbackCallback.Page(400, "Sign-in failed", message + " Go back to GateRook to try again.", true);
    }
  }

  private static String clip(String s) {
    String t = s.replaceAll("[^A-Za-z0-9_.-]", "");
    return t.length() > 60 ? t.substring(0, 60) : t;
  }
}
