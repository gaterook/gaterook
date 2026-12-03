package com.gaterook.core.teams.internal;

import java.time.Clock;
import java.util.HashMap;
import java.util.Map;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/** Host-side rolling allowances, shared across the recipient's grants and channels in an organization. */
@Component
class PeerBudgets {
  record Subject(String org, String account) {}
  private final JdbcTemplate jdbc;
  private final Clock clock;
  private final Map<Subject, Integer> running = new HashMap<>();
  private long lastPruned;

  PeerBudgets(javax.sql.DataSource database, Clock clock) {
    this.jdbc = new JdbcTemplate(database);
    this.clock = clock;
  }

  synchronized boolean begin(Subject subject, int perMinute, int simultaneous) {
    int busy = running.getOrDefault(subject, 0);
    if (busy >= simultaneous || !charge(subject, 1, 0, perMinute, 60_000)) return false;
    running.put(subject, busy + 1);
    return true;
  }

  synchronized void finish(Subject subject) {
    running.computeIfPresent(subject, (key, count) -> count == 1 ? null : count - 1);
  }

  boolean hasOutput(Subject subject, long limit) {
    Long used = jdbc.queryForObject("SELECT COALESCE(SUM(bytes), 0) FROM team_peer_usage "
        + "WHERE org_id = ? AND account_key = ? AND bucket_ms > ?", Long.class, subject.org(), subject.account(),
        clock.millis() - 3_600_000);
    return used != null && used < limit;
  }

  synchronized boolean output(Subject subject, int bytes, long limit) {
    return charge(subject, 0, bytes, limit, 3_600_000);
  }

  private boolean charge(Subject subject, int calls, int bytes, long limit, int period) {
    long now = clock.millis();
    if (now - lastPruned >= 60_000) {
      jdbc.update("DELETE FROM team_peer_usage WHERE bucket_ms <= ?", now - 3_600_000);
      lastPruned = now;
    }
    String quantity = calls == 0 ? "bytes" : "calls";
    return jdbc.update("INSERT INTO team_peer_usage(org_id, account_key, bucket_ms, calls, bytes) "
        + "SELECT ?, ?, ?, ?, ? WHERE (SELECT COALESCE(SUM(" + quantity + "), 0) FROM team_peer_usage "
        + "WHERE org_id = ? AND account_key = ? AND bucket_ms > ?) <= ? "
        + "ON CONFLICT(org_id, account_key, bucket_ms) DO UPDATE SET calls = calls + excluded.calls, "
        + "bytes = bytes + excluded.bytes", subject.org(), subject.account(), now, calls, bytes, subject.org(),
        subject.account(), now - period, limit - calls - bytes) == 1;
  }
}
