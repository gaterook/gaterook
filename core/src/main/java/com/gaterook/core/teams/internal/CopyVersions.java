package com.gaterook.core.teams.internal;

import com.gaterook.core.connections.ConnectionChanged;
import com.gaterook.core.endpoints.EndpointChanged;
import com.gaterook.core.secrets.SecretVersionChanged;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import java.util.Optional;
import java.time.Clock;
import java.time.Duration;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.BiConsumer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionalEventListener;

/**
 * A share follows its endpoint (docs/teams.md §6): a few seconds after the shared endpoint, one of its connections or
 * a secret of one changes, what teammates get is computed again (a copy's package, or the remote catalog), and when it
 * differs from the last version the share's version rises and the Team Service tells its recipients. A copy's
 * recipients get the new package from here, and which of its changes apply at once is the recipient's GateRook's to
 * decide; a recipient of remote access with an open session fetches the new catalog at once.
 *
 * <p>Changes are looked at once committed, again when a change arrives while a look runs, at start, at a sign-in, when
 * a share resumes or changes its settings, and every ten minutes besides (a template's new definition, say, changes
 * no tool of the endpoint). A share is looked at whether or not this home is signed in and whether or not it is
 * paused: its version is right when it serves again, and its recipients hear of it then.
 */
@Component
public class CopyVersions implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(CopyVersions.class);
  /** How long changes gather before a new version: an edit of several fields is one version. */
  private static final Duration SETTLE = Duration.ofSeconds(5);
  private static final Duration EVERY = Duration.ofMinutes(10);

  private final ShareStore store;
  private final CopyPackages packages;
  private final Catalogs catalogs;
  private final Clock clock;
  private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor(Thread.ofVirtual()
      .name("share-versions").factory());
  /** A look is scheduled and hasn't started yet. */
  private boolean scheduled;
  /** A change arrived while a look ran: another look follows it. */
  private boolean again;
  private boolean running;
  /** Who announces a new version of a share: the share, and whether it shares more than before. */
  private volatile BiConsumer<TeamShareEntity, Boolean> announcer = (s, widens) -> { };

  public CopyVersions(ShareStore store, CopyPackages packages, Catalogs catalogs, Clock clock) {
    this.store = store;
    this.packages = packages;
    this.catalogs = catalogs;
    this.clock = clock;
    timer.scheduleWithFixedDelay(this::soon, EVERY.toMinutes(), EVERY.toMinutes(), TimeUnit.MINUTES);
  }

  public void announcer(BiConsumer<TeamShareEntity, Boolean> announcer) {
    this.announcer = announcer;
  }

  @TransactionalEventListener(fallbackExecution = true)
  public void onEndpointChanged(EndpointChanged e) {
    soon();
  }

  @TransactionalEventListener(fallbackExecution = true)
  public void onConnectionChanged(ConnectionChanged e) {
    soon();
  }

  @TransactionalEventListener(fallbackExecution = true)
  public void onSecretVersionChanged(SecretVersionChanged e) {
    soon();
  }

  @EventListener
  public void onTeamSessionChanged(TeamSessionChanged e) {
    soon();
  }

  @EventListener
  public void onReady(ApplicationReadyEvent e) {
    soon();
  }

  /** Looks at every share a few seconds from now; a look that runs meanwhile is followed by another. */
  public synchronized void soon() {
    if (running) {
      again = true;
      return;
    }
    if (!scheduled) {
      scheduled = true;
      timer.schedule(this::run, SETTLE.toMillis(), TimeUnit.MILLISECONDS);
    }
  }

  private void run() {
    synchronized (this) {
      scheduled = false;
      running = true;
      again = false;
    }
    try {
      check();
    } finally {
      synchronized (this) {
        running = false;
        if (again) {
          again = false;
          soon();
        }
      }
    }
  }

  /**
   * The hash of what teammates of {@code s} get at {@code version}: a copy's package content (whatever the version),
   * or the remote catalog, which names its version; {@code null} when the endpoint is gone or offers nothing.
   */
  public String hash(TeamShareEntity s, long version) {
    try {
      return "copy".equals(s.mode()) ? packages.contentHash(s)
          : catalogs.current(s, version).map(Catalogs.Catalog::hash).orElse(null);
    } catch (RuntimeException e) {
      return null;
    }
  }

  /** Every share that still serves, or will again, whose content changed gets a new version. */
  void check() {
    java.util.List<TeamShareEntity> shares;
    try {
      shares = store.shares();
    } catch (RuntimeException e) {
      log.debug("Shares weren't looked at: {}", e.toString());
      return;
    }
    for (TeamShareEntity s : shares) {
      try {
        look(s.id());
      } catch (RuntimeException e) {
        // One share that can't be looked at now (a concurrent change of its row) doesn't hold up the others: the
        // next look takes it.
        log.debug("Share {} wasn't looked at: {}", s.id(), e.toString());
      }
    }
  }

  /** Only return bytes belonging to the published revision, including immediately after an endpoint change. */
  public synchronized Optional<Catalogs.Catalog> published(TeamShareEntity share) {
    TeamShareEntity current = store.share(share.id()).orElse(null);
    if (current == null) return Optional.empty();
    var catalog = catalogs.current(current, current.shareVersion());
    if (catalog.isPresent() && catalog.get().hash().equals(current.catalogHash())) return catalog;
    look(current.id());
    return store.share(share.id()).flatMap(s -> catalogs.current(s, s.shareVersion())
        .filter(c -> c.hash().equals(s.catalogHash())));
  }

  private synchronized void look(String id) {
    TeamShareEntity s = store.share(id).orElse(null);
    if (s == null || "revoked".equals(s.state()) || !clock.instant().isBefore(s.expiresAt())) {
      return;
    }
    // The endpoint is gone or offers nothing: the next session or delivery says so; no version for it.
    String hash = hash(s, s.shareVersion());
    if (hash == null || hash.equals(s.catalogHash())) {
      return;
    }
    boolean first = s.catalogHash() == null;
    // The first look after the share was made only records what it holds: its packages and catalogs are made from
    // it anyway. A remote catalog names its version, so the next one is recorded as it reads at that one.
    long next = first ? s.shareVersion() : s.shareVersion() + 1;
    String recorded = first ? hash : hash(s, next);
    if (recorded == null) return;
    s.catalog(recorded, next);
    TeamShareEntity saved;
    try {
      // Commit against the exact authenticated row used to compute the hash, including its policy.
      saved = store.save(s);
    } catch (OptimisticLockingFailureException changed) {
      soon();
      return;
    }
    if (!first) {
      log.info("Share {} changed: version {}", saved.id(), saved.shareVersion());
      announcer.accept(saved, false);
    }
  }

  @Override
  public void destroy() {
    timer.shutdownNow();
  }
}
