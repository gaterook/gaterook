package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.ConnectionView;
import com.gaterook.core.development.Trackers;
import java.util.ArrayList;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.ApplicationListener;
import org.springframework.stereotype.Component;

/**
 * Reads issue types and assignable users for every project of every connected tracker once the core is up, so the
 * New ticket form can take them from {@link TicketFieldCache} instead of asking when a project is chosen.
 */
@Component
class TicketFieldWarmup implements ApplicationListener<ApplicationReadyEvent> {

  private static final Logger log = LoggerFactory.getLogger(TicketFieldWarmup.class);

  private final Trackers trackers;

  TicketFieldWarmup(Trackers trackers) {
    this.trackers = trackers;
  }

  @Override
  public void onApplicationEvent(ApplicationReadyEvent event) {
    Thread.ofVirtual().name("ticket-fields").start(this::warm);
  }

  private void warm() {
    List<ConnectionView> connections;
    try {
      connections = trackers.connections();
    } catch (RuntimeException e) {
      log.warn("Ticket fields were not cached: {}", e.getClass().getSimpleName());
      return;
    }
    for (ConnectionView connection : connections) {
      if (!"connected".equals(connection.state())) {
        continue;
      }
      if (Thread.currentThread().isInterrupted()) {
        return;
      }
      warm(connection.id());
    }
  }

  private void warm(String connectionId) {
    List<Trackers.ScopeView> scopes;
    try {
      scopes = trackers.scopes(connectionId);
    } catch (RuntimeException e) {
      log.warn("Projects were not listed for ticket fields ({}): {}", connectionId, e.getClass().getSimpleName());
      return;
    }
    List<Thread> workers = new ArrayList<>();
    for (Trackers.ScopeView scope : scopes) {
      workers.add(Thread.ofVirtual().name("ticket-fields").start(() -> {
        try {
          trackers.createFields(connectionId, scope.key());
        } catch (RuntimeException e) {
          log.warn("Ticket fields were not cached ({}, {}): {}", connectionId, scope.key(),
              e.getClass().getSimpleName());
        }
      }));
    }
    for (Thread worker : workers) {
      try {
        worker.join();
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        return;
      }
    }
  }
}
