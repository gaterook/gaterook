package com.gaterook.core.development.internal.tracker.github;

import com.gaterook.core.development.internal.tracker.TrackerException;
import com.gaterook.core.platform.RowMac;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/** Local workflow positions for open GitHub issues. Closed and reopened states come from GitHub. */
@Component
public final class GitHubIssueWorkflow {
  private static final String TABLE = "github_issue_workflow";
  private final JdbcTemplate jdbc;
  private final RowMac mac;

  public GitHubIssueWorkflow(DataSource database, RowMac mac) {
    this.jdbc = new JdbcTemplate(database);
    this.mac = mac;
  }

  String status(String connection, long issue) {
    return jdbc.query("SELECT status, mac FROM github_issue_workflow WHERE connection_id = ? AND issue_id = ?", rs -> {
      if (!rs.next()) return null;
      String status = rs.getString(1);
      if (!mac.verify(TABLE, connection + "/" + issue, 0, mac.fields().put("status", status), rs.getBytes(2))) {
        throw new TrackerException(TrackerException.Kind.INVALID, "The local issue status changed outside GateRook.");
      }
      return status;
    }, connection, issue);
  }

  void set(String connection, long issue, String status) {
    if (!"In progress".equals(status) && !"In Review".equals(status)) {
      jdbc.update("DELETE FROM github_issue_workflow WHERE connection_id = ? AND issue_id = ?", connection, issue);
      return;
    }
    byte[] signature = mac.sign(TABLE, connection + "/" + issue, 0, mac.fields().put("status", status));
    jdbc.update("""
        INSERT INTO github_issue_workflow(connection_id, issue_id, status, mac) VALUES (?, ?, ?, ?)
        ON CONFLICT(connection_id, issue_id) DO UPDATE SET status = excluded.status, mac = excluded.mac
        """, connection, issue, status, signature);
  }
}
