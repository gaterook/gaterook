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

  public boolean pending(String share) {
    return Boolean.TRUE.equals(jdbc.queryForObject(
        "SELECT EXISTS(SELECT 1 FROM team_pending_statement WHERE share_id = ?)", Boolean.class, share));
  }

  public void tell(TeamShareEntity share, String grantId, String reason) {
    ending(share, grantId, reason, () -> {});
  }

  public void ending(TeamShareEntity share, String grantId, String reason, Runnable end) {
    var key = devices.stored().filter(d -> d.key().id().equals(store.offeredBy(share)));
    writes.run(() -> {
      end.run();
      if (grantId == null) {
        jdbc.update("DELETE FROM team_pending_statement WHERE share_id = ? AND kind = 'OFFER'", share.id());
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

  private synchronized void retry() {
    try {
      if (!accounts.active()) return;
      String device = accounts.key().id();
      var pending = jdbc.queryForList("SELECT id, share_id, kind, statement FROM team_pending_statement "
          + "WHERE device = ? ORDER BY attempted, rowid LIMIT 128", device);
      for (var row : pending) {
        String id = (String) row.get("id");
        String statement = (String) row.get("statement");
        boolean offer = "OFFER".equals(row.get("kind"));
        try {
          jdbc.update("UPDATE team_pending_statement SET attempted = ? WHERE id = ?", clock.millis(), id);
          if (offer) {
            deliverOffer(id, (String) row.get("share_id"), statement);
          } else {
            accounts.call("POST", "/v1/revocations", TeamsJson.object().put("revocation", statement));
            delivered(id);
          }
        } catch (TeamServiceClient.Failure e) {
          if (!offer && e.status() == 404) delivered(id);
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
