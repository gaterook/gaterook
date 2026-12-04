package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/**
 * The peer sessions of this home (docs/teams.md §10). A host answers a session for a grant it holds as source,
 * bound to the grant's recipient device as this home pinned it. Sessions are few and short-lived: a grant has a
 * handful at most, a handshake that doesn't finish in half a minute is dropped, a session ends after a quarter of an
 * hour without a message or eight hours in all, and every session and relay ends when the grant ends, the person
 * signs out, or the Team Service ends this home's session. The transport (WebRTC through the desktop, or a pipe in
 * tests) hands each session a {@link PeerLink}.
 */
@Component
public class PeerSessions implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(PeerSessions.class);
  static final int PER_GRANT = 4;
  static final int TOTAL = 64;
  static final int RELAYS = 32;
  static final Duration HANDSHAKE = Duration.ofSeconds(30);
  static final Duration IDLE = Duration.ofMinutes(15);
  static final Duration LIFETIME = Duration.ofHours(8);
  private static final Duration SWEEP = Duration.ofSeconds(20);

  private final ShareStore store;
  private final TeamPins pins;
  private final TeamAccounts accounts;
  private final PeerIngress ingress;
  private final Reconfirmations reconfirmations;
  private final OrgLogs logs;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private final Map<String, List<PeerSession>> byGrant = new ConcurrentHashMap<>();
  private final List<PeerRelay> relays = new CopyOnWriteArrayList<>();
  private volatile java.util.function.Predicate<String> relaysFor = org -> true;
  private ScheduledExecutorService sweeper;

  public PeerSessions(ShareStore store, TeamPins pins, TeamAccounts accounts, PeerIngress ingress,
      Reconfirmations reconfirmations, OrgLogs logs, Clock clock) {
    this.reconfirmations = reconfirmations;
    this.logs = logs;
    this.store = store;
    this.pins = pins;
    this.accounts = accounts;
    this.ingress = ingress;
    this.clock = clock;
  }

  /**
   * Answers a teammate's session for {@code grantId} at rendezvous {@code session}: the grant must be live here, as
   * source, this home signed in, and the other end must prove the recipient device's pinned key.
   *
   * @throws IllegalStateException when this home holds no such usable grant, or has too many sessions already
   */
  public PeerSession respond(String session, String grantId, String localDtls, String remoteDtls, PeerLink link) {
    if (!accounts.mayServe()) {
      throw new IllegalStateException("This computer isn't signed in to GateRook Teams");
    }
    TeamGrantEntity g = store.grant(grantId).filter(x -> "source".equals(x.role()) && "remote".equals(x.mode())
        && store.usable(x)).orElseThrow(() -> new IllegalStateException("No live grant " + grantId));
    // A recipient who confirmed who they are since their pin was made is known so before the first call: the gate
    // reads the pin, which this updates from the Team Service when it is too old.
    reconfirmations.atSessionStart(g);
    // Both sides show how far they verified the organization's history (docs/teams.md §10). A teammate who is
    // ahead makes this home read the log before it serves; one who holds another history is served nothing.
    Gsp.Params params = logs.showing(new Gsp.Params(accounts.key(), null, session, g.id(), Gsp.Purpose.REMOTE,
        g.counterpartDevice(), (device, certificate) -> pins.key(device).orElseThrow(() ->
            new ProtocolException("unknown-device", "The other device isn't pinned here")), localDtls, remoteDtls,
        random), g.orgId());
    java.util.concurrent.atomic.AtomicReference<OrgLogs.Met> met = new java.util.concurrent.atomic.AtomicReference<>(
        OrgLogs.Met.NOTHING);
    PeerSession s = PeerSession.respond(params, link, (grant, message) -> met.get().apart()
        ? PeerIngress.error(message.path("id").asLong(0), "org-unverified", met.get() == OrgLogs.Met.STALE
            ? "The host's GateRook can't read the organization's history up to the head yours holds yet."
            : "This computer and yours hold different histories of the organization.")
        : ingress.handle(grant, message),
        opened -> met.set(logs.meet(g.orgId(), opened.peerHead())));
    // Registered under the map's own lock for the grant, so an ending that takes the grant's sessions away at the
    // same moment either sees this one or finds the grant ended below.
    boolean[] full = new boolean[1];
    byGrant.compute(g.id(), (k, sessions) -> {
      List<PeerSession> list = sessions == null ? new CopyOnWriteArrayList<>() : sessions;
      list.removeIf(PeerSession::closed);
      long all = byGrant.values().stream().mapToLong(List::size).sum();
      if (list.size() >= PER_GRANT || all >= TOTAL) {
        full[0] = true;
        return list.isEmpty() ? null : list;
      }
      list.add(s);
      return list;
    });
    if (full[0]) {
      s.close("Too many sessions are open already");
      throw new IllegalStateException("Too many sessions are open already");
    }
    s.onClosed(() -> byGrant.computeIfPresent(g.id(), (k, sessions) -> {
      sessions.remove(s);
      return sessions.isEmpty() ? null : sessions;
    }));
    if (!accounts.mayServe() || store.grant(g.id()).filter(store::usable).isEmpty()) {
      s.close("This share has ended");
      throw new IllegalStateException("No live grant " + grantId);
    }
    startSweeper();
    return s;
  }

  /**
   * Tells the open sessions of {@code grantId} that what its share offers is now at {@code version}: each recipient
   * fetches the catalog again at once (docs/teams.md §6).
   */
  public void catalogChanged(String grantId, long version) {
    List<PeerSession> sessions = byGrant.get(grantId);
    if (sessions == null) {
      return;
    }
    for (PeerSession s : sessions) {
      if (s.open()) {
        s.notice(TeamsJson.object().put("what", "catalog").put("version", version));
      }
    }
  }

  /** Closes every session of {@code grantId}: its grant ended, or can't act right now. */
  public void closeAll(String grantId, String reason) {
    List<PeerSession> sessions = byGrant.remove(grantId);
    if (sessions != null) {
      sessions.forEach(s -> s.close(reason));
    }
  }

  /**
   * Closes the sessions of {@code grantId} once the requests they work on are answered, or after {@code wait}: a call
   * that an ending rejected is told so before its session goes (docs/teams.md §7). Off the caller's thread; what
   * arrives meanwhile is refused by the gate, since the grant no longer acts.
   */
  public void closeAllAnswered(String grantId, String reason, java.time.Duration wait) {
    List<PeerSession> sessions = byGrant.remove(grantId);
    if (sessions == null) {
      return;
    }
    Thread.ofVirtual().name("peer-close-" + grantId).start(() -> {
      long deadline = System.nanoTime() + wait.toNanos();
      while (System.nanoTime() < deadline && sessions.stream().anyMatch(s -> s.open() && s.answering() > 0)) {
        java.util.concurrent.locks.LockSupport.parkNanos(50_000_000L);
      }
      sessions.forEach(s -> s.close(reason));
    });
  }

  /** Who says whether this home still relays for an organization; relays of one it doesn't end at the next sweep. */
  public void relaysWhile(java.util.function.Predicate<String> relaysFor) {
    this.relaysFor = relaysFor;
  }

  /** The live sessions of a grant, for the Remote access page. */
  public int open(String grantId) {
    List<PeerSession> sessions = byGrant.get(grantId);
    return sessions == null ? 0 : (int) sessions.stream().filter(PeerSession::open).count();
  }

  /**
   * Relays session {@code session} of organization {@code org} between legs {@code a} and {@code b}. The caller
   * checked that this home accepted the relay role for that organization.
   *
   * @throws IllegalStateException when this home relays as many sessions as it will
   */
  public PeerRelay startRelay(String session, String org, PeerLink a, PeerLink b) {
    relays.removeIf(r -> !r.open());
    if (relays.size() >= RELAYS) {
      throw new IllegalStateException("This computer relays as many sessions as it can");
    }
    PeerRelay r = PeerRelay.start(session, org, a, b, PeerRelay.BUDGET, clock.instant());
    relays.add(r);
    startSweeper();
    return r;
  }

  /** The sessions this home relays, open or just ended. */
  public List<PeerRelay> relays() {
    return List.copyOf(relays);
  }

  /** Ends every session this home relays for {@code org}. */
  public void closeRelays(String org, String reason) {
    relays.stream().filter(r -> r.org().equals(org)).forEach(r -> r.close(reason));
  }

  /**
   * Signing out, a session the Team Service ended, or a new sign-in (which may be another account, with another
   * device key) ends everything this home serves and relays: what the new sign-in may serve is opened anew.
   */
  @EventListener
  public void onTeamSessionChanged(TeamSessionChanged e) {
    closeEverything(switch (e.kind()) {
      case SIGNED_OUT -> "The host signed out of GateRook Teams";
      case ENDED -> "The host's GateRook Teams session ended";
      case SIGNED_IN -> "The host signed in to GateRook Teams again";
    });
  }

  private void closeEverything(String reason) {
    List.copyOf(byGrant.keySet()).forEach(grant -> closeAll(grant, reason));
    relays.forEach(r -> r.close(reason));
  }

  private synchronized void startSweeper() {
    if (sweeper == null) {
      sweeper = Executors.newSingleThreadScheduledExecutor(Thread.ofVirtual().name("peer-sessions").factory());
      sweeper.scheduleWithFixedDelay(() -> {
        try {
          sweep();
        } catch (RuntimeException e) {
          log.warn("Peer sessions weren't swept: {}", e.toString());
        }
      }, SWEEP.toMillis(), SWEEP.toMillis(), TimeUnit.MILLISECONDS);
      sweeper.scheduleWithFixedDelay(this::checkChannels, PeerSession.HEARTBEAT_INTERVAL.toSeconds(),
          PeerSession.HEARTBEAT_INTERVAL.toSeconds(), TimeUnit.SECONDS);
    }
  }

  /** Each authorized incoming channel gets its own probe so a lost client cannot delay the others. */
  void checkChannels() {
    try {
      if (!accounts.mayServe()) return;
      byGrant.forEach((id, sessions) -> {
        if (store.grant(id).filter(store::usable).isEmpty()) return;
        for (PeerSession s : sessions) {
          if (s.open()) Thread.ofVirtual().name("peer-host-heartbeat").start(() -> {
            if (!s.ping(PeerSession.PONG_TIMEOUT)) s.close("The peer did not acknowledge the heartbeat");
          });
        }
      });
    } catch (RuntimeException e) {
      log.debug("Incoming peer channels could not be checked ({})", e.getClass().getSimpleName());
    }
  }

  /** Ends what outlived its time: unfinished handshakes, idle and old sessions, sessions of ended grants. */
  void sweep() {
    boolean active = accounts.mayServe();
    byGrant.forEach((grantId, sessions) -> {
      boolean live = active && store.grant(grantId).filter(store::usable).isPresent();
      for (PeerSession s : sessions) {
        if (s.closed()) {
          sessions.remove(s);
        } else if (!live) {
          s.close("This share has ended");
        } else if (!s.open() && s.age().compareTo(HANDSHAKE) > 0) {
          s.close("The peer session wasn't set up in time");
        } else if (s.idle().compareTo(IDLE) > 0) {
          s.close("Closed after " + IDLE.toMinutes() + " minutes without a message");
        } else if (s.age().compareTo(LIFETIME) > 0) {
          s.close("Closed after " + LIFETIME.toHours() + " hours");
        }
      }
    });
    for (String grantId : List.copyOf(byGrant.keySet())) {
      byGrant.computeIfPresent(grantId, (k, sessions) -> sessions.isEmpty() ? null : sessions);
    }
    for (PeerRelay r : relays) {
      if (!r.open()) {
        relays.remove(r);
      } else if (!active) {
        r.close("The relay signed out of GateRook Teams");
      } else if (!relaysFor.test(r.org())) {
        r.close("This computer no longer relays for the organization");
      } else if (Duration.between(r.since(), clock.instant()).compareTo(LIFETIME) > 0) {
        r.close("Closed after " + LIFETIME.toHours() + " hours");
      }
    }
  }

  @Override
  public synchronized void destroy() {
    if (sweeper != null) {
      sweeper.shutdownNow();
      sweeper = null;
    }
    closeEverything("GateRook stopped");
    byGrant.clear();
  }
}
