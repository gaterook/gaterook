package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.time.Clock;
import org.junit.jupiter.api.Test;

class GrantGateTest {
  @Test
  void persistentContentionReturnsATemporaryDenial() {
    GrantChanges changes = mock(GrantChanges.class);
    when(changes.mark()).thenReturn(-1L);
    ShareStore store = mock(ShareStore.class);
    TeamAccounts accounts = mock(TeamAccounts.class);
    GrantGate gate = new GrantGate(store, accounts, mock(RestrictedEndpoints.class), changes,
        mock(Reconfirmations.class), mock(OrgEndings.class), Clock.systemUTC(), mock(OrgLogs.class));
    assertThat(gate.decide("grant", true).refusal()).isEqualTo(GrantGate.Refusal.SHARE_UNAVAILABLE);
    verifyNoInteractions(store, accounts);
  }
}
