package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamRequestEntity;
import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.teams.protocol.VerifiedIdentity;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/**
 * Reconfirmation (docs/teams.md §4): the people a share serves confirm who they are with their identity provider
 * every so often (the policy's {@code reconfirm.days}: 30 by default and 7 for production, a policy may only ask more
 * often), so someone who left the company loses access when their identity provider stops vouching for them.
 *
 * <p>On the host, a recipient's latest confirmation is the pin of their device: the certificate it was pinned with, or
 * a later certificate of that device and account (an acceptance the host approved, a sign-in or a reconfirmation)
 * that verified against the identity provider's keys and still vouches for the address the grant was approved for. A
 * recipient whose confirmation is too old is served nothing: no call, no catalog, no copy's package and no new lease,
 * until a newer one verifies. On the recipient, the person confirms in the browser like a sign-in; the certificate
 * goes to the Team Service, where the hosts read it.
 */
@Component
public class Reconfirmations implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(Reconfirmations.class);
  public static final int DAYS = 30;
  public static final int PROD_DAYS = 7;
  /** How often the Team Service is asked for one device's latest confirmation, unless a session starts. */
  private static final Duration ASK_EVERY = Duration.ofMinutes(5);
  private static final Duration OWN = Duration.ofMinutes(10);

  /** This device's own due date for the received grants named by {@code grants}, until when it holds. */
  private record Own(String grants, Instant due, Instant until) {}

  private final OrgLogs logs;
  private final TeamAccounts accounts;
  private final TeamPins pins;
  private final ShareStore store;
  private final ReceivedStore requests;
  private final ReceivedGrants grants;
  private final RemoteSessions sessions;
  private final Clock clock;
  private record Evidence(String device, String address) {}
  private final Map<Evidence, Instant> asked = new ConcurrentHashMap<>();
  /** Devices whose confirmations are being read off a caller's thread. */
  private final Set<Evidence> askingFor = ConcurrentHashMap.newKeySet();
  private volatile Own own;
  /** Rises whenever this device confirmed again: a due date worked out before that is not kept. */
  private final AtomicLong generation = new AtomicLong();
  private final AtomicBoolean workingOut = new AtomicBoolean();
  /** When a host last answered that this person has to confirm who they are, since their latest confirmation. */
  private volatile Instant hostAsked;
  private final ExecutorService asking = Executors.newSingleThreadExecutor(Thread.ofVirtual()
      .name("reconfirmations").factory());

  public Reconfirmations(TeamAccounts accounts, TeamPins pins, ShareStore store, ReceivedStore requests,
      ReceivedGrants grants, RemoteSessions sessions, Clock clock, OrgLogs logs) {
    this.logs = logs;
    this.accounts = accounts;
    this.pins = pins;
    this.store = store;
    this.requests = requests;
    this.grants = grants;
    this.sessions = sessions;
    this.clock = clock;
    sessions.onReconfirmationAsked(this::askedByHost);
  }

  // ── The host ───────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Whether the recipient of {@code grant}, which this home serves, confirmed who they are recently enough for its
   * period. With {@code mayAsk}, a pin that is too old is checked against the Team Service's latest certificates at
   * once (the caller waits for it); without, that happens off the caller's thread and this answer stands meanwhile.
   */
  public boolean current(TeamGrantEntity grant, boolean mayAsk) {
    return current(grant, mayAsk, false);
  }

  /**
   * {@link #current} at the start of a recipient's session: the Team Service is asked whatever was asked before, since
   * a recipient who was refused and confirmed who they are comes back with a new session. The caller waits for the
   * network: it runs off the transport's threads.
   */
  public boolean atSessionStart(TeamGrantEntity grant) {
    return current(grant, true, true);
  }

  private boolean current(TeamGrantEntity grant, boolean mayAsk, boolean force) {
    if (emailCode(grant.counterpartAccount())) {
      // An account of an emailed code has no identity provider that could stop vouching for it: it proved its address
      // when its computer signed in, and its access ends when an admin removes it or the share ends (the owner's
      // decision of 2026-11-21). Nobody asks it to confirm again.
      return true;
    }
    int days = days(grant);
    if (days <= 0) return false;
    boolean current = fresh(grant, days);
    if (!current && mayAsk) {
      ask(grant, days, force);
      current = fresh(grant, days);
    } else if (!current) {
      askSoon(grant, days);
    }
    return current;
  }

  /** Whether {@code accountKey} is an account of an emailed code, which reconfirms nothing (docs/teams.md §4). */
  static boolean emailCode(String accountKey) {
    return accountKey != null && accountKey.startsWith(com.gaterook.teams.protocol.EmailIdentity.PROVIDER + ":");
  }

  private boolean fresh(TeamGrantEntity grant, int days) {
    return pins.confirmedAt(grant.counterpartDevice(), grant.counterpartAccount(), grant.counterpartEmail())
        .filter(at -> clock.instant().isBefore(at.plus(Duration.ofDays(days)))).isPresent();
  }

  /** Reads a device's confirmations off the caller's thread: one read at a time per device, at most every 5 min. */
  private void askSoon(TeamGrantEntity grant, int days) {
    String device = grant.counterpartDevice();
    Evidence evidence = new Evidence(device, grant.counterpartEmail());
    Instant last = asked.get(evidence);
    if (last != null && clock.instant().isBefore(last.plus(ASK_EVERY)) || !askingFor.add(evidence)) {
      return;
    }
    try {
      asking.execute(() -> {
        try {
          ask(grant, days, false);
        } finally {
          askingFor.remove(evidence);
        }
      });
    } catch (RejectedExecutionException e) {
      askingFor.remove(evidence);
    }
  }

  /**
   * The device's latest confirmations at the Team Service, its latest sign-in and its latest reconfirmation, each
   * verified against the identity provider's keys; the pin moves on to a later one of the same device and account.
   */
  private void ask(TeamGrantEntity grant, int days, boolean force) {
    String device = grant.counterpartDevice();
    Evidence evidence = new Evidence(device, grant.counterpartEmail());
    Instant last = asked.get(evidence);
    Instant now = clock.instant();
    if (!force && last != null && now.isBefore(last.plus(ASK_EVERY)) || !accounts.active()) {
      return;
    }
    asked.put(evidence, now);
    if (pins.key(device).isEmpty()) {
      // Only a device this home pinned moves on: a removed one is asked about no more.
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
    take(grant, answer == null ? null : answer.path("enroll"), DeviceCertificates.Expectation.of(
        Cic.Purpose.ENROLL));
    take(grant, answer == null ? null : answer.path("reconfirm"), DeviceCertificates.Expectation.reconfirmed(
        Duration.ofDays(days)));
  }

  private void take(TeamGrantEntity grant, JsonNode json, DeviceCertificates.Expectation expected) {
    if (json == null || !json.isObject()) {
      return;
    }
    try {
      // Only the pin of this very device and account moves, and only to a certificate that still vouches for the
      // address the grant was approved for; nothing the service sends pins a device.
      pins.moveOn(DeviceCertificates.Certificate.fromJson(json), expected, grant.counterpartDevice(),
          identity -> vouches(identity, grant));
    } catch (ProtocolException e) {
      log.info("A confirmation of device {} doesn't count: {}", grant.counterpartDevice(), e.getMessage());
    } catch (RuntimeException e) {
      log.debug("A confirmation of device {} wasn't read: {}", grant.counterpartDevice(), e.toString());
    }
  }

  private static boolean vouches(VerifiedIdentity identity, TeamGrantEntity grant) {
    String address = grant.counterpartEmail();
    return address == null || identity.vouchesFor(address);
  }

  /** How many days one confirmation lasts in {@code env} of organization {@code org} (and {@code team}). */
  private int days(TeamGrantEntity grant) {
    var setting = logs.policy(grant).get("reconfirm.days." + grant.env());
    return setting == null ? 0 : Math.min(setting.asInt(), "prod".equals(grant.env()) ? PROD_DAYS : DAYS);
  }

  public int days(String org, String team, String env) {
    JsonNode period = logs.policy(org, team).get("reconfirm.days." + env);
    return period == null ? 0 : Math.min(period.asInt(), "prod".equals(env) ? PROD_DAYS : DAYS);
  }

  @org.springframework.context.event.EventListener
  public void policyChanged(OrgLogs.Changed event) {
    if (event.problem() != null || event.before() == null || event.after() == null
        || !event.before().head().equals(event.after().head())) {
      generation.incrementAndGet();
      own = null;
    }
  }

  /** What was said about a device is read again the next time it is checked. */
  public void forget(String device) {
    asked.keySet().removeIf(key -> device.equals(key.device()));
  }

  // ── The recipient ──────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The times this device's person last confirmed who they are as hosts can see them: the sign-in's certificate and
   * the latest reconfirmation the Team Service keeps for its counterparts.
   *
   * @throws RuntimeException when the Team Service can't be read
   */
  private Instant certified() {
    String device = accounts.key().id();
    JsonNode answer = accounts.call("GET", "/v1/devices/" + device + "/certificates", null);
    Instant at = null;
    for (String kind : new String[] {"enroll", "reconfirm"}) {
      JsonNode c = answer == null ? null : answer.path(kind);
      if (c != null && c.isObject()) {
        Instant iat = issuedAt(c);
        if (iat != null && (at == null || iat.isAfter(at))) {
          at = iat;
        }
      }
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

  /**
   * Sends this device's reconfirmation certificate to the Team Service, where hosts read it. The sessions to hosts are
   * renewed: a host reads a newer confirmation when a session starts.
   */
  public void send(DeviceCertificates.Certificate certificate) {
    accounts.call("POST", "/v1/me/devices/" + accounts.key().id() + "/certificates",
        TeamsJson.object().set("certificate", certificate.toJson()));
    generation.incrementAndGet();
    hostAsked = null;
    own = null;
    sessions.renewAll();
  }

  /** A host answered that this person has to confirm who they are: the Teams page asks them at once. */
  private void askedByHost() {
    hostAsked = clock.instant();
  }

  /**
   * By when the signed-in person has to confirm who they are again so that what teammates share with this computer
   * keeps working: for each share they hold, their latest confirmation that share's host can see (the acceptance it
   * approved, a sign-in or a reconfirmation) plus that share's period, the earliest of them; now when a host already
   * asked. {@code null} while they hold none, nobody is signed in, or it isn't known yet. It is worked out off the
   * caller's thread (it asks the Team Service), again every ten minutes and whenever the shares held change; until
   * then the last answer stands.
   */
  public Instant ownDue() {
    Instant now = clock.instant();
    try {
      if (!accounts.active() || accounts.current().filter(a -> emailCode(a.accountKey())).isPresent()) {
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
        long started = generation.get();
        try {
          asking.execute(() -> {
            try {
              Own worked = workOut(device, live, held, known);
              if (generation.get() == started) {
                own = worked;
              }
            } finally {
              workingOut.set(false);
            }
          });
        } catch (RejectedExecutionException e) {
          workingOut.set(false);
        }
      }
      Instant due = known == null ? null : known.due();
      Instant asked = hostAsked;
      return asked != null && (due == null || asked.isBefore(due)) ? asked : due;
    } catch (RuntimeException e) {
      log.debug("When this person confirms again wasn't worked out: {}", e.toString());
      return null;
    }
  }

  private Own workOut(String device, List<TeamGrantEntity> live, String held, Own known) {
    Instant now = clock.instant();
    try {
      Instant certified = certified();
      Map<String, Instant> accepted = requests.requests().stream().filter(r -> device.equals(r.deviceId()))
          .collect(Collectors.toMap(TeamRequestEntity::id, r -> r.identityIssuedAt() == null ? r.createdAt() : r.identityIssuedAt()));
      Instant due = null;
      for (TeamGrantEntity g : live) {
        // The host of this grant saw the acceptance it approved, and every sign-in and reconfirmation.
        Instant seen = accepted.get(g.requestId());
        if (certified != null && (seen == null || certified.isAfter(seen))) {
          seen = certified;
        }
        if (seen == null) {
          continue;
        }
        int period = days(g);
        if (period <= 0) {
          // Until the approved organization's policy is available the deadline is unknown.
          continue;
        }
        Instant by = seen.plus(Duration.ofDays(period));
        if (due == null || by.isBefore(due)) {
          due = by;
        }
      }
      return new Own(held, due, now.plus(OWN));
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
