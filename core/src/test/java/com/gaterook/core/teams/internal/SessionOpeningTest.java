package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import org.junit.jupiter.api.Test;

/**
 * How long a call waits for a session with a teammate's computer to open (docs/teams.md §10): never its whole time,
 * so that what went wrong is said in GateRook's words before the call's deadline ends it with none.
 */
class SessionOpeningTest {

  @Test
  void openingTakesAtMostTwelveSecondsAndLeavesTheCallItsLastSeconds() {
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
