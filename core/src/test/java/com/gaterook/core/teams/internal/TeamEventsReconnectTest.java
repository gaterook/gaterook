package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.net.http.WebSocket;
import java.time.Duration;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

/**
 * The realtime channel after a restricted session is verified (docs/teams.md §5): every try was refused meanwhile, and
 * the pause between tries is at least a second and grows towards two minutes. A verification ends the pause, unless the
 * service asked this computer to wait.
 */
class TeamEventsReconnectTest {

  /** A channel whose first try is refused with {@code refusal}, and whose next one opens. */
  private static final class Channel {
    final TeamAccounts accounts = mock(TeamAccounts.class);
    final CountDownLatch refused = new CountDownLatch(1);
    final CountDownLatch opened = new CountDownLatch(1);
    final AtomicInteger tries = new AtomicInteger();

    Channel(TeamServiceClient.Failure refusal) {
      when(accounts.active()).thenReturn(true);
      WebSocket socket = mock(WebSocket.class);
      when(accounts.socket(anyString(), any())).thenAnswer(call -> {
        tries.incrementAndGet();
        if (refused.getCount() > 0) {
          refused.countDown();
          throw refusal;
        }
        opened.countDown();
        return socket;
      });
    }
  }

  @Test
  void aVerifiedSessionOpensTheChannelAtOnceInsteadOfAfterItsPause() throws Exception {
    Channel channel = new Channel(new TeamServiceClient.Failure(409, "revalidation-pending", "Verifying sign-in",
        "GateRook will retry verification with the identity provider automatically."));
    TeamEvents events = new TeamEvents(channel.accounts);
    try {
      events.start();
      assertThat(channel.refused.await(5, TimeUnit.SECONDS)).isTrue();
      events.onSessionVerified(new TeamSessionVerified());
      // The pause after a refusal is a second at least: only the verification opens the channel this soon.
      assertThat(channel.opened.await(600, TimeUnit.MILLISECONDS)).isTrue();
      // An open channel stays as it is when another verification comes.
      events.onSessionVerified(new TeamSessionVerified());
      Thread.sleep(300);
      assertThat(channel.tries.get()).isEqualTo(2);
    } finally {
      events.destroy();
    }
  }

  @Test
  void aVerificationDoesNotShortenAPauseTheServiceAskedFor() throws Exception {
    Channel channel = new Channel(new TeamServiceClient.Failure(503, "unavailable", "Busy", "Try again later.",
        Duration.ofSeconds(30)));
    TeamEvents events = new TeamEvents(channel.accounts);
    try {
      events.start();
      assertThat(channel.refused.await(5, TimeUnit.SECONDS)).isTrue();
      events.onSessionVerified(new TeamSessionVerified());
      assertThat(channel.opened.await(1500, TimeUnit.MILLISECONDS)).isFalse();
      assertThat(channel.tries.get()).isOne();
    } finally {
      events.destroy();
    }
  }
}
