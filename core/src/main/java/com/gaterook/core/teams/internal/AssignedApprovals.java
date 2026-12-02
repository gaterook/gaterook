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

/**
 * Lets in the people an admin's managed share assigns, as soon as their request arrives (the owner's decision of
 * 2026-11-20): the admin's choice is enough, and nobody approves those requests by hand ({@link Shares#approveAssigned}).
 * It runs when the Team Service announces a request, when an organization's history moves, and every 15 seconds for
 * what a missed notice left behind.
 */
@Component
public class AssignedApprovals implements DisposableBean {
  private static final Logger log = LoggerFactory.getLogger(AssignedApprovals.class);
  private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("assigned-approvals").factory());
  private final AtomicBoolean queued = new AtomicBoolean();
  private final Shares shares;

  public AssignedApprovals(Shares shares, TeamEvents events) {
    this.shares = shares;
    events.on("request.created", data -> soon());
    events.onConnected(this::soon);
  }

  @EventListener(ApplicationReadyEvent.class)
  public void start() {
    worker.scheduleWithFixedDelay(this::run, 5, 15, TimeUnit.SECONDS);
  }

  @EventListener(OrgLogs.Changed.class)
  public void historyMoved() {
    soon();
  }

  private void soon() {
    if (queued.compareAndSet(false, true)) {
      worker.execute(() -> {
        queued.set(false);
        run();
      });
    }
  }

  private void run() {
    try {
      int approved = shares.approveAssigned();
      if (approved > 0) log.debug("Approved {} request(s) that an admin's distribution assigns", approved);
    } catch (RuntimeException e) {
      log.debug("Assigned requests weren't read: {}", e.toString());
    }
  }

  @Override
  public void destroy() {
    worker.shutdownNow();
  }
}
