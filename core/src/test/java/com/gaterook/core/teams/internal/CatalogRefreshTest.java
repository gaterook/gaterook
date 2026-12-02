package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.when;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.Test;

class CatalogRefreshTest {

  @Test
  void coalescesNewerRevisionsArrivingDuringAnEarlierReadAndCatchesUpWhenReady() throws Exception {
    PeerCatalogs catalogs = mock(PeerCatalogs.class);
    TeamGrantEntity grant = mock(TeamGrantEntity.class);
    when(grant.id()).thenReturn("grant");
    AtomicLong held = new AtomicLong(1);
    when(catalogs.of(grant)).thenAnswer(call -> Optional.of(new PeerCatalogs.Catalog(held.get(), "hash",
        "My share", "host", List.of(), Instant.EPOCH, List.of())));
    RemoteSessions sessions = spy(new RemoteSessions(mock(ReceivedGrants.class), catalogs, mock(TeamPins.class),
        mock(TeamAccounts.class), mock(OrgLogs.class), Clock.systemUTC()));
    CountDownLatch firstReading = new CountDownLatch(1);
    CountDownLatch finishFirst = new CountDownLatch(1);
    CountDownLatch caughtUp = new CountDownLatch(1);
    AtomicInteger reads = new AtomicInteger();
    doAnswer(call -> {
      if (reads.incrementAndGet() == 1) {
        firstReading.countDown();
        if (!finishFirst.await(10, TimeUnit.SECONDS)) throw new IllegalStateException("First read did not finish");
        held.set(2);
      } else {
        held.set(4);
        caughtUp.countDown();
      }
      return true;
    }).when(sessions).refresh("grant", Duration.ofSeconds(20));
    try {
      sessions.catalogAnnounced(grant, 2); // The desktop has not attached the carrier yet.
      assertThat(reads.get()).isZero();
      PeerCarrier carrier = mock(PeerCarrier.class);
      when(carrier.ready()).thenReturn(true);
      sessions.carrier(carrier);
      sessions.retryCatalog(grant);
      assertThat(firstReading.await(5, TimeUnit.SECONDS)).isTrue();
      sessions.catalogAnnounced(grant, 3);
      sessions.catalogAnnounced(grant, 4);
      sessions.catalogAnnounced(grant, 4);
      finishFirst.countDown();
      assertThat(caughtUp.await(5, TimeUnit.SECONDS)).isTrue();
      assertThat(held.get()).isEqualTo(4);
      assertThat(reads.get()).isEqualTo(2);
    } finally {
      finishFirst.countDown();
      sessions.destroy();
    }
  }
}
