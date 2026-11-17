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
  private static final Duration REVALIDATE_AHEAD = Duration.ofHours(6);
  private static final Duration CHECK_EVERY = Duration.ofMinutes(30);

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
  private final Clock clock;
  private String accessToken;
  private Instant accessExpires = Instant.EPOCH;
  private String state = "signed-in";
  private ScheduledExecutorService timer;

  public TeamAccounts(TeamAccountRepository repository, TeamSeal seal, RowMac rowMac, TeamDevices devices,
      TeamServiceClient client, IdpTokens idp, TeamsConfig config, MasterKeyLock lock,
      ApplicationEventPublisher publisher, Clock clock) {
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
    TeamAccountEntity row = repository.findById(TeamAccountEntity.ID).orElse(null);
    if (row != null) {
      repository.delete(row);
      repository.flush();
    }
    row = new TeamAccountEntity(identity.provider(), identity.accountKey(), accountId, deviceId,
        seconds(clock.instant()));
    row.profile(identity.ownOrganization(), identity.email() != null ? identity.email() : identity.username(),
        identity.name());
    row = repository.saveAndFlush(row);
    row.idpRefresh(idpRefresh == null ? null : seal.seal(place("idp_refresh"), utf8(idpRefresh)));
    row.session(seal.seal(place("session_refresh"), utf8(tokens.refreshToken())), seconds(tokens.refreshExpiresAt()));
    row.revalidateBy(seconds(tokens.revalidateBy()));
    save(row);
    accessToken = tokens.accessToken();
    accessExpires = tokens.accessExpiresAt();
    state = "signed-in";
    startTimer();
  }

  /** Whether this home may act for its account now: signed in, and the Team Service hasn't ended the session. */
  public synchronized boolean active() {
    return !lock.locked() && row().isPresent() && !state.equals("session-ended");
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
    String token = accessToken(false);
    DeviceKey key = key();
    try {
      return client.call(method, path, body, key, token, ifMatch);
    } catch (TeamServiceClient.Failure f) {
      // An access token the service no longer takes (expired early, keys rotated): one refresh, one retry.
      if (!f.sessionEnded() || f.code().equals("session-revoked")) {
        throw f;
      }
      return client.call(method, path, body, key, accessToken(true), ifMatch);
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

  private String accessToken(boolean force) {
    boolean[] ended = new boolean[1];
    try {
      return accessToken(force, ended);
    } finally {
      if (ended[0]) {
        publisher.publishEvent(new TeamSessionChanged(TeamSessionChanged.Kind.ENDED));
      }
    }
  }

  private synchronized String accessToken(boolean force, boolean[] ended) {
    TeamAccountEntity row = row().orElseThrow(() -> new TeamServiceClient.Failure(401, "signed-out", "Signed out",
        "Sign in to team features first."));
    if (!state.equals("signed-in") && !state.equals("revalidation-failed")) {
      throw new TeamServiceClient.Failure(401, "session-ended", "Signed out", "Your team session ended. Sign in "
          + "again.");
    }
    Instant now = clock.instant();
    if (!force && accessToken != null && now.isBefore(accessExpires.minus(EARLY))) {
      return accessToken;
    }
    String refresh = open("session_refresh", row.sessionRefresh());
    if (refresh == null) {
      state = "session-ended";
      ended[0] = true;
      throw new TeamServiceClient.Failure(401, "session-ended", "Signed out", "Your team session can't be read on "
          + "this computer any more. Sign in again.");
    }
    Tokens tokens;
    try {
      tokens = Tokens.parse(client.call("POST", "/v1/auth/tokens", TeamsJson.object().put("refreshToken", refresh),
          key(), null));
    } catch (TeamServiceClient.Failure f) {
      if (f.status() == 401 || f.status() == 403) {
        state = "session-ended";
        accessToken = null;
        ended[0] = true;
      }
      throw f;
    }
    row.session(seal.seal(place("session_refresh"), utf8(tokens.refreshToken())), seconds(tokens.refreshExpiresAt()));
    row.revalidateBy(seconds(tokens.revalidateBy()));
    save(row);
    accessToken = tokens.accessToken();
    accessExpires = tokens.accessExpiresAt();
    return accessToken;
  }

  /** When the revalidation deadline is near: a fresh ID token from the identity provider, sent to the service. */
  void revalidateIfDue() {
    TeamsConfig.Endpoints endpoints;
    String refresh;
    if (lock.locked()) {
      return;
    }
    synchronized (this) {
      Optional<TeamAccountEntity> row = row();
      if (row.isEmpty() || !state.equals("signed-in") || row.get().revalidateBy() == null
          || clock.instant().isBefore(row.get().revalidateBy().minus(REVALIDATE_AHEAD))) {
        return;
      }
      endpoints = config.endpoints(row.get().provider()).orElse(null);
      refresh = open("idp_refresh", row.get().idpRefresh());
      if (endpoints == null || refresh == null) {
        state = "revalidation-failed";
        return;
      }
    }
    try {
      IdpTokens.Issued issued = idp.refresh(endpoints, refresh);
      call("POST", "/v1/auth/revalidations", TeamsJson.object().put("idToken", issued.idToken()));
      synchronized (this) {
        row().ifPresent(r -> {
          if (issued.refreshToken() != null) {
            r.idpRefresh(seal.seal(place("idp_refresh"), utf8(issued.refreshToken())));
          }
          r.revalidateBy(seconds(clock.instant().plus(Duration.ofHours(24))));
          save(r);
        });
      }
    } catch (IdpTokens.Refused e) {
      if (!e.error().equals("unreachable")) {
        synchronized (this) {
          state = "revalidation-failed";
        }
      }
      log.info("Team sign-in not revalidated: {}", e.getMessage());
    } catch (TeamServiceClient.Failure e) {
      log.info("Team sign-in not revalidated: {}", e.getMessage());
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
      }, CHECK_EVERY.toMillis(), CHECK_EVERY.toMillis(), TimeUnit.MILLISECONDS);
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
    TeamAccountEntity saved = repository.saveAndFlush(row);
    saved.mac(rowMac.sign(TABLE, String.valueOf(TeamAccountEntity.ID), saved.version(), fields(saved)));
    repository.saveAndFlush(saved);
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
