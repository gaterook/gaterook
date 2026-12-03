package com.gaterook.core.platform;

import static org.assertj.core.api.Assertions.assertThat;

import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Database snapshots without this home's team device and what teammates shared with it (docs/teams.md §4). */
class TeamBackupTest {

  @TempDir Path dir;

  /**
   * An approval keeps the id of the connection it was asked for. A snapshot that drops a teammate's share or copy
   * must drop that reference too: the restore refuses a full backup with broken references.
   */
  @Test
  void aSnapshotWithoutTheTeammatesConnectionsHasNoBrokenReferences() throws Exception {
    String url = "jdbc:sqlite:" + dir.resolve("gateway.db");
    Flyway.configure().dataSource(url, null, null).locations("classpath:db/migration").load().migrate();
    try (Connection c = DriverManager.getConnection(url); Statement s = c.createStatement()) {
      s.execute("PRAGMA foreign_keys=ON");
      s.execute("INSERT INTO connector_type (id, kind, impl_version, manifest, manifest_sha256, enabled, updated_at, "
          + "version) VALUES ('peer-endpoint', 'BUILT_IN', '1', '{}', 'x', 1, 1, 1), "
          + "('postgresql', 'BUILT_IN', '1', '{}', 'x', 1, 1, 1)");
      s.execute("INSERT INTO connection (id, name, type, env, config, metadata, created_at, updated_at, version) "
          + "VALUES ('cn_peer', 'alice-orders', 'peer-endpoint', 'dev', '{}', NULL, 1, 1, 1), "
          + "('cn_copy', 'bob-billing', 'postgresql', 'dev', '{}', '{\"teamCopy\":{}}', 1, 1, 1)");
      for (String connection : List.of("cn_peer", "cn_copy")) {
        s.execute("INSERT INTO approval (id, call_id, endpoint_slug, connection_id, connection_name, tool, tool_key, "
            + "env, principal_kind, principal_id, call_canonical, digest, action, action_sha256, rule_id, "
            + "comment_policy, status, expires_at, created_at, version) VALUES ('ap_" + connection + "', 'tc_1', "
            + "'dev', '" + connection + "', '" + connection + "', 'sql_execute', 'sql_execute', 'dev', 'LOCAL_TOKEN', "
            + "'tk_1', '{}', 'd', '{}', 'a', 'r', 'optional', 'completed', 1, 1, 1)");
      }
    }

    Path backup = dir.resolve("backup.db");
    try (Connection c = DriverManager.getConnection(url)) {
      TeamBackup.write(c, backup);
    }

    try (Connection c = DriverManager.getConnection("jdbc:sqlite:" + backup)) {
      assertThat(rows(c, "PRAGMA foreign_key_check")).as("broken references").isEmpty();
      assertThat(rows(c, "SELECT id FROM connection")).isEmpty();
      assertThat(rows(c, "SELECT id || ' ' || coalesce(connection_id, '-') || ' ' || connection_name FROM approval "
          + "ORDER BY id")).containsExactly("ap_cn_copy - cn_copy", "ap_cn_peer - cn_peer");
    }
  }

  private static List<String> rows(Connection c, String sql) throws SQLException {
    List<String> rows = new ArrayList<>();
    try (Statement s = c.createStatement(); ResultSet r = s.executeQuery(sql)) {
      while (r.next()) {
        rows.add(r.getString(1));
      }
    }
    return rows;
  }
}
