package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.nio.file.Path;
import java.time.Clock;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.sqlite.SQLiteDataSource;

class PeerBudgetsTest {
  @Test
  void limitsSurviveReconnectAndRestartAndExpireAtTheWindowBoundary(@TempDir Path home) {
    SQLiteDataSource database = new SQLiteDataSource();
    database.setUrl("jdbc:sqlite:" + home.resolve("budgets.db"));
    new JdbcTemplate(database).execute("CREATE TABLE team_peer_usage(org_id TEXT, account_key TEXT, bucket_ms INTEGER, "
        + "calls INTEGER, bytes INTEGER, PRIMARY KEY(org_id, account_key, bucket_ms))");
    Clock clock = mock(Clock.class);
    long start = 1_800_000L;
    when(clock.millis()).thenReturn(start);
    var bob = new PeerBudgets.Subject("org", "bob");
    var carol = new PeerBudgets.Subject("org", "carol");
    var first = new PeerBudgets(database, clock);
    assertThat(first.begin(bob, 2, 1)).isTrue();
    assertThat(first.begin(bob, 2, 1)).isFalse();
    first.finish(bob);
    assertThat(first.begin(bob, 2, 1)).isTrue();
    first.finish(bob);
    assertThat(first.output(bob, 9, 10)).isTrue();
    assertThat(first.output(bob, 2, 10)).isFalse();
    assertThat(first.output(bob, 1, 10)).isTrue();
    assertThat(first.begin(carol, 2, 1)).isTrue();
    var restarted = new PeerBudgets(database, clock);
    when(clock.millis()).thenReturn(start + 59_999);
    assertThat(restarted.begin(bob, 2, 1)).isFalse();
    when(clock.millis()).thenReturn(start + 60_000);
    assertThat(restarted.begin(bob, 2, 1)).isTrue();
    when(clock.millis()).thenReturn(start + 3_599_999);
    assertThat(restarted.hasOutput(bob, 10)).isFalse();
    assertThat(restarted.output(bob, 1, 10)).isFalse();
    when(clock.millis()).thenReturn(start + 3_600_000);
    assertThat(restarted.hasOutput(bob, 10)).isTrue();
    assertThat(restarted.output(bob, 10, 10)).isTrue();
  }
}
