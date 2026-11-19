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
 * <p>The same round through the browser confirms the signed-in person for one thing they are about to do
 * ({@link #confirm}): accepting a share takes a certificate whose context is the request it accompanies, which no
 * refresh token can produce, since only an authorization request carries a {@code nonce}.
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
   * @param state {@code waiting}, {@code signed-in} (or {@code confirmed}, for a confirmation), {@code failed},
   *              {@code cancelled} or {@code expired}
   * @param kind  {@code sign-in}, or {@code confirm} when the signed-in person confirms who they are
   */
  public record View(String id, String state, String provider, String message, String email, String kind) {}

  /** What a confirmation is for: runs once the person confirmed, with this device's certificate of it. */
  @FunctionalInterface
  public interface Confirmed {
    /**
     * @param certificate this device's certificate for the confirmation's purpose and context
     * @param verified    the same certificate as this home verified it against the identity provider's keys
     * @throws RuntimeException with the reason the person reads when what the confirmation was for didn't happen
     */
    void accept(DeviceCertificates.Certificate certificate, DeviceCertificates.Verified verified);
  }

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
      throw unavailable(e);
    }
    ObjectNode cic = Cic.create(Cic.Purpose.ENROLL, key.publicKey(), challenge, clock.instant(), random);
    return open(endpoints, key, expectedAccount, loginHint, cic, Cic.Purpose.ENROLL, challenge, null);
  }

  /**
   * Starts a confirmation of the signed-in person: the browser round as for a sign-in, with the account that is signed
   * in, for a certificate of {@code purpose} whose context is {@code context}. Nobody is signed in or out by it, and
   * the identity provider issues no refresh token for it. {@code then} runs once, when the person confirmed as the
   * signed-in account.
   *
   * @throws ProblemException 409 when nobody is signed in
   */
  public View confirm(Cic.Purpose purpose, String context, Confirmed then) {
    if (purpose == Cic.Purpose.ENROLL || context == null || then == null) {
      throw new IllegalArgumentException("A confirmation has a purpose of its own, a context and something to do");
    }
    sweep();
    TeamAccounts.Account account = accounts.current().filter(a -> !a.state().equals("session-ended"))
        .orElseThrow(() -> ProblemException.conflict("Signed out", "Sign in to GateRook Teams first."));
    TeamsConfig.Endpoints offered = config.endpoints(account.provider()).orElseThrow(() -> ProblemException.conflict(
        "Not offered", "This GateRook build doesn't sign in with " + account.provider() + " any more."));
    // Only who the person is: no refresh token is asked for.
    TeamsConfig.Endpoints endpoints = new TeamsConfig.Endpoints(offered.provider(), offered.authorize(),
        offered.token(), offered.scopes().replace(" offline_access", ""), offered.loopbackHost(), Map.of(),
        offered.clientId(), offered.clientSecret());
    DeviceKey key = accounts.key();
    if (!key.id().equals(account.deviceId())) {
      throw ProblemException.conflict("Signed out", "Sign in to GateRook Teams again first.");
    }
    synchronized (signingIn) {
      flows.values().forEach(f -> f.superseded = true);
    }
    flows.values().forEach(f -> f.end("cancelled", "Another sign-in was started."));
    ObjectNode cic = Cic.create(purpose, key.publicKey(), context, clock.instant(), random);
    return open(endpoints, key, account.accountKey(), account.email(), cic, purpose, context, then);
  }

  /**
   * Starts a reconfirmation of the signed-in person (docs/teams.md §4): a confirmation whose context is a challenge
   * of the Team Service's, as a sign-in's is; {@code then} sends the certificate it makes.
   */
  public View reconfirm(Confirmed then) {
    String challenge;
    try {
      challenge = TeamsJson.text(client.challenge(), "challenge", 64, "challenge");
    } catch (TeamServiceClient.Failure | ProtocolException e) {
      throw unavailable(e);
    }
    return confirm(Cic.Purpose.RECONFIRM, challenge, then);
  }

  /** A sign-in that can't start because the Team Service didn't give a challenge, in GateRook's words. */
  private static ProblemException unavailable(RuntimeException e) {
    return ProblemException.conflict("Team Service unavailable", e instanceof TeamServiceClient.Failure f
        ? TeamServiceWords.sentence(f) : "GateRook's team service answered with something this computer can't use. "
            + "Try again later.");
  }

  /** Opens the listener and builds the authorization page of a sign-in or a confirmation. */
  private View open(TeamsConfig.Endpoints endpoints, DeviceKey key, String expectedAccount, String loginHint,
      ObjectNode cic, Cic.Purpose purpose, String context, Confirmed then) {
    String verifier = B64.encode(randomBytes(32));
    String state = B64.encode(randomBytes(32));
    Flow flow = new Flow(Ids.next("tsi_"), endpoints, key, expectedAccount, cic, purpose, context, then, state,
        verifier);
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
    // A share request already names the recipient. Let the provider use that account's browser session.
    if (purpose != Cic.Purpose.ACCEPT) {
      q.put("prompt", "select_account");
    }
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
    final Cic.Purpose purpose;
    /** The Team Service's challenge of a sign-in, or what a confirmation is for. */
    final String context;
    /** What a confirmation does; {@code null} for a sign-in. */
    final Confirmed then;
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
        Cic.Purpose purpose, String context, Confirmed then, String state, String verifier) {
      this.id = id;
      this.endpoints = endpoints;
      this.key = key;
      this.expectedAccount = expectedAccount;
      this.cic = cic;
      this.purpose = purpose;
      this.context = context;
      this.then = then;
      this.state = state;
      this.verifier = verifier;
      this.expiresAt = clock.instant().plus(LIFETIME);
    }

    View view() {
      return new View(id, phase, endpoints.provider(), message, email, then == null ? "sign-in" : "confirm");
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
              + "GateRook.", true, LoopbackCallback.Tone.ATTENTION);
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
      } catch (TeamServiceClient.Failure e) {
        // The service's refusal in GateRook's words, never its own text.
        failure = TeamServiceWords.sentence(e);
      } catch (IdpTokens.Refused | ProtocolException | ProblemException e) {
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
        phase = then == null ? "signed-in" : "confirmed";
        message = null;
        publish(this);
        return new LoopbackCallback.Page(200, then == null ? "Signed in to GateRook" : "Confirmed", "You can close "
            + "this tab and go back to GateRook.", true);
      }
    }

    private void finish(String code) {
      IdpTokens.Issued issued = idp.exchange(endpoints, code, callback.redirectUri(), verifier);
      DeviceCertificates.Certificate cert = DeviceCertificates.create(key, issued.idToken(), cic);
      DeviceCertificates.Verified verified = DeviceCertificates.verify(cert, config.providers(), keySets,
          new DeviceCertificates.Expectation(purpose, context, LIFETIME.plusMinutes(5)), clock);
      VerifiedIdentity identity = verified.identity();
      email = identity.email() != null ? identity.email() : identity.username();
      if (then != null) {
        confirmed(cert, verified);
        return;
      }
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

    /**
     * A confirmation's browser came back: it counts only for the account that started it, while that account is
     * still the one signed in here with the same device key.
     */
    private void confirmed(DeviceCertificates.Certificate cert, DeviceCertificates.Verified verified) {
      if (!expectedAccount.equals(verified.identity().accountKey())) {
        throw ProblemException.conflict("Another account", "You confirmed as " + email + ", but GateRook Teams is "
            + "signed in with another account here. Confirm with the account you are signed in as.");
      }
      synchronized (signingIn) {
        boolean same = accounts.current().filter(a -> a.accountKey().equals(expectedAccount)
            && a.deviceId().equals(key.id())).isPresent();
        if (superseded || !same) {
          throw ProblemException.conflict("Signed in again meanwhile", "The team sign-in of this computer changed "
              + "meanwhile, so nothing was confirmed.");
        }
      }
      then.accept(cert, verified);
    }

    private void fail(String text) {
      phase = "failed";
      message = text;
      publish(this);
    }

    private LoopbackCallback.Page failedPage() {
      return new LoopbackCallback.Page(400, then == null ? "Sign-in failed" : "Not confirmed", message
          + " Go back to GateRook to try again.", true);
    }
  }

  private static String clip(String s) {
    String t = s.replaceAll("[^A-Za-z0-9_.-]", "");
    return t.length() > 60 ? t.substring(0, 60) : t;
  }
}
