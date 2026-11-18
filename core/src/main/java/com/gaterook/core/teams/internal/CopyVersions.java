package com.gaterook.core.teams.internal;

import com.gaterook.core.connections.ConnectionChanged;
import com.gaterook.core.endpoints.EndpointChanged;
import com.gaterook.core.secrets.SecretVersionChanged;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import java.time.Clock;
import java.time.Duration;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.BiConsumer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/**
 * A copy follows its endpoint (docs/teams.md §6): a few seconds after the shared endpoint, one of its connections or a
 * secret of one changes, what a teammate's package would hold is computed again, and when it differs from the last
 * version the share's version rises: the Team Service tells its recipients, and each gets the new package from here.
 * Which of the changes apply at once and which wait for the recipient's review is the recipient's GateRook's to
 * decide.
 */
@Component
public class CopyVersions implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(CopyVersions.class);
  /** How long changes gather before a new version: an edit of several fields is one version. */
  private static final Duration SETTLE = Duration.ofSeconds(5);

  private final ShareStore store;
  private final CopyPackages packages;
  private final TeamAccounts accounts;
  private final Clock clock;
  private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor(Thread.ofVirtual()
      .name("copy-versions").factory());
  private ScheduledFuture<?> pending;
  /** Who announces a new version of a share: the share, and whether it shares more than before. */
  private volatile BiConsumer<TeamShareEntity, Boolean> announcer = (s, widens) -> { };

  public CopyVersions(ShareStore store, CopyPackages packages, TeamAccounts accounts, Clock clock) {
    this.store = store;
    this.packages = packages;
    this.accounts = accounts;
    this.clock = clock;
  }

  public void announcer(BiConsumer<TeamShareEntity, Boolean> announcer) {
    this.announcer = announcer;
  }

  @EventListener
  public void onEndpointChanged(EndpointChanged e) {
    soon();
  }

  @EventListener
  public void onConnectionChanged(ConnectionChanged e) {
    soon();
  }

  @EventListener
  public void onSecretVersionChanged(SecretVersionChanged e) {
    soon();
  }

  private synchronized void soon() {
    if (pending != null && !pending.isDone()) {
      return;
    }
    pending = timer.schedule(this::check, SETTLE.toMillis(), TimeUnit.MILLISECONDS);
  }

  /** Every active copy share whose content changed gets a new version. */
  void check() {
    try {
      if (!accounts.active()) {
        return;
      }
      for (TeamShareEntity s : store.shares()) {
        if (!"copy".equals(s.mode()) || !"active".equals(s.state()) || !clock.instant().isBefore(s.expiresAt())) {
          continue;
        }
        String hash;
        try {
          hash = packages.contentHash(s);
        } catch (RuntimeException e) {
          // The endpoint is gone or offers nothing: the grants' next delivery says so; no version for it.
          continue;
        }
        if (hash.equals(s.catalogHash())) {
          continue;
        }
        TeamShareEntity fresh = store.share(s.id()).orElse(null);
        if (fresh == null) {
          continue;
        }
        boolean first = fresh.catalogHash() == null;
        // The first look after the share was made only records what it holds: its packages are made from it anyway.
        fresh.catalog(hash, first ? fresh.shareVersion() : fresh.shareVersion() + 1);
        TeamShareEntity saved = store.save(fresh);
        if (!first) {
          log.info("Copy share {} changed: version {}", saved.id(), saved.shareVersion());
          announcer.accept(saved, false);
        }
      }
    } catch (RuntimeException e) {
      log.debug("Copy shares weren't looked at: {}", e.toString());
    }
  }

  @Override
  public void destroy() {
    timer.shutdownNow();
  }
}
