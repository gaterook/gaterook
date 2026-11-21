package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Consumer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The peer sessions this home opens to the hosts of the grants it received (docs/teams.md §7, §10): one per grant,
 * opened by the first call that needs it, kept while it is used. The device at the other end must prove the key this
 * home pinned when its person accepted the share. Every session starts by fetching the host's signed catalog, so a
 * call is never sent under terms the host has since changed, and it is fetched again while the session lives.
 *
 * <p>A session whose path runs through the TURN relay lasts only as long as the relay's short-lived credentials. It
 * is replaced before they run out: the next call opens a new session first, and the old one ends when its last
 * request is answered. A path that needs no relay is kept.
 *
 * <p>An answer that says the grant ended comes over the authenticated session, from the host's own device: it ends
 * the grant here. What the Team Service says about a grant ends nothing.
 */
@Component
public class RemoteSessions implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(RemoteSessions.class);
  static final Duration OPENING = Duration.ofSeconds(30);
  /**
   * The most a call's opening of a session takes, and what it leaves of the call's own time: a host that doesn't
   * answer is said in this class's words before the call's deadline would end it with none (docs/teams.md §10).
   * Shorter than the wait for a place on the share ({@code ToolGuard#queueWait}), so the calls queued behind an
   * opening hear how it went.
   */
  static final Duration OPENING_MOST = Duration.ofSeconds(12);
  static final Duration OPENING_MARGIN = Duration.ofSeconds(3);
  /**
   * How long an opening that failed answers the calls sent together with the one it was opened for (their deadlines
   * lie within {@link #TOGETHER} of its), instead of each trying again; a call sent later always tries again.
   */
  static final Duration FAILED_FOR = Duration.ofSeconds(15);
  static final Duration TOGETHER = Duration.ofSeconds(1);
  static final Duration IDLE = Duration.ofMinutes(15);
  static final Duration LIFETIME = Duration.ofHours(8);
  /** A catalog older than this is fetched again before the next call of a live session. */
  static final Duration CATALOG_AGE = Duration.ofMinutes(10);
  private static final Duration SWEEP = Duration.ofSeconds(30);
  /** After a replacement that didn't come up, how long until the next call tries again. */
  private static final Duration RENEW_RETRY = Duration.ofSeconds(30);
  /** The longest a replaced session is kept for the requests still waiting on it. */
  private static final Duration RETIRING_LIMIT = Duration.ofMinutes(10);
  /** The shortest time between two catalog fetches a host's notices cause. */
  private static final Duration NOTICE_EVERY = Duration.ofSeconds(1);

  /** One grant's session, and the lock that lets only one caller open it. */
  private static final class Entry {
    final ReentrantLock opening = new ReentrantLock();
    volatile PeerSession session;
    /** When the session is replaced by a new one: before its relayed path stops. {@code null}: it needs no relay. */
    volatile Instant renewAt;
    /** Sessions that were replaced: each ends when its last request is answered, or at {@code Retiring#until}. */
    final List<Retiring> retiring = new CopyOnWriteArrayList<>();
    /** The last opening that failed, and when ({@link System#nanoTime}); cleared by one that succeeds. */
    volatile Failed failed;
  }

  /** An opening that failed: why, when, and the deadline of the call it was opened for ({@link System#nanoTime}). */
  private record Failed(PeerUnavailable error, long atNanos, long callDeadlineNanos) {}

  /** A replaced session that still has requests to answer, and the moment its path stops anyway. */
  private record Retiring(PeerSession session, Instant until) {}

  /** A session that was opened, and when its path stops carrying anything ({@code null}: no relay on it). */
  private record Carried(PeerSession session, Instant renewBy) {}

  /** A session to use; {@code changed}: it was opened just now and brought another catalog than this home held. */
  private record Opened(PeerSession session, boolean fresh, boolean changed) {}

  private final ReceivedGrants grants;
  private final PeerCatalogs catalogs;
  private final OrgLogs logs;
  private final TeamPins pins;
  private final TeamAccounts accounts;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private final Map<String, Entry> byGrant = new ConcurrentHashMap<>();
  /** One background reader per grant. A notice arriving while it reads is considered on the following pass. */
  private static final class CatalogRefresh {
    long version;
    boolean check;
    boolean running;
  }

  private final Map<String, CatalogRefresh> catalogRefreshes = new ConcurrentHashMap<>();
  private final List<Consumer<TeamGrantEntity>> offlineListeners = new CopyOnWriteArrayList<>();
  private final List<Consumer<TeamGrantEntity>> catalogListeners = new CopyOnWriteArrayList<>();
  private final List<Runnable> reconfirmationListeners = new CopyOnWriteArrayList<>();
  private volatile PeerCarrier carrier;
  private ScheduledExecutorService sweeper;

  public RemoteSessions(ReceivedGrants grants, PeerCatalogs catalogs, TeamPins pins, TeamAccounts accounts,
      OrgLogs logs, Clock clock) {
    this.logs = logs;
    this.grants = grants;
    this.catalogs = catalogs;
    this.pins = pins;
    this.accounts = accounts;
    this.clock = clock;
    grants.onEnded(g -> close(g.id(), "This share has ended"));
  }

  /** What carries sessions between computers: the desktop app's transport, or a test's pipe. */
  public void carrier(PeerCarrier carrier) {
    this.carrier = carrier;
  }

  /** Who hears that the catalog of a grant changed (the connection that brings its tools). */
  public void onCatalogChanged(Consumer<TeamGrantEntity> listener) {
    catalogListeners.add(listener);
  }

  /** The host could not establish a session. No tool request has been sent on this attempt. */
  void onOffline(Consumer<TeamGrantEntity> listener) {
    offlineListeners.add(listener);
  }

  /** Who hears that a host asked this person to confirm who they are again. */
  public void onReconfirmationAsked(Runnable listener) {
    reconfirmationListeners.add(listener);
  }

  /** Whether a session to the host of {@code grantId} is open now. */
  public boolean connected(String grantId) {
    Entry e = byGrant.get(grantId);
    PeerSession s = e == null ? null : e.session;
    return s != null && s.open();
  }

  /**
   * Sends {@code message} to the host of grant {@code grantId} and returns its answer, opening a session when none
   * is open.
   *
   * @throws PeerUnavailable when the grant can't be used, the host can't be reached, or no answer comes; with code
   *                         {@code no-answer} the message did leave, and may have been acted on
   */
  public JsonNode request(String grantId, ObjectNode message, Duration timeout) {
    return request(grantId, message, timeout, null);
  }

  /**
   * Like {@link #request(String, ObjectNode, Duration)}, for a message made from the catalog of hash {@code catalog}:
   * when this home holds another catalog by the time the session is open (the session's start fetched a newer one),
   * the message isn't sent, since whoever made it decided under terms the host has since changed.
   *
   * @throws PeerUnavailable with code {@code terms-changed} when the catalog changed; nothing left this computer
   */
  public JsonNode request(String grantId, ObjectNode message, Duration timeout, String catalog) {
    long deadline = System.nanoTime() + timeout.toNanos();
    for (int attempt = 0; ; attempt++) {
      TeamGrantEntity grant = usable(grantId);
      PeerSession s = session(grant, remaining(deadline)).session();
      if (catalog != null && !catalog.equals(catalogs.of(grant).map(PeerCatalogs.Catalog::hash).orElse(null))) {
        throw new PeerUnavailable("terms-changed", "What " + who(grant) + " shares in “" + grant.title()
            + "” changed a moment ago. Nothing was sent: call the tool again.");
      }
      JsonNode answer;
      try {
        answer = s.request(message, remaining(deadline));
      } catch (PeerSession.UnsentDeadline e) {
        throw new PeerUnavailable("not-sent", "The request ended before it left this computer. Nothing ran.");
      } catch (PeerSession.NotSent e) {
        // The session closed between two calls (the host ends idle ones): nothing left, so a new one may carry it.
        forget(grantId, s);
        if (attempt == 0) {
          continue;
        }
        throw new PeerUnavailable("host-offline", who(grant) + "'s GateRook can't be reached right now.");
      } catch (IllegalStateException e) {
        // A session that is still open is kept: it carries the next call, and the sweeper ends it when idle.
        if (!s.open()) {
          forget(grantId, s);
        }
        throw new PeerUnavailable("no-answer", who(grant) + "'s GateRook didn't answer in time.");
      }
      refused(grant, answer);
      return answer;
    }
  }

  /**
   * Fetches the catalog of {@code grantId} from its host now.
   *
   * @return whether this home now holds another catalog than before
   * @throws PeerUnavailable when the host can't be reached or its catalog doesn't verify
   */
  public boolean refresh(String grantId, Duration timeout) {
    TeamGrantEntity grant = usable(grantId);
    long deadline = System.nanoTime() + timeout.toNanos();
    Opened opened = session(grant, timeout);
    // A session opened just now fetched it on the way.
    return opened.fresh() ? opened.changed() : fetch(grant, opened.session(), remaining(deadline));
  }

  /** Closes the session of a grant, if one is open. */
  public void close(String grantId, String reason) {
    catalogRefreshes.remove(grantId);
    Entry e = byGrant.remove(grantId);
    if (e == null) {
      return;
    }
    PeerSession s = e.session;
    if (s != null) {
      s.close(reason);
    }
    for (Retiring r : e.retiring) {
      r.session().close(reason);
    }
    e.retiring.clear();
  }

  /** Signing in, signing out or a session the Team Service ended: sessions made under the old sign-in end. */
  @EventListener
  public void onTeamSessionChanged(TeamSessionChanged e) {
    closeAll(switch (e.kind()) {
      case SIGNED_OUT -> "Signed out of GateRook Teams";
      case ENDED -> "The GateRook Teams session ended";
      case SIGNED_IN -> "Signed in to GateRook Teams again";
    });
  }

  void closeAll(String reason) {
    catalogRefreshes.clear();
    List.copyOf(byGrant.keySet()).forEach(grant -> close(grant, reason));
  }

  /**
   * The next call to each host opens a new session, whose start the host checks again (after this person confirmed
   * who they are, for one); the sessions open now end once nothing waits on them.
   */
  void renewAll() {
    Instant now = clock.instant();
    byGrant.values().forEach(e -> e.renewAt = now);
  }

  // ── Internals ──────────────────────────────────────────────────────────────────────────────────────────────

  TeamGrantEntity usable(String grantId) {
    return grants.usable(grantId).orElseThrow(() -> {
      if (!accounts.active()) {
        return new PeerUnavailable("signed-out", "Sign in to GateRook Teams to use what teammates share with you.");
      }
      if (grants.unverified(grantId)) {
        // The share stands; what this home can't do is vouch for who is in its organization.
        return new PeerUnavailable("org-unverified", "This computer can't verify the history of this share's "
            + "organization right now, so nothing of it is used. Open GateRook Team › Overview to see what is wrong.");
      }
      // An agent whose tool stays published a while after its grant ended (a route held for the share's next
      // revision) hears why, in the words of the end.
      return new PeerUnavailable("grant-ended", grants.endedWords(grantId).orElse("This share is no longer shared "
          + "with you."));
    });
  }

  /** The open session of {@code grant}, opened now when there is none; one caller opens, the others wait for it. */
  private Opened session(TeamGrantEntity grant, Duration timeout) {
    Entry e = byGrant.computeIfAbsent(grant.id(), k -> new Entry());
    PeerSession open = e.session;
    if (open != null && open.open() && !due(e)) {
      refreshIfOld(grant, open);
      return new Opened(open, false, false);
    }
    // Opening never takes the call's whole time: the words below answer, not the call's deadline.
    long now = System.nanoTime();
    long callBy = now + timeout.toNanos();
    long openBy = now + openingWait(timeout).toNanos();
    long setUpBy = Math.max(openBy, now + timeout.minus(OPENING_MARGIN).toNanos());
    failedTogether(e, callBy);
    boolean mine;
    try {
      mine = e.opening.tryLock(remaining(openBy).toMillis(), TimeUnit.MILLISECONDS);
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new PeerUnavailable("failed", "Interrupted while connecting to " + who(grant) + "'s GateRook.");
    }
    if (!mine) {
      // Another call is still opening the session, as long as this one may wait.
      failedTogether(e, callBy);
      throw new PeerUnavailable("host-offline", who(grant) + "'s GateRook didn't answer. It may be offline, or "
          + "closed.");
    }
    try {
      open = e.session;
      // An open session that is due is replaced: its path runs through the relay, whose credentials run out.
      PeerSession old = open != null && open.open() ? open : null;
      if (old != null && !due(e)) {
        return new Opened(old, false, false);
      }
      if (old == null) {
        // An opening that failed while this call waited for its turn answers this call too.
        failedTogether(e, callBy);
      }
      Instant started = clock.instant();
      Carried carried;
      try {
        carried = open(grant, remaining(openBy));
      } catch (PeerUnavailable ex) {
        if (old != null && old.open()) {
          // No replacement right now: the old path carries on while it can, and a later call tries again.
          e.renewAt = clock.instant().plus(RENEW_RETRY);
          log.debug("The session of grant {} wasn't replaced yet: {}", grant.id(), ex.getMessage());
          return new Opened(old, false, false);
        }
        e.failed = new Failed(ex, System.nanoTime(), callBy);
        if ("host-offline".equals(ex.code())) offlineListeners.forEach(listener -> listener.accept(grant));
        throw ex;
      }
      PeerSession s = carried.session();
      if (byGrant.get(grant.id()) != e || grants.usable(grant.id()).isEmpty()) {
        // The grant ended, or this computer signed out, while the session was being opened: it carries nothing.
        s.close("This share can't be used any more");
        throw new PeerUnavailable(accounts.active() ? "grant-ended" : "signed-out", accounts.active()
            ? "This share is no longer shared with you." : "Sign in to GateRook Teams to use what teammates share "
                + "with you.");
      }
      boolean changed;
      try {
        // Before anything else: what the host shares now, and who approves its calls.
        changed = fetch(grant, s, remaining(setUpBy));
      } catch (RuntimeException ex) {
        s.close("The catalog couldn't be fetched");
        if (old != null && old.open() && !(ex instanceof PeerUnavailable u && u.code().equals("grant-ended"))) {
          e.renewAt = clock.instant().plus(RENEW_RETRY);
          return new Opened(old, false, false);
        }
        throw ex;
      }
      e.session = s;
      e.failed = null;
      e.renewAt = carried.renewBy() == null ? null : renewAt(started, carried.renewBy());
      s.onClosed(() -> {
        if (e.session == s) {
          e.session = null;
        }
      });
      if (old != null) {
        retire(e, old, carried.renewBy());
      }
      startSweeper();
      return new Opened(s, true, changed);
    } finally {
      e.opening.unlock();
    }
  }

  /** Whether the session of {@code e} should be replaced now. */
  private boolean due(Entry e) {
    Instant at = e.renewAt;
    return at != null && !clock.instant().isBefore(at);
  }

  /** Four fifths of the way from a session's start to the end of its relay's credentials. */
  static Instant renewAt(Instant started, Instant renewBy) {
    Duration life = Duration.between(started, renewBy);
    return life.isNegative() ? started : started.plus(life.multipliedBy(4).dividedBy(5));
  }

  /** A replaced session ends once nothing waits on it; until then the sweeper watches it. */
  private void retire(Entry e, PeerSession old, Instant newPathEnds) {
    if (old.inFlight() == 0) {
      old.close("Replaced by a new session");
      return;
    }
    // Its own relay stopped earlier than the new one's will: by then nothing can be answered over it.
    e.retiring.add(new Retiring(old, newPathEnds == null ? clock.instant().plus(RETIRING_LIMIT) : newPathEnds));
  }

  private Carried open(TeamGrantEntity grant, Duration timeout) {
    PeerCarrier c = carrier;
    if (c == null) {
      throw new PeerUnavailable("no-transport", "Reaching " + who(grant) + "'s GateRook takes the GateRook desktop "
          + "app on this computer.");
    }
    PeerCarrier.Channel channel = c.open(grant, timeout);
    PeerSession s;
    try {
      s = PeerSession.initiate(logs.showing(new Gsp.Params(accounts.key(), null, channel.session(), grant.id(),
          Gsp.Purpose.REMOTE, grant.counterpartDevice(), (device, certificate) -> pins.key(device).orElseThrow(() ->
              new ProtocolException("unknown-device", "The host's device isn't pinned here")), channel.localDtls(),
          channel.remoteDtls(), random), grant.orgId()), channel.link());
      s.onNotice(notice -> noticed(grant, notice));
    } catch (RuntimeException e) {
      channel.link().close("The peer session couldn't start");
      throw new PeerUnavailable("failed", "The connection to " + who(grant) + "'s GateRook couldn't be secured.", e);
    }
    try {
      s.awaitOpen(timeout);
    } catch (IllegalStateException e) {
      s.close("The peer session wasn't set up");
      // The other end didn't prove the pinned device's key, or refused the session (the grant isn't live there).
      throw new PeerUnavailable("host-offline", who(grant) + "'s GateRook didn't accept the connection: "
          + e.getMessage());
    }
    // The host showed how far it verified the organization's history (docs/teams.md §10). When it is ahead, this
    // home reads the log before it calls; a host that holds another history is asked for nothing.
    OrgLogs.Met met = logs.meet(grant.orgId(), s.peerHead());
    if (met == OrgLogs.Met.STALE) {
      s.close("This computer can't read the organization's history up to the host's");
      throw new PeerUnavailable("org-unverified", who(grant) + "'s GateRook holds newer entries of the "
          + "organization's history than GateRook's team service shows this computer, so nothing of it is used "
          + "until it does. Try again in a moment.");
    }
    if (met.apart()) {
      s.close("The two computers hold different histories of the organization");
      throw new PeerUnavailable("org-unverified", "This computer and " + who(grant) + "'s hold different histories "
          + "of the organization, so nothing of it is used. Open GateRook Team › Overview to see what is wrong.");
    }
    return new Carried(s, channel.renewBy());
  }

  /** Asks the host for its catalog over {@code s} and takes it when it verifies. */
  private boolean fetch(TeamGrantEntity grant, PeerSession s, Duration timeout) {
    JsonNode answer;
    try {
      answer = s.request(TeamsJson.object().put("t", "catalog.get"), timeout);
    } catch (IllegalStateException e) {
      throw new PeerUnavailable("host-offline", who(grant) + "'s GateRook didn't send what it shares: "
          + e.getMessage());
    }
    refused(grant, answer);
    boolean changed;
    try {
      changed = catalogs.take(grant, answer);
    } catch (ProtocolException e) {
      log.warn("The catalog of grant {} doesn't verify: {}", grant.id(), e.getMessage());
      throw new PeerUnavailable("failed", who(grant) + "'s GateRook sent a catalog that doesn't verify ("
          + e.getMessage() + "), so its tools aren't used.");
    }
    if (changed) {
      catalogListeners.forEach(l -> {
        try {
          l.accept(grant);
        } catch (RuntimeException e) {
          log.warn("A changed catalog of grant {} wasn't applied: {}", grant.id(), e.toString());
        }
      });
    }
    return changed;
  }

  /** While a session lives, the host may change what it shares: an old catalog is fetched again before a call. */
  private void refreshIfOld(TeamGrantEntity grant, PeerSession s) {
    Instant fetched = catalogs.fetchedAt(grant.id()).orElse(Instant.EPOCH);
    if (Duration.between(fetched, clock.instant()).compareTo(CATALOG_AGE) < 0) {
      return;
    }
    try {
      fetch(grant, s, Duration.ofSeconds(15));
    } catch (PeerUnavailable e) {
      if (e.code().equals("grant-ended")) {
        throw e;
      }
      log.debug("The catalog of grant {} wasn't refreshed: {}", grant.id(), e.getMessage());
    }
  }

  /**
   * What the host's refusals mean here. {@code grant-ended} is the host's own word over the authenticated session:
   * the grant ends on this computer too. The others pass, each with the words a person reads.
   */
  private void refused(TeamGrantEntity grant, JsonNode answer) {
    if (!"error".equals(answer.path("t").asString(""))) {
      return;
    }
    String code = answer.path("code").asString("");
    switch (code) {
      case "grant-ended" -> {
        grants.end(grant, "source-revoked");
        throw new PeerUnavailable("grant-ended", who(grant) + " no longer shares “" + grant.title()
            + "” with you.");
      }
      case "host-signed-out" -> throw new PeerUnavailable("host-signed-out", who(grant) + "'s GateRook is signed "
          + "out of GateRook Teams right now.");
      case "reconfirm-needed" -> {
        reconfirmationListeners.forEach(Runnable::run);
        throw new PeerUnavailable("confirm-identity", who(grant) + " asks you to confirm who you are again: in "
            + "GateRook, open GateRook Team › Overview and choose Confirm who I am.");
      }
      case "share-unavailable" -> throw new PeerUnavailable("not-served", who(grant) + " paused “" + grant.title()
          + "”, or its endpoint isn't available right now.");
      case "org-unverified" -> throw new PeerUnavailable("org-unverified", who(grant) + "'s GateRook can't verify "
          + "the organization's history right now, so it serves nothing of it. Try again later.");
      case "terms-changed" -> {
        // The host changed who approves what since this home's catalog: it is fetched again for the next call.
        refreshSoon(grant);
        throw new PeerUnavailable("terms-changed", who(grant) + " changed how calls of “" + grant.title()
            + "” are approved. Nothing ran: call the tool again.");
      }
      default -> { }
    }
  }

  /**
   * The host said over the session that what it shares is at a newer version than the catalog this home holds: the
   * catalog is fetched again at once, and verified as any other. At most one such fetch a second per grant.
   */
  private void noticed(TeamGrantEntity grant, JsonNode notice) {
    if ("catalog".equals(notice.path("what").asString(""))) {
      catalogAnnounced(grant, notice.path("version").asLong(0));
    }
  }

  /** Both announcement channels supply hints. Only a catalog fetched from the host can change the rules. */
  public void catalogAnnounced(TeamGrantEntity grant, long version) {
    if (version > 0) {
      queueCatalog(grant, version, false);
    }
  }

  /** Check even a retained catalog when this home reconnects or a host refuses a call made under older terms. */
  void refreshSoon(TeamGrantEntity grant) {
    queueCatalog(grant, 0, true);
  }

  /** Retry a missed or failed check on the next maintenance pass, without keeping an idle peer session open. */
  void retryCatalog(TeamGrantEntity grant) {
    if (catalogRefreshes.containsKey(grant.id())) {
      queueCatalog(grant, 0, false);
    }
  }

  private void queueCatalog(TeamGrantEntity grant, long version, boolean check) {
    CatalogRefresh pending = catalogRefreshes.computeIfAbsent(grant.id(), id -> new CatalogRefresh());
    synchronized (pending) {
      pending.version = Math.max(pending.version, version);
      pending.check |= check;
      PeerCarrier current = carrier;
      if (pending.running || (!pending.check && pending.version == 0)
          || (!connected(grant.id()) && (current == null || !current.ready()))) {
        return;
      }
      pending.running = true;
    }
    Thread.ofVirtual().name("peer-catalog-" + grant.id()).start(() -> readCatalog(grant, pending));
  }

  private void readCatalog(TeamGrantEntity grant, CatalogRefresh pending) {
    while (catalogRefreshes.get(grant.id()) == pending) {
      long version;
      boolean check;
      synchronized (pending) {
        version = pending.version;
        check = pending.check;
        if (!check && version == 0) {
          pending.running = false;
          return;
        }
        pending.version = 0;
        pending.check = false;
      }
      boolean failed = false;
      try {
        if (check || catalogs.of(grant).map(PeerCatalogs.Catalog::version).orElse(0L) < version) {
          refresh(grant.id(), Duration.ofSeconds(20));
        }
      } catch (RuntimeException e) {
        log.debug("The catalog of grant {} wasn't fetched again: {}", grant.id(), e.getMessage());
        failed = true;
      }
      // Coalesce a burst from the peer and Teams. A high version in an untrusted hint costs one check.
      try {
        Thread.sleep(NOTICE_EVERY);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        synchronized (pending) {
          pending.running = false;
        }
        return;
      }
      if (failed) {
        synchronized (pending) {
          pending.check = true;
          pending.running = false;
        }
        return;
      }
    }
  }

  private void forget(String grantId, PeerSession s) {
    Entry e = byGrant.get(grantId);
    if (e != null && e.session == s) {
      e.session = null;
    }
  }

  /**
   * How long a call with {@code timeout} left may wait for a session to open: at most {@link #OPENING_MOST}, and
   * always {@link #OPENING_MARGIN} less than its own time (half of a time shorter than twice that).
   */
  static Duration openingWait(Duration timeout) {
    Duration left = timeout.minus(OPENING_MARGIN);
    if (left.compareTo(OPENING_MARGIN) < 0) {
      left = timeout.dividedBy(2);
    }
    return left.compareTo(OPENING_MOST) < 0 ? left : OPENING_MOST;
  }

  /**
   * Throws how the last opening failed, for a call sent together with the one it was opened for (its deadline
   * {@code callBy} is within {@link #TOGETHER} of that call's), while no session opened since: the calls queued
   * behind a failed opening hear its reason at once. A call sent later always tries again.
   */
  private static void failedTogether(Entry e, long callBy) {
    Failed f = e.failed;
    PeerSession s = e.session;
    if (f != null && System.nanoTime() - f.atNanos() < FAILED_FOR.toNanos()
        && Math.abs(callBy - f.callDeadlineNanos()) <= TOGETHER.toNanos() && (s == null || !s.open())) {
      throw new PeerUnavailable(f.error().code(), f.error().getMessage());
    }
  }

  private static Duration remaining(long deadlineNanos) {
    long left = deadlineNanos - System.nanoTime();
    return Duration.ofNanos(Math.max(left, 1_000_000));
  }

  static String who(TeamGrantEntity grant) {
    return grant.counterpartEmail() != null ? grant.counterpartEmail()
        : grant.counterpartName() != null ? grant.counterpartName() : "The person who shared";
  }

  private synchronized void startSweeper() {
    if (sweeper == null) {
      sweeper = Executors.newSingleThreadScheduledExecutor(Thread.ofVirtual().name("remote-sessions").factory());
      sweeper.scheduleWithFixedDelay(() -> {
        try {
          sweep();
        } catch (RuntimeException e) {
          log.warn("Sessions to hosts weren't swept: {}", e.toString());
        }
      }, SWEEP.toMillis(), SWEEP.toMillis(), TimeUnit.MILLISECONDS);
    }
  }

  /** Ends what outlived its time: idle and old sessions, sessions of grants that can't be used any more. */
  void sweep() {
    Instant now = clock.instant();
    byGrant.forEach((grantId, e) -> {
      for (Retiring r : e.retiring) {
        if (r.session().closed()) {
          e.retiring.remove(r);
        } else if (r.session().inFlight() == 0 || !now.isBefore(r.until())) {
          r.session().close("Replaced by a new session");
          e.retiring.remove(r);
        }
      }
      PeerSession s = e.session;
      if (s == null) {
        return;
      }
      if (s.closed()) {
        forget(grantId, s);
      } else if (grants.usable(grantId).isEmpty()) {
        s.close("This share can't be used right now");
      } else if (s.idle().compareTo(IDLE) > 0) {
        s.close("Closed after " + IDLE.toMinutes() + " minutes without a call");
      } else if (s.age().compareTo(LIFETIME) > 0) {
        s.close("Closed after " + LIFETIME.toHours() + " hours; the next call opens a new session");
      }
    });
  }

  @Override
  public synchronized void destroy() {
    if (sweeper != null) {
      sweeper.shutdownNow();
      sweeper = null;
    }
    closeAll("GateRook stopped");
  }
}
