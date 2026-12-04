package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.TeamsJson;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.time.Clock;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.sqlite.SQLiteDataSource;

class RevocationsTest {
  @Test
  void aRestartDeliversTheSameSignedEndingAfterAnUnansweredRequest(@TempDir Path home) {
    SQLiteDataSource database = new SQLiteDataSource();
    database.setUrl("jdbc:sqlite:" + home.resolve("delivery.db"));
    var sql = new JdbcTemplate(database);
    sql.execute("CREATE TABLE team_pending_statement(id TEXT PRIMARY KEY, device TEXT, share_id TEXT, kind TEXT, "
        + "statement TEXT, attempted INTEGER DEFAULT 0)");
    sql.execute("CREATE TABLE decisions(ended INTEGER)");
    var key = DeviceKey.generate(new SecureRandom());
    var accounts = mock(TeamAccounts.class);
    when(accounts.active()).thenReturn(true);
    when(accounts.key()).thenReturn(key);
    var devices = mock(TeamDevices.class);
    when(devices.stored()).thenReturn(Optional.of(new TeamDevices.Stored(key, "account", "Person")));
    var store = mock(ShareStore.class);
    var share = mock(TeamShareEntity.class);
    when(share.id()).thenReturn("sh_source0000000000000001");
    when(share.orgId()).thenReturn("og_source0000000000000001");
    when(store.offeredBy(share)).thenReturn(key.id());
    var writes = new TeamWrites(new DataSourceTransactionManager(database));
    var first = new Revocations(accounts, devices, store, Clock.systemUTC(), database, writes);
    String signed;
    try {
      when(accounts.call(eq("POST"), eq("/v1/revocations"), any()))
          .thenThrow(new TeamServiceClient.Failure(503, "unavailable", "Unavailable", "Offline"));
      first.ending(share, null, "source-revoked", () -> sql.update("INSERT INTO decisions VALUES (1)"));
      assertThat(sql.queryForObject("SELECT ended FROM decisions", Integer.class)).isOne();
      signed = sql.queryForObject("SELECT statement FROM team_pending_statement", String.class);
      assertThat(first.pending(share.id())).isTrue();
    } finally {
      first.destroy();
    }
    var restarted = new Revocations(accounts, devices, store, Clock.systemUTC(), database, writes);
    try {
      org.mockito.Mockito.doReturn(TeamsJson.object()).when(accounts)
          .call("POST", "/v1/revocations", TeamsJson.object().put("revocation", signed));
      restarted.retry();
      assertThat(restarted.pending(share.id())).isFalse();
      assertThat(sql.queryForObject("SELECT count(*) FROM decisions", Integer.class)).isOne();
    } finally {
      restarted.destroy();
    }
  }
}
