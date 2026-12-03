package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.LoopbackCallback;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.teams.protocol.Addresses;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.EmailIdentity;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.MailDomains;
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
import java.util.regex.Pattern;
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
 *
 * <p>A personal address that no identity provider vouches for signs in by emailed code instead ({@link #startEmail}):
 * the Team Service mails a code to the address for this device key, and when the person types it here, signs an email
 * identity whose {@code nonce} binds the same key; the core verifies it with the email-identity key its build pins and
 * enrolls the device as for any sign-in. The code goes from the page to the Team Service once and is kept nowhere: no
 * view, event, message or log holds it.
 */
@Component
@org.springframework.context.annotation.DependsOn("emailKeyPins")
public class TeamSignIns implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(TeamSignIns.class);
  private static final Duration LIFETIME = Duration.ofMinutes(10);
  private static final String CALLBACK_PATH = "/callback";
  static final String EVENT = "team.sign-in";
  /** The longest an emailed code is waited for, whatever the Team Service says: its codes last ten minutes. */
  private static final Duration CODE_LIFETIME = Duration.ofMinutes(15);
  /** An emailed code as the person types it, once spaces and dashes are left out. */
  private static final Pattern CODE = Pattern.compile("[0-9]{8}");
  private static final Pattern CODE_ID = Pattern.compile("ec_[A-Za-z0-9_-]{22}");

  /**
   * One sign-in as the UI sees it.
   *
   * @param state         {@code waiting} (the browser's round), {@code code-sent} (an emailed code is awaited),
   *                      {@code signed-in} (or {@code confirmed}, for a confirmation), {@code failed},
   *                      {@code cancelled} or {@code expired}
   * @param kind          {@code sign-in}, or {@code confirm} when the signed-in person confirms who they are
   * @param codeExpiresAt until when the emailed code can be typed; {@code null} for a sign-in in the browser
   * @param resendAfter   from when another code may be asked for; {@code null} for a sign-in in the browser
   */
  public record View(String id, String state, String provider, String message, String email, String kind,
      Instant codeExpiresAt, Instant resendAfter) {}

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
  private final Map<String, EmailFlow> emailFlows = new ConcurrentHashMap<>();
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
    supersedeAll();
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
    supersedeAll();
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

  /** Every sign-in under way, in the browser or by emailed code, gives way to a new one. */
  private void supersedeAll() {
    synchronized (signingIn) {
      flows.values().forEach(f -> f.superseded = true);
      emailFlows.values().forEach(f -> f.superseded = true);
    }
    flows.values().forEach(f -> f.end("cancelled", "Another sign-in was started."));
    emailFlows.values().forEach(f -> f.end("cancelled", "Another sign-in was started."));
  }

  /**
   * Starts a sign-in by emailed code for {@code typed}, an address at a public mail domain no identity provider
   * vouches for (docs/teams.md §3): the Team Service mails a code to it, bound to this device key. {@code sameAccount}
   * keeps the key of the account this computer serves, which must be this address's.
   *
   * @throws ProblemException 422 when this build doesn't sign in by code, or the address isn't one a code is for
   */
  public View startEmail(String typed, boolean sameAccount) {
    sweep();
    if (!config.emailOffered()) {
      throw ProblemException.unprocessable("Not offered", "This GateRook build doesn't sign in with an emailed code.",
          "/provider");
    }
    String address;
    try {
      address = Addresses.normalize(typed);
    } catch (ProtocolException e) {
      throw ProblemException.unprocessable("Not an email address", "Type the address the code goes to, such as "
          + "name@outlook.com.", "/address");
    }
    if (!EmailIdentity.offeredFor(address)) {
      String domain = address.substring(address.indexOf('@') + 1);
      throw ProblemException.unprocessable(MailDomains.signInVouches(domain) ? "Sign in with Google" : "Use your work "
          + "account", MailDomains.signInVouches(domain) ? "Google vouches for " + address + ": choose Continue with "
          + "Google." : "GateRook emails codes only to personal addresses at public mail services such as Outlook, "
          + "Yahoo or iCloud. For " + address + ", sign in with your organization's Google Workspace or Microsoft "
          + "account.", "/address");
    }
    supersedeAll();
    Optional<TeamDevices.Stored> stored = devices.stored();
    String expectedAccount = sameAccount ? stored.map(TeamDevices.Stored::accountKey).orElse(null) : null;
    if (expectedAccount != null && !expectedAccount.equals(EmailIdentity.accountKey(address))) {
      throw ProblemException.conflict("Another account", "This computer's team key belongs to another account. "
          + "Choose Use another account to sign in as " + address + ".");
    }
    DeviceKey key = devices.forSignIn(sameAccount);
    EmailFlow flow = new EmailFlow(Ids.next("tsi_"), key, address, expectedAccount);
    flow.requestCode();
    emailFlows.put(flow.id, flow);
    return flow.view();
  }

  /**
   * The person typed the code of emailed sign-in {@code id}: it goes to the Team Service once, and the identity that
   * comes back is verified here and enrolls this device. A wrong code leaves the sign-in waiting, with the tries left.
   */
  public View submitCode(String id, String typed) {
    sweep();
    EmailFlow f = emailFlow(id);
    String code = typed == null ? "" : typed.replaceAll("[\\s-]", "");
    if (!CODE.matcher(code).matches()) {
      throw ProblemException.unprocessable("Eight digits", "The code is the eight digits in the email GateRook "
          + "sent to " + f.address + ".", "/code");
    }
    return f.redeem(code);
  }

  /** Asks for another code for emailed sign-in {@code id}: the earlier one stops working. */
  public View resendCode(String id) {
    sweep();
    EmailFlow f = emailFlow(id);
    if (!f.phase.equals("code-sent") && !f.phase.equals("expired")) {
      throw ProblemException.conflict("Sign-in over", "This sign-in is " + f.phase + ". Start a new one.");
    }
    if (f.resendAfter != null && clock.instant().isBefore(f.resendAfter)) {
      throw ProblemException.conflict("Wait a moment", "Another code can be asked for in "
          + Math.max(1, Duration.between(clock.instant(), f.resendAfter).toSeconds()) + " seconds.");
    }
    f.requestCode();
    return f.view();
  }

  private EmailFlow emailFlow(String id) {
    EmailFlow f = id == null ? null : emailFlows.get(id);
    if (f == null) {
      throw ProblemException.notFound("No such sign-in", "This sign-in isn't known any more. Start a new one.");
    }
    return f;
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
    EmailFlow e = id == null ? null : emailFlows.get(id);
    return e != null ? e.view() : flow(id).view();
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
    EmailFlow e = emailFlows.remove(id);
    if (e != null) {
      e.end("cancelled", "Cancelled.");
    }
  }

  @Override
  public void destroy() {
    flows.values().forEach(f -> f.end("cancelled", "GateRook stopped."));
    flows.clear();
    emailFlows.values().forEach(f -> f.end("cancelled", "GateRook stopped."));
    emailFlows.clear();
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
    emailFlows.values().removeIf(f -> {
      Instant until = f.codeExpires == null ? f.startedAt.plus(LIFETIME) : f.codeExpires;
      if (until.isBefore(now)) {
        f.end("expired", "The code ran out. Ask for a new one.");
      }
      return until.isBefore(now.minus(LIFETIME));
    });
  }

  private byte[] randomBytes(int n) {
    byte[] b = new byte[n];
    random.nextBytes(b);
    return b;
  }

  private void publish(Flow f) {
    publish(f.id, f.phase);
  }

  /**
   * Enrolls this home's device with a certificate it verified itself: the device facts and the certificate go to the
   * Team Service with a DPoP proof of the same key, and the account its answer names, which must be the
   * certificate's, becomes this home's, unless a later sign-in started meanwhile ({@code superseded}).
   *
   * @param idpRefresh the identity provider's refresh token, or {@code null} (an emailed code issues none)
   */
  private void enroll(DeviceKey key, DeviceCertificates.Certificate cert, VerifiedIdentity identity,
      String expectedAccount, String idpRefresh, java.util.function.BooleanSupplier superseded) {
    String label = identity.email() != null ? identity.email() : identity.username();
    if (expectedAccount != null && !expectedAccount.equals(identity.accountKey())) {
      throw ProblemException.conflict("Another account", "You signed in as " + label + ", but this computer's "
          + "team key belongs to another account. Choose Use another account to sign in as " + label + ".");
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
      if (superseded.getAsBoolean()) {
        throw ProblemException.conflict("Another sign-in started", "Another sign-in was started meanwhile, so "
            + "this one signed nobody in.");
      }
      devices.bind(key, identity.accountKey(), label);
      accounts.signedIn(identity, accountId, key.id(), idpRefresh, tokens);
    }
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
      return new View(id, phase, endpoints.provider(), message, email, then == null ? "sign-in" : "confirm", null,
          null);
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
      enroll(key, cert, identity, expectedAccount, issued.refreshToken(), () -> superseded);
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

  /**
   * A sign-in by emailed code: the claims that bind this device key, the code the Team Service mailed for them, and
   * what became of it. The code the person types is never stored: {@link #redeem} sends it once and forgets it.
   */
  private final class EmailFlow {
    final String id;
    final DeviceKey key;
    final String address;
    final String expectedAccount;
    final Instant startedAt = clock.instant();
    /** The claims of the code asked for last, its challenge and its id at the Team Service. */
    private ObjectNode cic;
    private String context;
    private String codeId;
    volatile Instant codeExpires;
    volatile Instant resendAfter;
    volatile String phase = "code-sent";
    volatile String message;
    /** A later sign-in was started: this one signs nobody in any more. */
    volatile boolean superseded;
    /** A code is on its way to the Team Service: nothing else ends or changes this sign-in meanwhile. */
    private boolean finishing;

    EmailFlow(String id, DeviceKey key, String address, String expectedAccount) {
      this.id = id;
      this.key = key;
      this.address = address;
      this.expectedAccount = expectedAccount;
    }

    View view() {
      return new View(id, phase, EmailIdentity.PROVIDER, message, address, "sign-in", codeExpires, resendAfter);
    }

    synchronized void end(String phase, String message) {
      if ((this.phase.equals("code-sent") || this.phase.equals("expired")) && !finishing) {
        this.phase = phase;
        this.message = message;
        publish(id, phase);
      }
    }

    /**
     * Asks the Team Service to mail a code for new claims of this device key: a fresh challenge each time, so the
     * code that comes back can still enroll the device. The earlier code stops working at the service.
     */
    void requestCode() {
      String challenge;
      try {
        challenge = TeamsJson.text(client.challenge(), "challenge", 64, "challenge");
      } catch (TeamServiceClient.Failure | ProtocolException e) {
        throw unavailable(e);
      }
      ObjectNode claims = Cic.create(Cic.Purpose.ENROLL, key.publicKey(), challenge, clock.instant(), random);
      ObjectNode body = TeamsJson.object().put("address", address).put("nonce", Cic.nonce(claims))
          .put("platform", facts.get().platform());
      JsonNode answer;
      try {
        answer = client.call("POST", "/v1/auth/email-codes", body, key, null);
      } catch (TeamServiceClient.Failure f) {
        throw refusedCode(f);
      }
      Instant now = clock.instant();
      String requested = answer == null ? "" : answer.path("id").asString("");
      Instant expires = time(answer, "expiresAt");
      Instant resend = time(answer, "resendAfter");
      if (!CODE_ID.matcher(requested).matches() || expires == null || !expires.isAfter(now)) {
        throw ProblemException.conflict("Team Service unavailable", "GateRook's team service answered with "
            + "something this computer can't use. Try again later.");
      }
      synchronized (this) {
        if (superseded) {
          throw ProblemException.conflict("Another sign-in started", "Another sign-in was started meanwhile.");
        }
        cic = claims;
        context = challenge;
        codeId = requested;
        // Never longer than a code lasts, whatever the answer says.
        codeExpires = expires.isAfter(now.plus(CODE_LIFETIME)) ? now.plus(CODE_LIFETIME) : expires;
        resendAfter = resend == null || resend.isAfter(now.plus(CODE_LIFETIME)) ? now.plus(Duration.ofMinutes(1))
            : resend;
        phase = "code-sent";
        message = null;
      }
      publish(id, phase);
    }

    /**
     * Sends {@code code} once for the code asked for last. The Team Service answers an email identity for this
     * device's claims, which this home verifies with its pinned key, for this very address, and enrolls; a wrong code
     * leaves the sign-in waiting with the tries the service counts.
     */
    View redeem(String code) {
      String requested;
      ObjectNode claims;
      String challenge;
      synchronized (this) {
        if (!phase.equals("code-sent") || finishing) {
          throw ProblemException.conflict("Sign-in over", "This sign-in is " + phase + ". Start a new one.");
        }
        if (codeExpires == null || !clock.instant().isBefore(codeExpires)) {
          phase = "expired";
          message = "The code ran out. Ask for a new one.";
          publish(id, phase);
          return view();
        }
        finishing = true;
        requested = codeId;
        claims = cic;
        challenge = context;
      }
      String failure = null;
      String next = "failed";
      try {
        JsonNode answer = client.call("POST", "/v1/auth/email-codes/" + requested + "/token",
            TeamsJson.object().put("code", code), key, null);
        String token = TeamsJson.text(answer, "idToken", EmailIdentity.MAX_CHARS, "The Team Service's answer");
        DeviceCertificates.Certificate cert = DeviceCertificates.create(key, token, claims);
        DeviceCertificates.Verified verified = DeviceCertificates.verify(cert, config.providers(), keySets,
            new DeviceCertificates.Expectation(Cic.Purpose.ENROLL, challenge, CODE_LIFETIME.plusMinutes(5)), clock);
        VerifiedIdentity identity = verified.identity();
        if (!EmailIdentity.PROVIDER.equals(identity.provider()) || !address.equals(identity.email())) {
          throw ProblemException.conflict("Not this address", "The Team Service vouched for another address than "
              + address + ", so nobody was signed in.");
        }
        enroll(key, cert, identity, expectedAccount, null, () -> superseded);
      } catch (TeamServiceClient.Failure e) {
        if ("wrong-code".equals(e.code()) && e.attemptsLeft() != 0) {
          next = "code-sent";
          failure = "That isn't the code GateRook sent to " + address + "."
              + (e.attemptsLeft() > 0 ? " " + e.attemptsLeft() + (e.attemptsLeft() == 1 ? " try" : " tries")
                  + " left." : " Check it and try again.");
        } else if ("wrong-code".equals(e.code()) || "code-expired".equals(e.code())) {
          next = "expired";
          failure = "wrong-code".equals(e.code()) ? "That code was wrong too many times. Ask for a new one."
              : "The code ran out or was replaced. Ask for a new one.";
        } else if ("rate-limited".equals(e.code()) || e.status() == 429) {
          // Too many tries from this network: the code still works once the wait is over.
          next = "code-sent";
          long minutes = Math.max(1, (e.retryAfter().toSeconds() + 59) / 60);
          failure = "Too many codes were tried from this network. Try again in " + minutes
              + (minutes == 1 ? " minute." : " minutes.");
        } else {
          // Nothing answered, or the service was busy: the same code can be typed again while it lasts.
          next = e.status() == 0 || e.status() >= 500 ? "code-sent" : "failed";
          failure = TeamServiceWords.sentence(e);
        }
      } catch (ProtocolException e) {
        failure = "The Team Service's answer couldn't be verified here, so nobody was signed in ("
            + clip(e.code()) + ").";
      } catch (ProblemException e) {
        failure = e.getMessage();
      } catch (RuntimeException e) {
        log.warn("Team sign-in by emailed code failed: {}", e.getClass().getSimpleName());
        failure = "GateRook couldn't finish the sign-in. Try again.";
      }
      synchronized (this) {
        finishing = false;
        if (failure == null) {
          phase = "signed-in";
          message = null;
        } else {
          phase = superseded ? "cancelled" : next;
          message = failure;
        }
        publish(id, phase);
        return view();
      }
    }
  }

  private void publish(String id, String phase) {
    ObjectNode data = JsonNodeFactory.instance.objectNode().put("id", id).put("state", phase);
    events.publish(EVENT, data);
  }

  /** A refused code request in GateRook's words: an address no code is for, or too many codes in a while. */
  private static ProblemException refusedCode(TeamServiceClient.Failure f) {
    if ("email-code-not-offered".equals(f.code())) {
      return ProblemException.unprocessable("Use your work account", "GateRook emails codes only to personal "
          + "addresses at public mail services such as Outlook, Yahoo or iCloud.", "/address");
    }
    if ("rate-limited".equals(f.code()) || f.status() == 429) {
      long minutes = Math.max(1, (f.retryAfter().toSeconds() + 59) / 60);
      return ProblemException.conflict("Too many codes", "Too many codes were asked for this address or from this "
          + "network. Try again in " + minutes + (minutes == 1 ? " minute." : " minutes."));
    }
    return unavailable(f);
  }

  private static Instant time(JsonNode answer, String member) {
    if (answer == null || !answer.path(member).isString()) {
      return null;
    }
    try {
      return Instant.parse(answer.path(member).asString(""));
    } catch (java.time.format.DateTimeParseException e) {
      return null;
    }
  }

  private static String clip(String s) {
    String t = s.replaceAll("[^A-Za-z0-9_.-]", "");
    return t.length() > 60 ? t.substring(0, 60) : t;
  }
}
