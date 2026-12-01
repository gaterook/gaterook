package com.gaterook.core.platform;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.List;

/** Removes team authority and copied credentials from SQLite snapshots, including pre-upgrade schemas. */
public final class TeamBackup {
  private TeamBackup() {}

  /**
   * The tables that hold this home as a team device (docs/teams.md §4): its device key, its sign-in, what it shares,
   * what it asked for and was granted with the catalogs of those grants, and the organizations it follows. A
   * restored home is a new device, so none of them comes back; the pins of other people's devices stay, since a
   * device that was revoked must stay revoked.
   */
  private static final List<String> TEAM_DEVICE_TABLES = List.of("team_pending_statement", "team_peer_usage",
      "team_proxy", "team_copy", "team_catalog", "team_request",
      "team_grant", "team_share", "team_org", "team_org_entry", "team_account", "team_device");

  /**
   * The connection type of a share received from a teammate (docs/teams.md §7): such a connection is nothing without
   * its grant, which a restored home doesn't have, so it leaves with the grant, and with it its place on endpoints.
   */
  private static final String PEER_ENDPOINT = "peer-endpoint";

  public static void removeTeamDevice(Connection c) throws SQLException {
    java.util.Set<String> existing = new java.util.HashSet<>();
    try (Statement s = c.createStatement(); var rows = s.executeQuery("SELECT name FROM sqlite_schema WHERE type='table'")) {
      while (rows.next()) existing.add(rows.getString(1));
    }
    if (!existing.contains("team_device")) return;
    if (existing.contains("setting")) update(c, "DELETE FROM setting WHERE key = ?", "teams.invite-roles");
    for (String table : TEAM_DEVICE_TABLES) {
      if (existing.contains(table)) update(c, "DELETE FROM " + table);
    }
    if (!existing.contains("team_request")) return;
    String shared = "(SELECT id FROM connection WHERE type = ?)";
    update(c, "DELETE FROM endpoint_tool WHERE connection_id IN " + shared, PEER_ENDPOINT);
    update(c, "DELETE FROM endpoint_connection WHERE connection_id IN " + shared, PEER_ENDPOINT);
    update(c, "DELETE FROM connection WHERE type = ?", PEER_ENDPOINT);
    // A teammate's copy (docs/teams.md §8): its connections, their secrets and templates are the source's, and a
    // backup never holds them; its endpoint stays, empty.
    if (!existing.contains("team_copy")) return;
    String copies = "(SELECT id FROM connection WHERE json_extract(metadata, '$." + COPY_MARKER + "') IS NOT NULL)";
    update(c, "DELETE FROM endpoint_tool WHERE connection_id IN " + copies);
    update(c, "DELETE FROM endpoint_connection WHERE connection_id IN " + copies);
    update(c, "DELETE FROM template_version WHERE template_id IN (SELECT id FROM template WHERE connection_id IN "
        + copies + ")");
    update(c, "DELETE FROM template WHERE connection_id IN " + copies);
    String secrets = "(SELECT id FROM secret WHERE owner_kind = 'connection' AND owner_id IN " + copies + ")";
    update(c, "DELETE FROM secret_lease WHERE secret_id IN " + secrets);
    update(c, "DELETE FROM secret_version WHERE secret_id IN " + secrets);
    update(c, "DELETE FROM secret WHERE owner_kind = 'connection' AND owner_id IN " + copies);
    update(c, "DELETE FROM connection WHERE json_extract(metadata, '$." + COPY_MARKER + "') IS NOT NULL");
  }

  /** The metadata member of a connection a teammate's copy brought ({@code TeamCopies.KEY}). */
  private static final String COPY_MARKER = "teamCopy";

  /**
   * Takes this home's team device out of a snapshot that is about to become a backup: the backup never holds the
   * device key or the team sign-in, even sealed. The file is rewritten so that no deleted row stays in a free page.
   */
  public static void write(Connection source, Path target) throws IOException, SQLException {
    Path absolute = target.toAbsolutePath();
    Path staging = Files.createTempFile(absolute.getParent(), ".gateway-snapshot-", ".tmp");
    // SQLite owns the unnamed working database and removes it on close. Only sanitized pages reach the destination
    // directory, including if the process stops before publishing the final file.
    try (var working = org.sqlite.JDBC.createConnection("jdbc:sqlite:", new java.util.Properties())) {
      GatewayPaths.ownerOnlyFile(staging);
      String file = null;
      try (Statement sql = source.createStatement(); var databases = sql.executeQuery("PRAGMA database_list")) {
        while (databases.next()) {
          if ("main".equals(databases.getString("name"))) file = databases.getString("file");
        }
      }
      if (file == null) throw new SQLException("The source has no main database");
      if (file.isEmpty()) {
        working.deserialize("main", source.unwrap(org.sqlite.SQLiteConnection.class).serialize("main"));
      } else {
        // All pages in one step under one read transaction: a step of 100 pages starts over whenever a call writes
        // between steps, so a large, busy database never finished. WAL lets writers go on meanwhile.
        int result = working.getDatabase().restore("main", file, null, 100, 3, -1);
        if (result != org.sqlite.SQLiteErrorCode.SQLITE_OK.code) {
          throw org.sqlite.core.DB.newSQLException(result, "Cannot snapshot the live database");
        }
      }
      try (Statement sql = working.createStatement()) {
        sql.execute("PRAGMA trusted_schema=OFF");
        sql.execute("PRAGMA secure_delete=ON");
        // Off on a bare connection: the deletes must also clear what refers to a removed connection (an approval's
        // connection_id), or the restore's foreign_key_check refuses the backup.
        sql.execute("PRAGMA foreign_keys=ON");
        working.setAutoCommit(false);
        removeTeamDevice(working);
        working.commit();
        working.setAutoCommit(true);
        sql.execute("VACUUM INTO '" + staging.toString().replace("'", "''") + "'");
      }
      Files.move(staging, absolute);
    } finally {
      Files.deleteIfExists(staging);
    }
  }

  private static void update(Connection c, String sql, Object... values) throws SQLException {
    try (PreparedStatement s = c.prepareStatement(sql)) {
      for (int i = 0; i < values.length; i++) s.setObject(i + 1, values[i]);
      s.executeUpdate();
    }
  }
}
