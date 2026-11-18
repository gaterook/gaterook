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
 * <p>An answer that says the grant ended comes over the authenticated session, from the host's own device: it ends
 * the grant here. What the Team Service says about a grant ends nothing.
 */
@Component
public class RemoteSessions implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(RemoteSessions.class);
  static final Duration OPENING = Duration.ofSeconds(30);
  static final Duration IDLE = Duration.ofMinutes(15);
  static final Duration LIFETIME = Duration.ofHours(8);
  /** A catalog older than this is fetched again before the next call of a live session. */
  static final Duration CATALOG_AGE = Duration.ofMinutes(10);
  private static final Duration SWEEP = Duration.ofSeconds(30);

  /** One grant's session, and the lock that lets only one caller open it. */
  private static final class Entry {
    final ReentrantLock opening = new ReentrantLock();
    volatile PeerSession session;
  }

  /** A session to use; {@code changed}: it was opened just now and brought another catalog than this home held. */
  private record Opened(PeerSession session, boolean fresh, boolean changed) {}

  private final ReceivedGrants grants;
  private final PeerCatalogs catalogs;
  private final TeamPins pins;
  private final TeamAccounts accounts;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private final Map<String, Entry> byGrant = new ConcurrentHashMap<>();
  private final List<Consumer<TeamGrantEntity>> catalogListeners = new CopyOnWriteArrayList<>();
  private volatile PeerCarrier carrier;
  private ScheduledExecutorService sweeper;

  public RemoteSessions(ReceivedGrants grants, PeerCatalogs catalogs, TeamPins pins, TeamAccounts accounts,
      Clock clock) {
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
    long deadline = System.nanoTime() + timeout.toNanos();
    for (int attempt = 0; ; attempt++) {
      TeamGrantEntity grant = usable(grantId);
      PeerSession s = session(grant, remaining(deadline)).session();
      JsonNode answer;
      try {
        answer = s.request(message, remaining(deadline));
      } catch (PeerSession.NotSent e) {
        // The session closed between two calls (the host ends idle ones): nothing left, so a new one may carry it.
        forget(grantId, s);
        if (attempt == 0) {
          continue;
        }
        throw new PeerUnavailable("host-offline", who(grant) + "'s GateRook can't be reached right now.");
      } catch (IllegalStateException e) {
        forget(grantId, s);
        throw new PeerUnavailable("no-answer", who(grant) + "'s GateRook didn't answer: " + e.getMessage());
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
    Entry e = byGrant.remove(grantId);
    PeerSession s = e == null ? null : e.session;
    if (s != null) {
      s.close(reason);
    }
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
    List.copyOf(byGrant.keySet()).forEach(grant -> close(grant, reason));
  }

  // ── Internals ──────────────────────────────────────────────────────────────────────────────────────────────

  private TeamGrantEntity usable(String grantId) {
    return grants.usable(grantId).orElseThrow(() -> new PeerUnavailable(accounts.active() ? "grant-ended"
        : "signed-out", accounts.active() ? "This share is no longer shared with you."
        : "Sign in to GateRook Teams to use what teammates share with you."));
  }

  /** The open session of {@code grant}, opened now when there is none; one caller opens, the others wait for it. */
  private Opened session(TeamGrantEntity grant, Duration timeout) {
    Entry e = byGrant.computeIfAbsent(grant.id(), k -> new Entry());
    PeerSession open = e.session;
    if (open != null && open.open()) {
      refreshIfOld(grant, open);
      return new Opened(open, false, false);
    }
    Duration wait = timeout.compareTo(OPENING) < 0 ? timeout : OPENING;
    boolean mine;
    try {
      mine = e.opening.tryLock(wait.toMillis(), TimeUnit.MILLISECONDS);
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
      throw new PeerUnavailable("failed", "Interrupted while connecting to " + who(grant) + "'s GateRook.");
    }
    if (!mine) {
      throw new PeerUnavailable("host-offline", who(grant) + "'s GateRook didn't connect in time.");
    }
    try {
      open = e.session;
      if (open != null && open.open()) {
        return new Opened(open, false, false);
      }
      PeerSession s = open(grant, wait);
      e.session = s;
      s.onClosed(() -> {
        if (e.session == s) {
          e.session = null;
        }
      });
      startSweeper();
      try {
        // Before anything else: what the host shares now, and who approves its calls.
        return new Opened(s, true, fetch(grant, s, wait));
      } catch (RuntimeException ex) {
        s.close("The catalog couldn't be fetched");
        throw ex;
      }
    } finally {
      e.opening.unlock();
    }
  }

  private PeerSession open(TeamGrantEntity grant, Duration timeout) {
    PeerCarrier c = carrier;
    if (c == null) {
      throw new PeerUnavailable("no-transport", "Reaching " + who(grant) + "'s GateRook takes the GateRook desktop "
          + "app on this computer.");
    }
    PeerCarrier.Channel channel = c.open(grant, timeout);
    PeerSession s;
    try {
      s = PeerSession.initiate(new Gsp.Params(accounts.key(), null, channel.session(), grant.id(),
          Gsp.Purpose.REMOTE, grant.counterpartDevice(), (device, certificate) -> pins.key(device).orElseThrow(() ->
              new ProtocolException("unknown-device", "The host's device isn't pinned here")), channel.localDtls(),
          channel.remoteDtls(), random), channel.link());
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
    return s;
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
      case "share-unavailable" -> throw new PeerUnavailable("not-served", who(grant) + " paused “" + grant.title()
          + "”, or its endpoint isn't available right now.");
      default -> { }
    }
  }

  private void forget(String grantId, PeerSession s) {
    Entry e = byGrant.get(grantId);
    if (e != null && e.session == s) {
      e.session = null;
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
    byGrant.forEach((grantId, e) -> {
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
