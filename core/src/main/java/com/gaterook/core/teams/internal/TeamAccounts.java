package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.MasterKeyChanged;
import com.gaterook.core.platform.MasterKeyLock;
import com.gaterook.core.platform.RowMac;
import com.gaterook.core.teams.internal.persistence.TeamAccountEntity;
import com.gaterook.core.teams.internal.persistence.TeamAccountRepository;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.teams.protocol.VerifiedIdentity;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.Base64;
import java.util.Optional;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The account signed in to team features on this home and its Team Service session (docs/teams.md §5): the access token
 * in memory only, the refresh tokens of the session and of the identity provider sealed in {@code team_account} under a
 * row MAC. Rotation is single-flight, since a refresh token used twice ends the session. Before the service's
 * revalidation deadline the identity provider is asked for a fresh ID token; when it refuses, the person has to sign in
 * again before the deadline.
 */
@Component
public class TeamAccounts implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(TeamAccounts.class);
  static final String TABLE = "team_account";
  private static final Duration EARLY = Duration.ofSeconds(30);
  /**
   * How often the deadline is looked at. The identity provider is asked to vouch again {@link
   * TeamsConfig#REVALIDATE_AHEAD} before the service's deadline, which is a day after the last time, so a running app
   * asks about every six hours, and one that was closed overnight still has most of a day left when it starts.
   */
  private static final Duration CHECK_EVERY = Duration.ofMinutes(30);
  /** How often a development build that shortened the lead time looks ({@code gateway.teams.test.revalidate-ahead}). */
  private static final Duration TEST_CHECK_EVERY = Duration.ofSeconds(10);
  /** The first check after a start: a deadline that passed while the app was closed is met right away. */
  private static final Duration FIRST_CHECK = Duration.ofSeconds(15);
  /**
   * How many fresh identity proofs in a row the Team Service may refuse ({@code stale}, {@code replayed}) before a
   * session that needs proof asks the person to sign in again. A provider can hand out a cached ID token once, so
   * one more try is worth it; a second refusal won't be lifted by waiting, and retries would only keep the person
   * looking at a spinner while sharing stays stopped.
   */
  static final int REFUSED_PROOFS = 2;

  /** The Team Service session as {@code /v1/auth/sessions} and {@code /v1/auth/tokens} return it. */
  public record Tokens(String accessToken, Instant accessExpiresAt, String refreshToken, Instant refreshExpiresAt,
      Instant revalidateBy) {

    static Tokens parse(JsonNode t) {
      if (t == null || !t.isObject()) {
        throw new TeamServiceClient.Failure(502, "bad-answer", "Unreadable answer", "The Team Service sent no tokens.");
      }
      return new Tokens(text(t, "accessToken"), time(t, "accessExpiresAt"), text(t, "refreshToken"),
          time(t, "refreshExpiresAt"), time(t, "revalidateBy"));
    }

    private static String text(JsonNode t, String name) {
      String s = t.path(name).asString("");
      if (s.isEmpty() || s.length() > 512) {
        throw new TeamServiceClient.Failure(502, "bad-answer", "Unreadable answer", "The Team Service's " + name
            + " is missing.");
      }
      return s;
    }

    private static Instant time(JsonNode t, String name) {
      try {
        return Instant.parse(t.path(name).asString(""));
      } catch (DateTimeParseException e) {
        throw new TeamServiceClient.Failure(502, "bad-answer", "Unreadable answer", "The Team Service's " + name
            + " isn't a time.");
      }
    }
  }

  /**
   * The signed-in account as this home knows it.
   *
   * @param state {@code signed-in}, {@code session-ended} (the service ended it: sign in again) or
   *              {@code revalidation-failed} (the identity provider refused a fresh token: sign in before
   *              {@code revalidateBy})
   */
  public record Account(String provider, String accountKey, String accountId, String organization, String email,
      String name, String deviceId, Instant signedInAt, Instant revalidateBy, String state, boolean verificationPending) {}

  private final TeamAccountRepository repository;
  private final TeamSeal seal;
  private final RowMac rowMac;
  private final TeamDevices devices;
  private final TeamServiceClient client;
  private final IdpTokens idp;
  private final TeamsConfig config;
  private final MasterKeyLock lock;
  private final ApplicationEventPublisher publisher;
  private final TeamWrites writes;
  private final Clock clock;
  private final java.util.concurrent.locks.ReentrantLock refreshing = new java.util.concurrent.locks.ReentrantLock();
  private final java.util.concurrent.locks.ReentrantLock revalidating = new java.util.concurrent.locks.ReentrantLock();
  private volatile long sessionGeneration;
  private volatile long validated;
  private volatile boolean restricted;
  private Instant nextIdentityAttempt = Instant.EPOCH;
  private Duration identityBackoff = Duration.ofMinutes(1);
  private int refusedProofs;
  private String accessToken;
  private Instant accessExpires = Instant.EPOCH;
  private String state = "signed-in";
  private ScheduledExecutorService timer;
  private ScheduledFuture<?> identityRetry;

  public TeamAccounts(TeamAccountRepository repository, TeamSeal seal, RowMac rowMac, TeamDevices devices,
      TeamServiceClient client, IdpTokens idp, TeamsConfig config, MasterKeyLock lock,
      ApplicationEventPublisher publisher, TeamWrites writes, Clock clock) {
    this.writes = writes;
    this.repository = repository;
    this.seal = seal;
    this.rowMac = rowMac;
    this.devices = devices;
    this.client = client;
    this.idp = idp;
    this.config = config;
    this.lock = lock;
    this.publisher = publisher;
    this.clock = clock;
  }

  /** Records a finished sign-in: the account, its session and the identity provider's refresh token. */
  public void signedIn(VerifiedIdentity identity, String accountId, String deviceId, String idpRefresh,
      Tokens tokens) {
    store(identity, accountId, deviceId, idpRefresh, tokens);
    publisher.publishEvent(new TeamSessionChanged(TeamSessionChanged.Kind.SIGNED_IN));
  }

  private synchronized void store(VerifiedIdentity identity, String accountId, String deviceId, String idpRefresh,
      Tokens tokens) {
    // The old row goes and the new one comes, with its MAC, in one transaction: there is never half an account.
    writes.run(() -> {
      repository.findById(TeamAccountEntity.ID).ifPresent(old -> {
        repository.delete(old);
        repository.flush();
      });
      TeamAccountEntity row = new TeamAccountEntity(identity.provider(), identity.accountKey(), accountId, deviceId,
          seconds(clock.instant()));
      row.profile(identity.ownOrganization(), identity.email() != null ? identity.email() : identity.username(),
          identity.name());
      row = repository.saveAndFlush(row);
      row.idpRefresh(idpRefresh == null ? null : seal.seal(place("idp_refresh"), utf8(idpRefresh)));
      row.session(seal.seal(place("session_refresh"), utf8(tokens.refreshToken())),
          seconds(tokens.refreshExpiresAt()));
      row.revalidateBy(seconds(tokens.revalidateBy()));
      save(row);
    });
    sessionGeneration++;
    resetBackoff();
    accessToken = tokens.accessToken();
    accessExpires = tokens.accessExpiresAt();
    state = "signed-in";
    startTimer();
  }

  /** Whether this home may act for its account now: signed in, and the Team Service hasn't ended the session. */
  public synchronized boolean active() {
    return !lock.locked() && !state.equals("session-ended") && row().filter(r -> r.sessionRefresh() != null).isPresent();
  }

  /** A host serves an existing channel only while both the device session and its identity proof are current. */
  public synchronized boolean mayServe() {
    Instant now = clock.instant();
    return !restricted && !lock.locked() && !"session-ended".equals(state) && row().filter(r -> r.sessionRefresh() != null
        && r.sessionExpires() != null && now.isBefore(r.sessionExpires()) && r.revalidateBy() != null
        && now.isBefore(r.revalidateBy())).isPresent();
  }

  /** The signed-in account, if any; a row changed outside GateRook counts as none. */
  public synchronized Optional<Account> current() {
    if (lock.locked()) {
      return Optional.empty();
    }
    return row().map(r -> new Account(r.provider(), r.accountKey(), r.accountId(), r.organization(), r.email(),
        r.name(), r.deviceId(), r.signedInAt(), r.revalidateBy(), r.sessionRefresh() == null ? "session-ended" : state,
        restricted && r.sessionRefresh() != null && "signed-in".equals(state)));
  }

  /**
   * A request to the Team Service as the signed-in device, refreshing the access token when needed and once more when
   * the service says it expired.
   *
   * @throws TeamServiceClient.Failure for the service's answers; {@code 401} when nobody is signed in
   */
  public JsonNode call(String method, String path, JsonNode body) {
    return call(method, path, body, null);
  }

  /** {@link #call} with an {@code If-Match} precondition, or none when {@code ifMatch} is {@code null}. */
  public JsonNode call(String method, String path, JsonNode body, String ifMatch) {
    long generation = sessionGeneration;
    long observed = validated;
    return call(method, path, body, ifMatch, generation, observed);
  }

  private JsonNode call(String method, String path, JsonNode body, String ifMatch, long generation, long observed) {
    boolean restrictedRoute = !(method.equals("POST") && path.equals(REVALIDATIONS)
        || method.equals("DELETE") && path.equals("/v1/auth/sessions/current"));
    if (restrictedRoute && restricted) verifyRestrictedSession(generation, observed);
    String token = accessToken(null, generation);
    DeviceKey key = key();
    requireSession(generation);
    try {
      return client.call(method, path, body, key, token, ifMatch);
    } catch (TeamServiceClient.Failure f) {
      if (f.code().equals("revalidation-required") && restrictedRoute) {
        // The deadline passed while this computer was off or offline: the identity provider vouches again, then
        // the request goes out once more.
        restrictUntilVerified(generation, observed);
        verifyRestrictedSession(generation, observed);
        String renewed = accessToken(null, generation);
        requireSession(generation);
        return client.call(method, path, body, key, renewed, ifMatch);
      }
      // An access token the service no longer takes (expired early, keys rotated): one refresh, one retry.
      if (f.code().equals("session-revoked")) {
        endSession(generation);
        throw f;
      }
      if (!f.sessionEnded() || f.code().equals("revalidation-required")
          || REVALIDATIONS.equals(path) && !f.code().equals("invalid-token")) {
        throw f;
      }
      String renewed = accessToken(token, generation);
      requireSession(generation);
      return client.call(method, path, body, key, renewed, ifMatch);
    }
  }

  private void verifyRestrictedSession(long generation, long observed) {
    if (revalidate(true, generation, observed)) return;
    requireSession(generation);
    if (!active() || interactiveRequired() || emailAccount()) {
      throw new TeamServiceClient.Failure(401, "revalidation-required", "Sign-in required",
          "The identity provider requires a new sign-in.");
    }
    throw new TeamServiceClient.Failure(409, "revalidation-pending", "Verifying sign-in",
        "GateRook will retry verification with the identity provider automatically.");
  }

  /** Whether the signed-in account proves its address by emailed code: nothing revalidates it without the person. */
  private synchronized boolean emailAccount() {
    return row().filter(r -> com.gaterook.teams.protocol.EmailIdentity.PROVIDER.equals(r.provider())).isPresent();
  }

  private void requireSession(long generation) {
    if (generation != sessionGeneration) {
      throw new TeamServiceClient.Failure(401, "signed-out", "Session changed", "Sign-in changed while the request was running.");
    }
  }

  private static final String REVALIDATIONS = "/v1/auth/revalidations";

  /**
   * Opens the Team Service's realtime channel as the signed-in device, refreshing the access token when needed and
   * once more when the service no longer takes it.
   *
   * @throws TeamServiceClient.Failure when nobody is signed in, or the service refuses or can't be reached
   */
  public java.net.http.WebSocket socket(String path, java.net.http.WebSocket.Listener listener) {
    long generation = sessionGeneration;
    if (restricted) verifyRestrictedSession(generation, validated);
    String token = accessToken(null, generation);
    DeviceKey key = key();
    requireSession(generation);
    try {
      return checkedSocket(client.socket(path, key, token, listener), generation);
    } catch (TeamServiceClient.Failure f) {
      if (f.status() != 401 || f.code().equals("session-revoked")) {
        throw f;
      }
      String renewed = accessToken(token, generation);
      requireSession(generation);
      return checkedSocket(client.socket(path, key, renewed, listener), generation);
    }
  }

  private java.net.http.WebSocket checkedSocket(java.net.http.WebSocket socket, long generation) {
    if (generation != sessionGeneration) {
      socket.abort();
      requireSession(generation);
    }
    return socket;
  }

  /**
   * Signs out: the session ends at the service, Google's refresh token is revoked, the row is deleted. The requests
   * go out after this home forgot the session, never while it holds its lock.
   */
  public void signOut(boolean removeDevice) {
    String idpRefresh = null;
    String refresh = null;
    String token = null;
    long signedOutGeneration;
    DeviceKey key = null;
    TeamsConfig.Endpoints endpoints = null;
    synchronized (this) {
      Optional<TeamAccountEntity> row = row();
      if (row.isPresent()) {
        endpoints = config.endpoints(row.get().provider()).orElse(null);
        idpRefresh = open("idp_refresh", row.get().idpRefresh());
        if (!state.equals("session-ended") && row.get().sessionRefresh() != null) {
          String device = row.get().deviceId();
          key = devices.stored().map(TeamDevices.Stored::key).filter(k -> device.equals(k.id())).orElse(null);
          refresh = open("session_refresh", row.get().sessionRefresh());
          if (clock.instant().isBefore(accessExpires)) token = accessToken;
        }
      }
      signedOutGeneration = ++sessionGeneration;
      resetBackoff();
      repository.deleteById(TeamAccountEntity.ID);
      repository.flush();
      accessToken = null;
      accessExpires = Instant.EPOCH;
      state = "signed-in";
      if (removeDevice) {
        devices.forget();
      }
    }
    publisher.publishEvent(new TeamSessionChanged(TeamSessionChanged.Kind.SIGNED_OUT));
    if (key != null) revokeServiceSession(key, token, refresh);
    if (endpoints != null && idpRefresh != null && sessionGeneration == signedOutGeneration) {
      idp.revoke(endpoints, idpRefresh);
    }
  }

  /** Uses only the credentials captured at sign-out, including if a new account has signed in since. */
  private void revokeServiceSession(DeviceKey key, String token, String refresh) {
    try {
      if (token != null) {
        try {
          client.call("DELETE", "/v1/auth/sessions/current", null, key, token);
          return;
        } catch (TeamServiceClient.Failure failure) {
          if (!"invalid-token".equals(failure.code())) throw failure;
        }
      }
      if (refresh != null) {
        var tokens = Tokens.parse(client.call("POST", "/v1/auth/tokens",
            TeamsJson.object().put("refreshToken", refresh), key, null));
        client.call("DELETE", "/v1/auth/sessions/current", null, key, tokens.accessToken());
      }
    } catch (TeamServiceClient.Failure e) {
      log.info("The Team Service did not confirm sign-out");
    }
  }

  /** The device key of the signed-in account. */
  public DeviceKey key() {
    TeamDevices.Stored s = devices.stored().orElseThrow(() -> new IllegalStateException(
        "This home has no team device key"));
    return s.key();
  }

  /**
   * The access token to use: the current one, or a fresh one when it runs out soon or when the service refused
   * {@code refused} (the token the caller just tried).
   */
  private String accessToken(String refused, long generation) {
    refreshAccessIfNeeded(refused, generation, false);
    synchronized (this) {
      requireSession(generation);
      return accessToken;
    }
  }

  /**
   * A rotation returns the service's current identity deadline. A cache hit returns null. The network request
   * holds only the rotation lock, so it cannot block account status or sign-out.
   */
  private Instant refreshAccessIfNeeded(String refused, long generation, boolean rotate) {
    if (!rotate && canUseAccessToken(refused, generation)) return null;
    boolean ended = false;
    refreshing.lock();
    try {
      String refresh;
      long beforeVerification;
      DeviceKey device;
      synchronized (this) {
        requireSession(generation);
        // Another call refreshed while this one waited for its turn.
        if (!rotate && canUseAccessToken(refused, generation)) return null;
        TeamAccountEntity row = signedInRow();
        beforeVerification = validated;
        device = key();
        refresh = open("session_refresh", row.sessionRefresh());
        if (refresh == null) {
          ended = forgetSession(generation);
          throw new TeamServiceClient.Failure(401, "session-ended", "Signed out", "Your team session can't be read "
              + "on this computer any more. Sign in again.");
        }
      }
      Tokens tokens;
      try {
        tokens = Tokens.parse(client.call("POST", "/v1/auth/tokens", TeamsJson.object().put("refreshToken", refresh),
            device, null));
      } catch (TeamServiceClient.Failure f) {
        if (java.util.Set.of("invalid-token", "session-revoked", "session-expired", "session-ended").contains(f.code())) {
          ended = forgetSession(generation);
        }
        throw f;
      }
      synchronized (this) {
        // Signed out, or signed in as someone else, while the service answered: the tokens are nobody's now.
        requireSession(generation);
        TeamAccountEntity row = row().orElseThrow(() ->
            new TeamServiceClient.Failure(401, "signed-out", "Signed out", "Sign in to team features first."));
        row.session(seal.seal(place("session_refresh"), utf8(tokens.refreshToken())),
            seconds(tokens.refreshExpiresAt()));
        // Only verified identity proof extends the local deadline, including after restart.
        if (beforeVerification == validated && row.revalidateBy() != null
            && tokens.revalidateBy().isBefore(row.revalidateBy())) {
          row.revalidateBy(seconds(tokens.revalidateBy()));
        }
        save(row);
        accessToken = tokens.accessToken();
        accessExpires = tokens.accessExpiresAt();
        return tokens.revalidateBy();
      }
    } finally {
      refreshing.unlock();
      if (ended) publisher.publishEvent(new TeamSessionChanged(TeamSessionChanged.Kind.ENDED));
    }
  }

  /** Whether the session has a usable access token other than the one the service refused. */
  private synchronized boolean canUseAccessToken(String refused, long generation) {
    requireSession(generation);
    signedInRow();
    return accessToken != null && !accessToken.equals(refused) && clock.instant().isBefore(accessExpires.minus(EARLY));
  }

  private TeamAccountEntity signedInRow() {
    TeamAccountEntity row = row().orElseThrow(() -> new TeamServiceClient.Failure(401, "signed-out", "Signed out",
        "Sign in to team features first."));
    if (!state.equals("signed-in") && !state.equals("revalidation-failed")) {
      throw new TeamServiceClient.Failure(401, "session-ended", "Signed out", "Your team session ended. Sign in "
          + "again.");
    }
    return row;
  }

  /** When the revalidation deadline is near: a fresh ID token from the identity provider, sent to the service. */
  void revalidateIfDue() {
    revalidate(false, sessionGeneration, validated);
  }

  /**
   * Asks the identity provider to vouch again and tells the service. {@code now}: whatever the deadline says (the
   * service asked for it); otherwise only when the deadline is near or has passed.
   */
  private boolean revalidate(boolean now, long generation, long observed) {
    revalidating.lock();
    try {
      requireSession(generation);
      if (validated != observed) return true;
      synchronized (this) {
        if (clock.instant().isBefore(nextIdentityAttempt)) return false;
      }
      return refreshIdentity(now, generation, observed);
    } finally {
      revalidating.unlock();
    }
  }

  private boolean refreshIdentity(boolean now, long generation, long observed) {
    TeamsConfig.Endpoints endpoints;
    String refresh;
    if (lock.locked()) {
      return false;
    }
    synchronized (this) {
      Optional<TeamAccountEntity> row = row();
      if (row.isEmpty() || !state.equals("signed-in") || row.get().revalidateBy() == null
          || (!now && clock.instant().isBefore(row.get().revalidateBy().minus(config.revalidateAhead())))) {
        return false;
      }
      requireSession(generation);
      if (com.gaterook.teams.protocol.EmailIdentity.PROVIDER.equals(row.get().provider())) {
        // An account of an emailed code proves its address when a computer signs in, and nothing asks it to again
        // (the owner's decision of 2026-11-21): its session lasts as long as the Team Service gives it.
        return false;
      }
      endpoints = config.endpoints(row.get().provider()).orElse(null);
      refresh = open("idp_refresh", row.get().idpRefresh());
      if (endpoints == null || refresh == null) {
        noSilentProof(now, generation);
        return false;
      }
    }
    try {
      IdpTokens.Issued issued = idp.refresh(endpoints, refresh);
      // A provider that rotates its refresh token has ended the old one: the new one is kept before anything else
      // can fail. Everything below writes only to the account that was signed in when this started.
      if (issued.refreshToken() != null) {
        synchronized (this) {
          row().filter(r -> generation == sessionGeneration).ifPresent(r -> {
            r.idpRefresh(seal.seal(place("idp_refresh"), utf8(issued.refreshToken())));
            save(r);
          });
        }
      }
      if (issued.idToken() == null) {
        noSilentProof(now, generation);
        return false;
      }
      JsonNode answer = call("POST", REVALIDATIONS, TeamsJson.object().put("idToken", issued.idToken()), null, generation, observed);
      // The original service acknowledges this with 204. Its authenticated token rotation returns the deadline.
      Instant by = answer == null ? refreshAccessIfNeeded(null, generation, true) : revalidateBy(answer).orElse(null);
      if (by == null || !by.isAfter(clock.instant())) {
        deferIdentityAttempt(generation, "unconfirmed session deadline");
        return false;
      }
      boolean[] lifted = {false};
      synchronized (this) {
        row().filter(r -> generation == sessionGeneration).ifPresent(r -> {
          r.revalidateBy(seconds(by));
          save(r);
          validated++;
          if (restricted) {
            log.info("Team sign-in verification succeeded");
            lifted[0] = true;
          }
          resetBackoff();
        });
      }
      if (lifted[0]) publisher.publishEvent(new TeamSessionVerified());
      return generation == sessionGeneration;
    } catch (IdpTokens.Refused e) {
      if (java.util.Set.of("invalid_grant", "interaction_required", "login_required", "consent_required").contains(e.error())) {
        endSession(generation);
        throw new TeamServiceClient.Failure(401, "revalidation-required", "Sign-in required",
            "The identity provider requires a new sign-in.");
      } else {
        deferIdentityAttempt(generation, "identity provider did not complete the refresh");
      }
    } catch (TeamServiceClient.Failure e) {
      if (java.util.Set.of("wrong-account", "wrong-audience", "wrong-issuer", "organization-changed", "guest-not-supported",
          "session-revoked", "session-expired").contains(e.code())) {
        endSession(generation);
        throw e;
      } else if (e.code().equals("stale") || e.code().equals("replayed")) {
        // A valid provider refresh token can return a cached ID token. Only the service certifies freshness.
        refusedProof(now, generation, e.code().equals("stale") ? "stale identity proof" : "previously used identity proof");
      } else {
        deferIdentityAttempt(generation, "team service did not complete verification");
      }
    }
    return false;
  }

  private synchronized void noSilentProof(boolean required, long generation) {
    requireSession(generation);
    if (required || !clock.instant().isBefore(signedInRow().revalidateBy())) {
      state = "revalidation-failed";
      log.info("Team sign-in verification requires browser sign-in: no silent identity proof");
      cancelRetry();
    } else {
      deferIdentityAttempt(generation, "no silent identity proof");
    }
  }

  /**
   * The Team Service refused the identity provider's fresh token itself. The next try waits as after any failure;
   * once {@link #REFUSED_PROOFS} tokens in a row were refused and the session needs proof now (the service restricted
   * it, or its deadline passed), only a sign-in in the browser helps, so the person is asked for one.
   */
  private synchronized void refusedProof(boolean required, long generation, String reason) {
    if (generation != sessionGeneration) return;
    refusedProofs++;
    boolean due = required || restricted || row().map(TeamAccountEntity::revalidateBy)
        .filter(by -> clock.instant().isBefore(by)).isEmpty();
    if (refusedProofs >= REFUSED_PROOFS && due) {
      state = "revalidation-failed";
      log.info("Team sign-in verification requires browser sign-in: {} refused {} times in a row", reason, refusedProofs);
      cancelRetry();
    } else {
      deferIdentityAttempt(generation, reason);
    }
  }

  private synchronized void restrictUntilVerified(long generation, long observed) {
    requireSession(generation);
    if (observed != validated) return;
    restricted = true;
    row().filter(r -> r.revalidateBy() != null && clock.instant().isBefore(r.revalidateBy())).ifPresent(r -> {
      r.revalidateBy(seconds(clock.instant()));
      save(r);
    });
  }

  private synchronized boolean interactiveRequired() {
    return "revalidation-failed".equals(state);
  }

  private synchronized void deferIdentityAttempt(long generation, String reason) {
    if (generation != sessionGeneration) return;
    if (restricted) log.info("Team sign-in verification will retry in {} seconds: {}", identityBackoff.toSeconds(), reason);
    nextIdentityAttempt = clock.instant().plus(identityBackoff);
    cancelRetry();
    if (timer != null) {
      long observed = validated;
      identityRetry = timer.schedule(() -> {
        try {
          revalidate(restricted, generation, observed);
        } catch (RuntimeException e) {
          log.debug("The scheduled team session retry could not finish");
        }
      }, identityBackoff.toMillis(), TimeUnit.MILLISECONDS);
    }
    identityBackoff = identityBackoff.multipliedBy(2);
    if (identityBackoff.compareTo(Duration.ofMinutes(15)) > 0) identityBackoff = Duration.ofMinutes(15);
  }

  private void cancelRetry() {
    if (identityRetry != null) {
      identityRetry.cancel(false);
      identityRetry = null;
    }
  }

  private void resetBackoff() {
    cancelRetry();
    restricted = false;
    nextIdentityAttempt = Instant.EPOCH;
    identityBackoff = Duration.ofMinutes(1);
    refusedProofs = 0;
  }

  private void endSession(long generation) {
    if (forgetSession(generation)) publisher.publishEvent(new TeamSessionChanged(TeamSessionChanged.Kind.ENDED));
  }

  private synchronized boolean forgetSession(long generation) {
    if (generation != sessionGeneration || "session-ended".equals(state)) return false;
    var account = row().orElse(null);
    if (account == null) return false;
    account.session(null, null);
    account.idpRefresh(null);
    account.revalidateBy(null);
    save(account);
    sessionGeneration++;
    accessToken = null;
    accessExpires = Instant.EPOCH;
    state = "session-ended";
    resetBackoff();
    return true;
  }

  /** The deadline a revalidation's answer names, when it names one that reads as a time. */
  private static Optional<Instant> revalidateBy(JsonNode answer) {
    if (answer == null || !answer.path("revalidateBy").isString()) {
      return Optional.empty();
    }
    try {
      return Optional.of(Instant.parse(answer.get("revalidateBy").stringValue()));
    } catch (DateTimeParseException e) {
      return Optional.empty();
    }
  }

  private synchronized void startTimer() {
    if (timer == null) {
      timer = Executors.newSingleThreadScheduledExecutor(Thread.ofVirtual().name("team-session").factory());
      timer.scheduleWithFixedDelay(() -> {
        try {
          revalidateIfDue();
        } catch (RuntimeException e) {
          log.debug("The scheduled team session check could not finish");
        }
      }, FIRST_CHECK.toMillis(), (config.revalidateAhead().equals(TeamsConfig.REVALIDATE_AHEAD) ? CHECK_EVERY
          : TEST_CHECK_EVERY).toMillis(), TimeUnit.MILLISECONDS);
    }
  }

  /** Starts the revalidation timer; a tick does nothing while the core is locked or nobody is signed in. */
  public void started() {
    startTimer();
  }

  /**
   * New derived keys: what was sealed and signed under the old ones no longer opens or verifies, so the session held
   * in memory is dropped with it, and the home is a new device at its next sign-in.
   */
  @EventListener
  public void onMasterKeyChanged(MasterKeyChanged e) {
    if (e.kind() != MasterKeyChanged.Kind.CREATED && e.kind() != MasterKeyChanged.Kind.REPLACED_LOST) {
      return;
    }
    synchronized (this) {
      sessionGeneration++;
      resetBackoff();
      accessToken = null;
      accessExpires = Instant.EPOCH;
      state = "signed-in";
    }
    devices.reset();
    publisher.publishEvent(new TeamSessionChanged(TeamSessionChanged.Kind.ENDED));
  }

  @Override
  public synchronized void destroy() {
    cancelRetry();
    if (timer != null) {
      timer.shutdownNow();
      timer = null;
    }
  }

  private Optional<TeamAccountEntity> row() {
    Optional<TeamAccountEntity> row = repository.findById(TeamAccountEntity.ID);
    if (row.isPresent() && !rowMac.verify(TABLE, String.valueOf(TeamAccountEntity.ID), row.get().version(),
        fields(row.get()), row.get().mac())) {
      log.warn("The team account of this home was changed outside GateRook; it is treated as signed out");
      return Optional.empty();
    }
    return row;
  }

  private void save(TeamAccountEntity row) {
    writes.run(() -> {
      TeamAccountEntity saved = repository.saveAndFlush(row);
      saved.mac(rowMac.sign(TABLE, String.valueOf(TeamAccountEntity.ID), saved.version(), fields(saved)));
      repository.saveAndFlush(saved);
    });
  }

  private String open(String column, byte[] sealed) {
    if (sealed == null) {
      return null;
    }
    try {
      return new String(seal.open(place(column), sealed), StandardCharsets.UTF_8);
    } catch (TeamSeal.Unreadable e) {
      log.warn("A team token of this home could not be opened");
      return null;
    }
  }

  private ObjectNode fields(TeamAccountEntity r) {
    Base64.Encoder b64 = Base64.getUrlEncoder().withoutPadding();
    ObjectNode f = rowMac.fields();
    f.put("provider", r.provider());
    f.put("accountKey", r.accountKey());
    f.put("accountId", r.accountId());
    f.put("organization", r.organization());
    f.put("email", r.email());
    f.put("name", r.name());
    f.put("deviceId", r.deviceId());
    f.put("idpRefresh", r.idpRefresh() == null ? null : b64.encodeToString(r.idpRefresh()));
    f.put("sessionRefresh", r.sessionRefresh() == null ? null : b64.encodeToString(r.sessionRefresh()));
    f.put("sessionExpires", r.sessionExpires() == null ? null : r.sessionExpires().getEpochSecond());
    f.put("revalidateBy", r.revalidateBy() == null ? null : r.revalidateBy().getEpochSecond());
    f.put("signedInAt", r.signedInAt().getEpochSecond());
    return f;
  }

  /** Times are stored to the second, so a row reads back as it was signed. */
  private static Instant seconds(Instant t) {
    return t == null ? null : t.truncatedTo(java.time.temporal.ChronoUnit.SECONDS);
  }

  private static String place(String column) {
    return TABLE + "/" + TeamAccountEntity.ID + "/" + column;
  }

  private static byte[] utf8(String s) {
    return s.getBytes(StandardCharsets.UTF_8);
  }
}
