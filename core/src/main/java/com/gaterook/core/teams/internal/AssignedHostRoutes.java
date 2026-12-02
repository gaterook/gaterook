package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.Shares;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/** Reconciles each local route with the verified roster and the host's accepted, leased copy after a restart. */
@Component
public class AssignedHostRoutes implements DisposableBean {
  private static final Logger log = LoggerFactory.getLogger(AssignedHostRoutes.class);
  private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("assigned-host-routes").factory());
  private final AtomicBoolean queued = new AtomicBoolean();
  private final ShareStore store;
  private final TeamAccounts accounts;
  private final ReceivedCopies copies;
  private final ReceivedGrants grants;
  private final Shares shares;
  private final AssignedAuthorities authorities;
  private final CopyStore storage;
  private final HostArchives archives;

  public AssignedHostRoutes(ShareStore store, TeamAccounts accounts, ReceivedCopies copies, ReceivedGrants grants,
      Shares shares, AssignedAuthorities authorities, CopyStore storage, HostArchives archives) {
    this.authorities = authorities;
    this.storage = storage;
    this.archives = archives;
    this.store = store;
    this.accounts = accounts;
    this.copies = copies;
    this.grants = grants;
    this.shares = shares;
  }

  @EventListener(ApplicationReadyEvent.class)
  public void start() {
    worker.scheduleWithFixedDelay(this::reconcile, 3, 30, TimeUnit.SECONDS);
  }

  @EventListener(OrgLogs.Changed.class)
  public void membershipChanged() {
    if (queued.compareAndSet(false, true)) worker.execute(() -> {
      queued.set(false);
      reconcile();
    });
  }

  private void reconcile() {
    try {
      if (!accounts.mayServe()) return;
      for (var row : store.shares()) {
        try {
          if ("active".equals(row.state()) && ShareAssignments.offer(row) != null) shares.reconcileAudience(row.id());
        } catch (RuntimeException e) {
          log.debug("Share {} is waiting to refresh its audience: {}", row.id(), e.getClass().getSimpleName());
        }
      }
      for (var grant : store.grants("recipient")) {
        try {
          if (!"live".equals(grant.state()) || !"copy".equals(grant.mode())) continue;
          var plan = ShareAssignments.grant(grant);
          if (plan == null || !grants.sourced(grant)) continue;
          var state = copies.state(grant).filter(c -> c.applied() != null && !c.suspended() && c.endpoint() != null);
          if (state.isEmpty()) continue;
          var targets = authorities.targets(grant);
          if (!targets.isEmpty() && state.get().applied() == state.get().version()) {
            var owner = authorities.origin(grant).or(() -> authorities.receiving(grant)).orElseThrow();
            byte[] bytes = storage.open(storage.copy(grant.id()).orElseThrow());
            try {
              archives.forward(new HostArchives.Context(grant.orgId(), CopyLeases.team(grant), owner.root(),
                  owner.ownerDevice(), owner.ownerKey(), owner.env(), owner.expiresAt()), state.get().version(),
                  CopyPackages.content(bytes));
            } finally { java.util.Arrays.fill(bytes, (byte) 0); }
            for (String target : targets) shares.offerAssignedHost(grant, target);
          }
          shares.publishAssignedRoute(state.get().endpoint(), grant.orgId(), plan.root(), grant.id(),
              plan.toJson(), grant.expiresAt());
        } catch (RuntimeException e) {
          log.debug("Assigned host for grant {} is waiting: {}", grant.id(), e.getClass().getSimpleName());
        }
      }
    } catch (RuntimeException e) {
      log.debug("Host routes will be checked again when this computer is available", e);
    }
  }

  @Override
  public void destroy() {
    worker.shutdownNow();
  }
}
