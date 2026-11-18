package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamRequestEntity;
import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/**
 * Reconfirmation (docs/teams.md §4): the people a share serves confirm who they are with their identity provider
 * every so often (the policy's {@code reconfirm.days}, 30 by default and 7 for production), so someone who left the
 * company loses access when their identity provider stops vouching for them.
 *
 * <p>On the host, a recipient's latest confirmation is the pin of their device: the certificate it was pinned with, or
 * a later {@code reconfirm} certificate of the same device and account that verified against the identity provider's
 * keys (read from the Team Service when the pin is too old, and kept on the pin). A recipient whose confirmation is
 * too old is served nothing, and a copy's lease isn't renewed, until a newer one verifies. On the recipient, the
 * person confirms in the browser like a sign-in; the certificate goes to the Team Service, where the hosts read it.
 */
@Component
public class Reconfirmations implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(Reconfirmations.class);
  public static final int DAYS = 30;
  public static final int PROD_DAYS = 7;
  /** How long a verdict about one device holds before the pin is read again. */
  private static final Duration VERDICT = Duration.ofMinutes(1);
  /** How often the Team Service is asked for one device's latest confirmation. */
  private static final Duration ASK_EVERY = Duration.ofMinutes(5);
  private static final Duration POLICY = Duration.ofHours(1);

  private record Verdict(boolean current, Instant until) {}

  private record Days(int days, Instant until) {}

  /** This device's own due date for the received grants named by {@code grants}, until when it holds. */
  private record Own(String grants, Instant due, Instant until) {}

  private final TeamAccounts accounts;
  private final TeamPins pins;
  private final ShareStore store;
  private final ReceivedStore requests;
  private final ReceivedGrants grants;
  private final RemoteSessions sessions;
  private final Clock clock;
  private volatile Own own;
  private final Map<String, Verdict> verdicts = new ConcurrentHashMap<>();
  private final Map<String, Instant> asked = new ConcurrentHashMap<>();
  private final Map<String, Days> policies = new ConcurrentHashMap<>();
  private final java.util.Set<String> readingPolicy = ConcurrentHashMap.newKeySet();
  /** Whether this device's own due date is being worked out. */
  private final java.util.concurrent.atomic.AtomicBoolean workingOut = new java.util.concurrent.atomic.AtomicBoolean();
  private final ExecutorService asking = Executors.newSingleThreadExecutor(Thread.ofVirtual()
      .name("reconfirmations").factory());

  public Reconfirmations(TeamAccounts accounts, TeamPins pins, ShareStore store, ReceivedStore requests,
      ReceivedGrants grants, RemoteSessions sessions, Clock clock) {
    this.accounts = accounts;
    this.pins = pins;
    this.store = store;
    this.requests = requests;
    this.grants = grants;
    this.sessions = sessions;
    this.clock = clock;
  }

  // ── The host ───────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Whether the recipient of {@code grant}, which this home serves, confirmed who they are recently enough. With
   * {@code mayAsk}, a pin that is too old is checked against the Team Service's latest certificate at once (the
   * caller may wait for it); without, that happens off the caller's thread and this answer stands meanwhile.
   */
  public boolean current(TeamGrantEntity grant, boolean mayAsk) {
    return current(grant, mayAsk, false);
  }

  /**
   * {@link #current} at the start of a recipient's session: the Team Service is asked whatever was asked before, since
   * a recipient who was refused and confirmed who they are comes back with a session.
   */
  public boolean atSessionStart(TeamGrantEntity grant) {
    return current(grant, true, true);
  }

  private boolean current(TeamGrantEntity grant, boolean mayAsk, boolean force) {
    String device = grant.counterpartDevice();
    Verdict known = verdicts.get(device);
    Instant now = clock.instant();
    if (known != null && now.isBefore(known.until()) && (known.current() || !mayAsk)) {
      return known.current();
    }
    int days = days(grant.orgId(), CopyLeases.team(grant), grant.env(), mayAsk);
    boolean current = fresh(device, days, now);
    if (!current) {
      if (mayAsk) {
        ask(grant, days, force);
        current = fresh(device, days, now);
      } else {
        asking.execute(() -> {
          ask(grant, days, false);
          verdicts.remove(device);
        });
      }
    }
    verdicts.put(device, new Verdict(current, now.plus(VERDICT)));
    return current;
  }

  private boolean fresh(String device, int days, Instant now) {
    return pins.confirmedAt(device).filter(at -> at.isAfter(now.minus(Duration.ofDays(days)))).isPresent();
  }

  /**
   * The device's latest confirmations at the Team Service, its latest sign-in and its latest reconfirmation, each
   * verified against the identity provider's keys and kept on its pin when it is later than what the pin holds.
   */
  private void ask(TeamGrantEntity grant, int days, boolean force) {
    String device = grant.counterpartDevice();
    Instant last = asked.get(device);
    Instant now = clock.instant();
    if (!force && last != null && now.isBefore(last.plus(ASK_EVERY)) || !accounts.active()) {
      return;
    }
    asked.put(device, now);
    if (pins.key(device).isEmpty()) {
      // Only a device this home pinned moves on: what the service says never pins one.
      return;
    }
    JsonNode answer;
    try {
      answer = accounts.call("GET", "/v1/devices/" + device + "/certificates", null);
    } catch (RuntimeException e) {
      log.debug("The confirmations of device {} weren't read: {}", device, e.toString());
      return;
    }
    // A sign-in proves who holds the device whenever it was; a reconfirmation is only good for its period.
    take(device, answer == null ? null : answer.path("enroll"), DeviceCertificates.Expectation.of(
        Cic.Purpose.ENROLL));
    take(device, answer == null ? null : answer.path("reconfirm"), DeviceCertificates.Expectation.reconfirmed(
        Duration.ofDays(days)));
    verdicts.remove(device);
  }

  private void take(String device, JsonNode json, DeviceCertificates.Expectation expected) {
    if (json == null || !json.isObject()) {
      return;
    }
    try {
      // The pin keeps the account it was made for: a certificate of another account is refused there, and a later
      // one of the same device moves its time on.
      TeamPins.Pinned pinned = pins.verify(DeviceCertificates.Certificate.fromJson(json), expected);
      if (!pinned.deviceId().equals(device)) {
        log.warn("A confirmation read for device {} is another device's", device);
      }
    } catch (ProtocolException e) {
      log.info("A confirmation of device {} doesn't count: {}", device, e.getMessage());
    } catch (RuntimeException e) {
      log.debug("A confirmation of device {} wasn't read: {}", device, e.toString());
    }
  }

  /** How many days one confirmation lasts in {@code env} of organization {@code org} (and {@code team}). */
  public int days(String org, String team, String env) {
    return days(org, team, env, true);
  }

  /**
   * {@link #days(String, String, String)}; without {@code mayWait}, a policy that has to be read again is read off
   * the caller's thread, and what was known (or the default) holds meanwhile.
   */
  private int days(String org, String team, String env, boolean mayWait) {
    String key = org + "/" + team + "/" + env;
    Days known = policies.get(key);
    Instant now = clock.instant();
    if (known != null && now.isBefore(known.until())) {
      return known.days();
    }
    int fallback = "prod".equals(env) ? PROD_DAYS : DAYS;
    if (!mayWait) {
      if (readingPolicy.add(key)) {
        try {
          asking.execute(() -> {
            try {
              days(org, team, env, true);
            } finally {
              readingPolicy.remove(key);
            }
          });
        } catch (RuntimeException e) {
          readingPolicy.remove(key);
        }
      }
      return known != null ? known.days() : fallback;
    }
    int days = fallback;
    try {
      JsonNode policy = team == null ? accounts.call("GET", "/v1/orgs/" + org + "/policy", null)
          : accounts.call("GET", "/v1/teams/" + team + "/policy", null).path("effective");
      JsonNode value = policy == null ? null : policy.path("reconfirm").path("days").path(env);
      if (value != null && value.isInt() && value.asInt() >= 1) {
        days = value.asInt();
      }
    } catch (RuntimeException e) {
      // The default holds while the policy can't be read.
    }
    policies.put(key, new Days(days, now.plus(POLICY)));
    return days;
  }

  /** A grant ended or a device was refused: what was said about it is read again. */
  public void forget(String device) {
    verdicts.remove(device);
    asked.remove(device);
  }

  // ── The recipient ──────────────────────────────────────────────────────────────────────────────────────────

  /**
   * When this device last confirmed who its person is: its sign-in's certificate or its latest reconfirmation, as the
   * Team Service keeps them for its counterparts, or a later acceptance of a share; {@code null} when unknown.
   */
  public Instant ownConfirmedAt(Instant latestAcceptance) {
    Instant at = latestAcceptance;
    try {
      String device = accounts.key().id();
      JsonNode answer = accounts.call("GET", "/v1/devices/" + device + "/certificates", null);
      for (String kind : new String[] {"enroll", "reconfirm"}) {
        JsonNode c = answer == null ? null : answer.path(kind);
        if (c != null && c.isObject()) {
          Instant iat = issuedAt(c);
          if (iat != null && (at == null || iat.isAfter(at))) {
            at = iat;
          }
        }
      }
    } catch (RuntimeException e) {
      log.debug("This device's certificates weren't read: {}", e.toString());
    }
    return at;
  }

  /** The time a certificate's ID token was issued, read without verifying it: this device's own. */
  private static Instant issuedAt(JsonNode certificate) {
    try {
      String token = certificate.path("idToken").asString("");
      String[] parts = token.split("\\.");
      if (parts.length < 2) {
        return null;
      }
      JsonNode claims = TeamsJson.parseObject(java.util.Base64.getUrlDecoder().decode(parts[1]), Statements.MAX_CHARS,
          "The ID token");
      return claims.path("iat").isNumber() ? Instant.ofEpochSecond(claims.path("iat").asLong()) : null;
    } catch (RuntimeException e) {
      return null;
    }
  }

  /** The purpose of a confirmation that makes a new reconfirmation certificate. */
  public static Cic.Purpose purpose() {
    return Cic.Purpose.RECONFIRM;
  }

  /**
   * Sends this device's reconfirmation certificate to the Team Service, where hosts read it. The sessions to hosts are
   * renewed: a host reads a newer confirmation when a session starts.
   */
  public void send(DeviceCertificates.Certificate certificate) {
    accounts.call("POST", "/v1/me/devices/" + accounts.key().id() + "/certificates",
        TeamsJson.object().set("certificate", certificate.toJson()));
    own = null;
    sessions.renewAll();
  }

  /**
   * By when the signed-in person has to confirm who they are again so that what teammates share with this computer
   * keeps working: their latest confirmation plus the shortest period of the shares they hold; {@code null} while they
   * hold none, nobody is signed in, or it isn't known yet. It is worked out off the caller's thread (it asks the Team
   * Service), again every ten minutes and whenever the shares held change; until then the last answer stands.
   */
  public Instant ownDue() {
    Instant now = clock.instant();
    try {
      if (!accounts.active()) {
        return null;
      }
      String device = accounts.key().id();
      List<TeamGrantEntity> live = store.grants("recipient").stream().filter(g -> "live".equals(g.state())
          && now.isBefore(g.expiresAt()) && device.equals(grants.recipientDevice(g))).toList();
      if (live.isEmpty()) {
        return null;
      }
      String held = device + " " + live.stream().map(TeamGrantEntity::id).sorted().collect(Collectors.joining(","));
      Own known = own;
      if ((known == null || !known.grants().equals(held) || !now.isBefore(known.until()))
          && workingOut.compareAndSet(false, true)) {
        try {
          asking.execute(() -> {
            try {
              own = workOut(device, live, held, known);
            } finally {
              workingOut.set(false);
            }
          });
        } catch (RuntimeException e) {
          workingOut.set(false);
        }
      }
      return known == null ? null : known.due();
    } catch (RuntimeException e) {
      log.debug("When this person confirms again wasn't worked out: {}", e.toString());
      return null;
    }
  }

  private Own workOut(String device, List<TeamGrantEntity> live, String held, Own known) {
    Instant now = clock.instant();
    try {
      int days = live.stream().mapToInt(g -> days(g.orgId(), grants.team(g), g.env())).min().orElse(DAYS);
      Instant accepted = requests.requests().stream().filter(r -> device.equals(r.deviceId()))
          .map(TeamRequestEntity::createdAt).max(Instant::compareTo).orElse(null);
      Instant at = ownConfirmedAt(accepted);
      return new Own(held, at == null ? null : at.plus(Duration.ofDays(days)), now.plus(Duration.ofMinutes(10)));
    } catch (RuntimeException e) {
      log.debug("When this person confirms again wasn't worked out: {}", e.toString());
      return new Own(held, known == null ? null : known.due(), now.plus(Duration.ofMinutes(1)));
    }
  }

  @Override
  public void destroy() {
    asking.shutdownNow();
  }
}
