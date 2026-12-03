package com.gaterook.core.platform.db;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/**
 * V110 adds {@code tracker} to the owners of a secret. SQLite can't change a CHECK in place, so the three tables are
 * rebuilt; secret_version and secret_lease cascade from secret, so a careless DROP TABLE secret would delete every
 * stored value. Every row, byte and signature must come through unchanged.
 */
class TrackerSecretOwnerMigrationTest {

  @TempDir
  Path dir;

  private JdbcTemplate migratedUpTo109() {
    String url = "jdbc:sqlite:" + dir.resolve("gateway.db");
    Flyway.configure().dataSource(url, null, null).locations("classpath:db/migration").target("109").load().migrate();
    return new JdbcTemplate(new DriverManagerDataSource(url));
  }

  private void migrateToLatest() {
    String url = "jdbc:sqlite:" + dir.resolve("gateway.db");
    Flyway.configure().dataSource(url, null, null).locations("classpath:db/migration").load().migrate();
  }

  @Test
  void everySecretVersionAndLeaseSurvivesWithItsBytesAndMacs() {
    JdbcTemplate jdbc = migratedUpTo109();
    jdbc.update("insert into external_store (id, kind, name, config, state, created_at, version) "
        + "values ('store-1', 'vault', 'vault-a', '{}', 'ok', 1, 0)");
    jdbc.update("insert into secret (id, name, kind, owner_kind, owner_id, field, store_id, current_version, "
        + "created_at, version, mac) values ('s1', 'dev-db/password', 'local', 'connection', 'c1', '/p', null, 2, 10, "
        + "4, X'A1B2C3')");
    jdbc.update("insert into secret (id, name, kind, owner_kind, owner_id, field, store_id, created_at, version, mac) "
        + "values ('s2', 'dyn/login', 'dynamic', 'mcp-server', 'm1', '/oauth', 'store-1', 11, 1, X'D4E5F6')");
    jdbc.update("insert into secret_version (id, secret_id, secret_version, state, ciphertext, wrapped_dek, key_id, "
        + "enc_format, created_at, unconfirmed_at) values ('v1', 's1', 1, 'previous', X'0102', X'0A0B', 7, 1, 10, 55)");
    jdbc.update("insert into secret_version (id, secret_id, secret_version, state, ciphertext, wrapped_dek, key_id, "
        + "enc_format, created_at) values ('v2', 's1', 2, 'current', X'0304', X'0C0D', 7, 1, 12)");
    jdbc.update("insert into secret_lease (lease_id, store_id, secret_id, issued_at, expires_at) "
        + "values ('lease-1', 'store-1', 's2', 20, 30)");
    List<Map<String, Object>> secrets = jdbc.queryForList("select * from secret order by id");
    List<Map<String, Object>> versions = jdbc.queryForList("select * from secret_version order by id");
    List<Map<String, Object>> leases = jdbc.queryForList("select * from secret_lease order by lease_id");

    migrateToLatest();

    assertSameRows(secrets, jdbc.queryForList("select * from secret order by id"));
    assertSameRows(versions, jdbc.queryForList("select * from secret_version order by id"));
    assertSameRows(leases, jdbc.queryForList("select * from secret_lease order by lease_id"));
    assertThat(jdbc.queryForList("pragma foreign_key_check")).isEmpty();
  }

