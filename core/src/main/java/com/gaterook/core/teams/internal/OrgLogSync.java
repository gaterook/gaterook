package com.gaterook.core.teams.internal;

import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/**
 * Keeps the organizations this home follows in sync (docs/teams.md §11): at sign-in, when the Team Service says a
 * log moved ({@code org.log}), when its channel comes back after a gap, and every 15 minutes while signed in. Each
 * reading verifies what it gets; nothing here trusts the notice itself, which only says when to look.
 */
@Component
public class OrgLogSync implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(OrgLogSync.class);
  private static final long EVERY_MINUTES = 15;

  private final OrgLogs logs;
  private final TeamAccounts accounts;
  private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("org-log-sync").factory());
  private final Set<String> waiting = ConcurrentHashMap.newKeySet();

  public OrgLogSync(OrgLogs logs, TeamAccounts accounts, TeamEvents events) {
    this.logs = logs;
    this.accounts = accounts;
    events.on("org.log", data -> soon(data.path("org").asString("")));
    events.onConnected(this::allSoon);
    worker.scheduleWithFixedDelay(this::all, EVERY_MINUTES, EVERY_MINUTES, TimeUnit.MINUTES);
  }

  @EventListener
  public void onTeamSessionChanged(TeamSessionChanged e) {
    if (e.kind() == TeamSessionChanged.Kind.SIGNED_IN) {
      allSoon();
    }
  }

  /** Reads one organization's log again, off the caller's thread; requests that pile up become one reading. */
  public void soon(String org) {
    if (org.isEmpty() || !waiting.add(org)) {
      return;
    }
    worker.execute(() -> {
      waiting.remove(org);
      if (!accounts.active() || logs.followed(org).isEmpty()) {
        return;
      }
      try {
        logs.sync(org);
      } catch (RuntimeException e) {
        log.debug("The log of {} wasn't read: {}", org, e.toString());
      }
    });
  }

  /** Reads every followed organization's log again, off the caller's thread. */
  public void allSoon() {
    worker.execute(this::all);
  }

  private void all() {
    try {
      logs.syncAll();
    } catch (RuntimeException e) {
      log.debug("The organizations' logs weren't read: {}", e.toString());
    }
  }

  @Override
  public void destroy() {
    worker.shutdownNow();
  }
}
