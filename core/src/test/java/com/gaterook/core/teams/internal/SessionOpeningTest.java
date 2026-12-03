package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import org.junit.jupiter.api.Test;

/** Catalog probes and other peer requests with a single deadline reserve time for their reply. */
class SessionOpeningTest {

  @Test
  void aRequestWithOneDeadlineReservesTimeForTheReply() {
    assertThat(RemoteSessions.openingWait(Duration.ofSeconds(60))).isEqualTo(Duration.ofSeconds(12));
    assertThat(RemoteSessions.openingWait(Duration.ofSeconds(30))).isEqualTo(Duration.ofSeconds(12));
    assertThat(RemoteSessions.openingWait(Duration.ofSeconds(10))).isEqualTo(Duration.ofSeconds(7));
    // A short call keeps half of its time.
    assertThat(RemoteSessions.openingWait(Duration.ofSeconds(5))).isEqualTo(Duration.ofMillis(2500));
    assertThat(RemoteSessions.openingWait(Duration.ofSeconds(2))).isEqualTo(Duration.ofSeconds(1));
  }

  @Test
  void callsQueuedBehindAnOpeningOutwaitIt() {
    // A call queued for a place on the share waits longer than an opening may take, so it hears how the opening went.
    for (int s : new int[] {5, 10, 20, 30, 60, 120}) {
      Duration timeout = Duration.ofSeconds(s);
      assertThat(com.gaterook.core.invocation.ToolGuard.queueWait(timeout)).as("%s s", s)
          .isGreaterThan(RemoteSessions.openingWait(timeout));
    }
  }
}