  @Test
  void aTrackerCanOwnASecretAndTheOtherConstraintsStillHold() {
    JdbcTemplate jdbc = migratedUpTo109();
    jdbc.update("insert into secret (id, name, kind, owner_kind, owner_id, field, created_at, version) "
        + "values ('s1', 'dev-db/password', 'local', 'connection', 'c1', '/p', 10, 0)");
    assertThatThrownBy(() -> jdbc.update("insert into secret (id, name, kind, owner_kind, owner_id, field, "
        + "created_at, version) values ('t0', 'tracker/a/token', 'local', 'tracker', 'tk_1', 'token', 1, 0)"))
        .as("not before V110").isInstanceOf(DataAccessException.class);

    migrateToLatest();

    assertThat(jdbc.update("insert into secret (id, name, kind, owner_kind, owner_id, field, created_at, version) "
        + "values ('t1', 'tracker/a/token', 'local', 'tracker', 'tk_1', 'token', 1, 0)")).isEqualTo(1);
    // UNIQUE (owner_kind, owner_id, field) and UNIQUE (name) are rebuilt with the table.
    assertThatThrownBy(() -> jdbc.update("insert into secret (id, name, kind, owner_kind, owner_id, field, "
        + "created_at, version) values ('t2', 'tracker/b/token', 'local', 'tracker', 'tk_1', 'token', 1, 0)"))
        .isInstanceOf(DataAccessException.class);
    assertThatThrownBy(() -> jdbc.update("insert into secret (id, name, kind, owner_kind, owner_id, field, "
        + "created_at, version) values ('t3', 'tracker/a/token', 'local', 'tracker', 'tk_2', 'token', 1, 0)"))
        .isInstanceOf(DataAccessException.class);
    assertThatThrownBy(() -> jdbc.update("insert into secret (id, name, kind, owner_kind, owner_id, field, "
        + "created_at, version) values ('t4', 'x', 'local', 'bogus', 'tk_3', 'token', 1, 0)"))
        .isInstanceOf(DataAccessException.class);
  }

  @Test
  void childRowsStillCascadeAndTheRewrapIndexAndVersionConstraintsSurvive() {
    JdbcTemplate jdbc = migratedUpTo109();
    migrateToLatest();
    jdbc.update("insert into secret (id, name, kind, owner_kind, owner_id, field, created_at, version) "
        + "values ('t1', 'tracker/a/token', 'local', 'tracker', 'tk_1', 'token', 1, 0)");
    jdbc.update("insert into secret_version (id, secret_id, secret_version, state, ciphertext, wrapped_dek, key_id, "
        + "enc_format, created_at) values ('v1', 't1', 1, 'current', X'01', X'02', 1, 1, 1)");
    assertThatThrownBy(() -> jdbc.update("insert into secret_version (id, secret_id, secret_version, state, "
        + "enc_format, created_at) values ('v2', 't1', 1, 'current', 1, 1)"))
        .as("UNIQUE (secret_id, secret_version)").isInstanceOf(DataAccessException.class);
    assertThatThrownBy(() -> jdbc.update("insert into secret_version (id, secret_id, secret_version, state, "
        + "enc_format, created_at) values ('v3', 't1', 2, 'unknown', 1, 1)"))
        .as("CHECK on state").isInstanceOf(DataAccessException.class);
    assertThat(jdbc.queryForList("select sql from sqlite_master where type = 'index' and name = 'secret_version_key'",
        String.class)).singleElement().asString().contains("WHERE wrapped_dek IS NOT NULL");
    assertThat(jdbc.queryForList("select name from pragma_table_info('secret_version')", String.class))
        .contains("unconfirmed_at");
    assertThat(jdbc.queryForList("select name from pragma_table_info('secret')", String.class)).contains("mac");

    // The core enforces foreign keys: deleting the secret takes its versions with it, as before (one connection,
    // because the pragma belongs to it).
    jdbc.execute((java.sql.Connection c) -> {
      try (java.sql.Statement st = c.createStatement()) {
        st.execute("pragma foreign_keys = on");
        st.executeUpdate("delete from secret where id = 't1'");
      }
      return null;
    });
    assertThat(jdbc.queryForObject("select count(*) from secret_version", Integer.class)).isZero();
  }

  private static void assertSameRows(List<Map<String, Object>> before, List<Map<String, Object>> after) {
    assertThat(after).hasSameSizeAs(before);
    for (int i = 0; i < before.size(); i++) {
      Map<String, Object> b = before.get(i);
      Map<String, Object> a = after.get(i);
      assertThat(a.keySet()).containsExactlyInAnyOrderElementsOf(b.keySet());
      b.forEach((column, value) -> {
        if (value instanceof byte[] bytes) {
          assertThat((byte[]) a.get(column)).as(column).containsExactly(bytes);
        } else {
          assertThat(a.get(column)).as(column).isEqualTo(value);
        }
      });
    }
  }
}
