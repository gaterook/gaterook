package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.time.Clock;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import javax.sql.DataSource;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import tools.jackson.databind.node.ObjectNode;

/** Commits each local decision with its signed notification and retries delivery under the original device. */
@Component
public class Revocations implements DisposableBean {
  private static final Logger log = LoggerFactory.getLogger(Revocations.class);
  private final TeamAccounts accounts;
  private final TeamDevices devices;
  private final ShareStore store;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private final JdbcTemplate jdbc;
  private final TeamWrites writes;
  private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("team-statement-delivery").factory());

  public Revocations(TeamAccounts accounts, TeamDevices devices, ShareStore store, Clock clock, DataSource database,
      TeamWrites writes) {
    this.accounts = accounts;
    this.devices = devices;
    this.store = store;
    this.clock = clock;
    this.jdbc = new JdbcTemplate(database);
    this.writes = writes;
    timer.scheduleWithFixedDelay(this::retry, 10, 30, TimeUnit.SECONDS);
  }

  public void offer(TeamShareEntity share, Statements.Statement statement) {
    // An invitation needs the service. Queue only once this device has established a live authenticated session.
    accounts.call("GET", "/v1/orgs", null);
    writes.run(() -> {
      store.save(share);
      enqueue(share.id(), statement);
    });
    try {
      deliverOffer(statement.id(), share.id(), statement.jws());
    } catch (TeamServiceClient.Failure e) {
      if (permanent(e)) throw e;
    }
  }

  /** Persists a new signed offer and its local access changes together; replays the update after a disconnect. */
  public synchronized void replaceOffer(TeamShareEntity share, Statements.Statement statement, Runnable afterStore) {
    // A definitive server refusal leaves the prior assignment in effect. If the outcome is unknown, persist the
    // change with its outbox entry: old grants close locally and the exact same signed statement is safe to replay.
    boolean queued = pending(share.id());
    if (!queued) {
      try {
        accounts.call("PUT", "/v1/shares/" + share.id() + "/offer", TeamsJson.object().put("offer", statement.jws()));
      } catch (TeamServiceClient.Failure failure) {
        if (permanent(failure)) throw failure;
        queued = true;
      }
    }
    boolean needsDelivery = queued;
    writes.run(() -> {
      store.save(share);
      jdbc.update("DELETE FROM team_pending_statement WHERE share_id = ? AND kind = 'OFFER_REJECTED'", share.id());
      afterStore.run();
      if (needsDelivery) {
        jdbc.update("INSERT INTO team_pending_statement(id, device, share_id, kind, statement) VALUES (?, ?, ?, ?, ?)",
            statement.id(), statement.signer(), share.id(), "OFFER_UPDATE", statement.jws());
      }
    });
  }

  public boolean rejected(String share) {
    return Boolean.TRUE.equals(jdbc.queryForObject(
        "SELECT EXISTS(SELECT 1 FROM team_pending_statement WHERE share_id = ? AND kind = 'OFFER_REJECTED')", Boolean.class, share));
  }

  public boolean pending(String share) {
    return Boolean.TRUE.equals(jdbc.queryForObject(
        "SELECT EXISTS(SELECT 1 FROM team_pending_statement WHERE share_id = ? AND kind != 'OFFER_REJECTED')", Boolean.class, share));
  }

  public void tell(TeamShareEntity share, String grantId, String reason) {
    ending(share, grantId, reason, () -> {});
  }

  public void ending(TeamShareEntity share, String grantId, String reason, Runnable end) {
    var key = devices.stored().filter(d -> d.key().id().equals(store.offeredBy(share)));
    writes.run(() -> {
      end.run();
      if (grantId == null) {
        jdbc.update("DELETE FROM team_pending_statement WHERE share_id = ? AND kind IN ('OFFER', 'OFFER_UPDATE', 'OFFER_REJECTED')", share.id());
      }
      // After device removal this home can still enforce a local ending but has no authority to sign as that device.
      if (key.isEmpty()) return;
      ObjectNode body = TeamsJson.object().put("share", share.id()).put("reason", reason);
      if (grantId == null) body.put("grants", "all");
      else body.putArray("grants").add(grantId);
      enqueue(share.id(), Statements.sign(key.get().key(), Statements.Type.REVOCATION, share.orgId(), share.teamId(),
          body, clock.instant(), random));
    });
    if (TransactionSynchronizationManager.isActualTransactionActive()) {
      TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override public void afterCommit() { timer.execute(Revocations.this::retry); }
      });
    } else {
      retry();
    }
  }

  private void enqueue(String share, Statements.Statement s) {
    jdbc.update("INSERT INTO team_pending_statement(id, device, share_id, kind, statement) VALUES (?, ?, ?, ?, ?)",
        s.id(), s.signer(), share, s.type().name(), s.jws());
  }

  private void delivered(String id) {
    jdbc.update("DELETE FROM team_pending_statement WHERE id = ?", id);
  }

  private static boolean permanent(TeamServiceClient.Failure e) {
    return e.status() >= 400 && e.status() < 500 && e.status() != 401 && e.status() != 408 && e.status() != 429;
  }

  private synchronized void deliverOffer(String id, String shareId, String statement) {
    var share = store.share(shareId);
    if (share.isEmpty() || "revoked".equals(share.get().state()) || !clock.instant().isBefore(share.get().expiresAt())) {
      delivered(id);
      return;
    }
    try {
      accounts.call("POST", "/v1/shares", TeamsJson.object().put("offer", statement));
      delivered(id);
    } catch (TeamServiceClient.Failure e) {
      if (permanent(e)) {
        writes.run(() -> {
          store.discardRefusedOffer(shareId);
          delivered(id);
        });
      }
      throw e;
    }
  }

  /** Restores the last offer the directory acknowledges, authenticated by the same originating device. */
  private void rejectedUpdate(String id, String shareId) {
    var listed = accounts.call("GET", "/v1/shares?role=source", null);
    if (listed == null || !listed.isArray()) return;
    for (var entry : listed) {
      if (!shareId.equals(entry.path("id").asString(""))) continue;
      var key = accounts.key();
      var accepted = Statements.verify(entry.path("offer").asString(""), Statements.Type.OFFER,
          d -> key.id().equals(d) ? key.publicKey() : null);
      var body = accepted.payload();
      writes.run(() -> {
        var row = store.share(shareId).orElseThrow();
        if (!key.id().equals(store.offeredBy(row)) || !row.id().equals(body.path("share").asString(""))
            || !row.orgId().equals(accepted.org()) || !java.util.Objects.equals(row.teamId(), accepted.team())
            || !row.env().equals(body.path("env").asString("")) || !row.title().equals(body.path("title").asString(""))
            || row.expiresAt().getEpochSecond() != body.path("expiresAt").asLong()) return;
        var current = ShareAssignments.offer(row);
        var restored = ShareAssignments.of(body);
        if (current == null || restored != null && (!restored.root().equals(current.root())
            || !java.util.Objects.equals(restored.parentGrant(), current.parentGrant()))) return;
        row.offer(accepted.jws());
        row.mode(body.path("mode").asString());
        row.access(body.path("access").asString());
        row.approvals(body.path("approvals").asString());
        row.catalog(null, row.shareVersion() + 1);
        store.save(row);
        jdbc.update("UPDATE team_pending_statement SET kind = 'OFFER_REJECTED' WHERE id = ?", id);
        jdbc.update("DELETE FROM team_pending_statement WHERE share_id = ? AND kind = 'OFFER_UPDATE'", shareId);
      });
      return;
    }
  }

  synchronized void retry() {
    try {
      if (!accounts.active()) return;
      String device = accounts.key().id();
      // A role change and a later edit of the same root must reach the service in revision order.
      var pending = jdbc.queryForList("SELECT p.id, p.share_id, p.kind, p.statement FROM team_pending_statement p "
          + "WHERE p.device = ? AND p.kind != 'OFFER_REJECTED' AND (p.kind != 'OFFER_UPDATE' OR NOT EXISTS "
          + "(SELECT 1 FROM team_pending_statement older WHERE older.device = p.device AND older.share_id = p.share_id "
          + "AND older.kind IN ('OFFER', 'OFFER_UPDATE') AND older.rowid < p.rowid)) ORDER BY p.attempted, p.rowid LIMIT 128", device);
      for (var row : pending) {
        String id = (String) row.get("id");
        String statement = (String) row.get("statement");
        boolean offer = "OFFER".equals(row.get("kind"));
        try {
          jdbc.update("UPDATE team_pending_statement SET attempted = ? WHERE id = ?", clock.millis(), id);
          if ("OFFER_UPDATE".equals(row.get("kind"))) {
            accounts.call("PUT", "/v1/shares/" + row.get("share_id") + "/offer", TeamsJson.object().put("offer", statement));
            delivered(id);
          } else if (offer) {
            deliverOffer(id, (String) row.get("share_id"), statement);
          } else {
            accounts.call("POST", "/v1/revocations", TeamsJson.object().put("revocation", statement));
            delivered(id);
          }
        } catch (TeamServiceClient.Failure e) {
          if ("OFFER_UPDATE".equals(row.get("kind")) && permanent(e)) {
            rejectedUpdate(id, (String) row.get("share_id"));
          }
          if ("REVOCATION".equals(row.get("kind")) && e.status() == 404) delivered(id);
        }
      }
    } catch (RuntimeException e) {
      log.debug("Pending share statements will be retried", e);
    }
  }

  @Override public void destroy() {
    timer.shutdownNow();
  }
}
