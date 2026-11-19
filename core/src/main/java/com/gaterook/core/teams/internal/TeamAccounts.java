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
      String name, String deviceId, Instant signedInAt, Instant revalidateBy, String state) {}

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
  private String accessToken;
  private Instant accessExpires = Instant.EPOCH;
  private String state = "signed-in";
  private ScheduledExecutorService timer;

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
    accessToken = tokens.accessToken();
    accessExpires = tokens.accessExpiresAt();
    state = "signed-in";
    startTimer();
  }

  /** Whether this home may act for its account now: signed in, and the Team Service hasn't ended the session. */
  public synchronized boolean active() {
    return !lock.locked() && row().isPresent() && !state.equals("session-ended");
  }

  /** The host may serve an existing channel only until the provider's revalidation deadline. */
  public synchronized boolean mayServe() {
    return !lock.locked() && !"session-ended".equals(state) && row().filter(r -> r.revalidateBy() != null
        && clock.instant().isBefore(r.revalidateBy())).isPresent();
  }

  /** The signed-in account, if any; a row changed outside GateRook counts as none. */
  public synchronized Optional<Account> current() {
    if (lock.locked()) {
      return Optional.empty();
    }
    return row().map(r -> new Account(r.provider(), r.accountKey(), r.accountId(), r.organization(), r.email(),
        r.name(), r.deviceId(), r.signedInAt(), r.revalidateBy(), state));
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
    String token = accessToken(null);
    DeviceKey key = key();
    try {
      return client.call(method, path, body, key, token, ifMatch);
    } catch (TeamServiceClient.Failure f) {
      if (f.code().equals("revalidation-required") && !REVALIDATIONS.equals(path)) {
        // The deadline passed while this computer was off or offline: the identity provider vouches again, then
        // the request goes out once more.
        revalidate(true);
        return client.call(method, path, body, key, accessToken(null), ifMatch);
      }
      // An access token the service no longer takes (expired early, keys rotated): one refresh, one retry.
      if (!f.sessionEnded() || f.code().equals("session-revoked")) {
        throw f;
      }
      return client.call(method, path, body, key, accessToken(token), ifMatch);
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
    String token = accessToken(null);
    DeviceKey key = key();
    try {
      return client.socket(path, key, token, listener);
    } catch (TeamServiceClient.Failure f) {
      if (f.status() != 401 || f.code().equals("session-revoked")) {
        throw f;
      }
      return client.socket(path, key, accessToken(token), listener);
    }
  }

  /**
   * Signs out: the session ends at the service, Google's refresh token is revoked, the row is deleted. The requests
   * go out after this home forgot the session, never while it holds its lock.
   */
  public void signOut(boolean removeDevice) {
    String idpRefresh = null;
    String token = null;
    DeviceKey key = null;
    TeamsConfig.Endpoints endpoints = null;
    synchronized (this) {
      Optional<TeamAccountEntity> row = row();
      if (row.isPresent()) {
        endpoints = config.endpoints(row.get().provider()).orElse(null);
        idpRefresh = open("idp_refresh", row.get().idpRefresh());
        if (!state.equals("session-ended") && accessToken != null && clock.instant().isBefore(accessExpires)) {
          token = accessToken;
          key = devices.stored().map(TeamDevices.Stored::key).orElse(null);
        }
      }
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
    if (token != null && key != null) {
      try {
        client.call("DELETE", "/v1/auth/sessions/current", null, key, token);
      } catch (TeamServiceClient.Failure e) {
        log.info("The Team Service session wasn't ended there: {}", e.getMessage());
      }
    }
    if (endpoints != null && idpRefresh != null) {
      idp.revoke(endpoints, idpRefresh);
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
  private String accessToken(String refused) {
    boolean[] ended = new boolean[1];
    try {
      return accessToken(refused, ended);
    } finally {
      if (ended[0]) {
        publisher.publishEvent(new TeamSessionChanged(TeamSessionChanged.Kind.ENDED));
      }
    }
  }

  /**
   * One refresh at a time, on a lock of its own: this object's monitor is never held while the Team Service is asked,
   * so a service that stalls holds up neither {@link #active}, {@link #current} nor signing out.
   */
  private String accessToken(String refused, boolean[] ended) {
    String usable = usableToken(refused);
    if (usable != null) {
      return usable;
    }
    refreshing.lock();
    try {
      String refresh;
      String account;
      synchronized (this) {
        // Another call refreshed while this one waited for its turn.
        usable = usableToken(refused);
        if (usable != null) {
          return usable;
        }
        TeamAccountEntity row = signedInRow();
        account = row.accountKey();
        refresh = open("session_refresh", row.sessionRefresh());
        if (refresh == null) {
          state = "session-ended";
          ended[0] = true;
          throw new TeamServiceClient.Failure(401, "session-ended", "Signed out", "Your team session can't be read "
              + "on this computer any more. Sign in again.");
        }
      }
      Tokens tokens;
      try {
        tokens = Tokens.parse(client.call("POST", "/v1/auth/tokens", TeamsJson.object().put("refreshToken", refresh),
            key(), null));
      } catch (TeamServiceClient.Failure f) {
        if (f.status() == 401 || f.status() == 403) {
          synchronized (this) {
            if (row().filter(r -> r.accountKey().equals(account)).isPresent()) {
              state = "session-ended";
              accessToken = null;
              ended[0] = true;
            }
          }
        }
        throw f;
      }
      synchronized (this) {
        // Signed out, or signed in as someone else, while the service answered: the tokens are nobody's now.
        TeamAccountEntity row = row().filter(r -> r.accountKey().equals(account)).orElseThrow(() ->
            new TeamServiceClient.Failure(401, "signed-out", "Signed out", "Sign in to team features first."));
        row.session(seal.seal(place("session_refresh"), utf8(tokens.refreshToken())),
            seconds(tokens.refreshExpiresAt()));
        row.revalidateBy(seconds(tokens.revalidateBy()));
        save(row);
        accessToken = tokens.accessToken();
        accessExpires = tokens.accessExpiresAt();
        return accessToken;
      }
    } finally {
      refreshing.unlock();
    }
  }

  /** The current token when it may be used: there is a session, it isn't the refused one, and it lasts a while. */
  private synchronized String usableToken(String refused) {
    signedInRow();
    if (accessToken != null && !accessToken.equals(refused) && clock.instant().isBefore(accessExpires.minus(EARLY))) {
      return accessToken;
    }
    return null;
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
    revalidate(false);
  }

  /**
   * Asks the identity provider to vouch again and tells the service. {@code now}: whatever the deadline says (the
   * service asked for it); otherwise only when the deadline is near or has passed.
   */
  private void revalidate(boolean now) {
    TeamsConfig.Endpoints endpoints;
    String refresh;
    String account;
    if (lock.locked()) {
      return;
    }
    synchronized (this) {
      Optional<TeamAccountEntity> row = row();
      if (row.isEmpty() || !state.equals("signed-in") || row.get().revalidateBy() == null
          || (!now && clock.instant().isBefore(row.get().revalidateBy().minus(config.revalidateAhead())))) {
        return;
      }
      account = row.get().accountKey();
      endpoints = config.endpoints(row.get().provider()).orElse(null);
      refresh = open("idp_refresh", row.get().idpRefresh());
      if (endpoints == null || refresh == null) {
        state = "revalidation-failed";
        return;
      }
    }
    try {
      IdpTokens.Issued issued = idp.refresh(endpoints, refresh);
      // A provider that rotates its refresh token has ended the old one: the new one is kept before anything else
      // can fail. Everything below writes only to the account that was signed in when this started.
      if (issued.refreshToken() != null) {
        synchronized (this) {
          row().filter(r -> r.accountKey().equals(account)).ifPresent(r -> {
            r.idpRefresh(seal.seal(place("idp_refresh"), utf8(issued.refreshToken())));
            save(r);
          });
        }
      }
      JsonNode answer = call("POST", REVALIDATIONS, TeamsJson.object().put("idToken", issued.idToken()));
      // The service says when it wants the provider's word again; a service that names no time is taken to want it
      // within the 24 hours its contract allows at most.
      Instant by = revalidateBy(answer).orElse(clock.instant().plus(Duration.ofHours(24)));
      synchronized (this) {
        row().filter(r -> r.accountKey().equals(account)).ifPresent(r -> {
          r.revalidateBy(seconds(by));
          save(r);
        });
      }
    } catch (IdpTokens.Refused e) {
      if (!e.error().equals("unreachable")) {
        synchronized (this) {
          // Only a session that was fine becomes "sign in before the deadline": one the service ended stays ended.
          if (state.equals("signed-in") && row().filter(r -> r.accountKey().equals(account)).isPresent()) {
            state = "revalidation-failed";
          }
        }
      }
      log.info("Team sign-in not revalidated: {}", e.getMessage());
    } catch (TeamServiceClient.Failure e) {
      log.info("Team sign-in not revalidated: {}", e.getMessage());
    }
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
          log.warn("Team session check failed: {}", e.toString());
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
      accessToken = null;
      accessExpires = Instant.EPOCH;
      state = "signed-in";
    }
    devices.reset();
    publisher.publishEvent(new TeamSessionChanged(TeamSessionChanged.Kind.ENDED));
  }

  @Override
  public synchronized void destroy() {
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
      log.warn("A team token of this home can't be opened: {}", e.getMessage());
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
