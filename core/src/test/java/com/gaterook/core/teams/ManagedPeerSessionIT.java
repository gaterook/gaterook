package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.teams.internal.RemoteSessions;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.teams.protocol.GspSession;
import com.gaterook.testfixtures.FakeConnectors;
import com.gaterook.testfixtures.TestCore;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

class ManagedPeerSessionIT {

  @Test
  void connectsWithoutACallRestoresThePathAfterRestartAndSilentLossAndStopsAfterRevocation() throws Exception {
    var air = new FakeDesktop.Air();
    try (var world = new TeamWorld(); var host = world.start("managed-peer-host");
        var hostDesktop = new FakeDesktop(host, air, 'A')) {
      hostDesktop.attached(host);
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      var share = TeamFixtures.share(host, "stage-share", "stage-db", "Stage analytics", "bob@acme.test", "host");
      int executions = FakeConnectors.EXECUTIONS.size();
      String grant;
      Path home;
      try (var recipient = world.start("managed-peer-recipient"); var desktop = new FakeDesktop(recipient, air, 'B')) {
        home = recipient.home();
        desktop.attached(recipient);
        world.signIn(recipient, "bob");
        TestCore.await(() -> host.bean(TeamEvents.class).connected() && recipient.bean(TeamEvents.class).connected(),
            "both computers to receive the Team Service's events");
        String request = TeamFixtures.accept(world, recipient, "bob");
        grant = TeamFixtures.approve(host, share.id(), request).id();
        TestCore.await(() -> recipient.bean(RemoteSessions.class).connected(grant), "approval to open a session");
      }

      try (var recipient = world.reopen(home); var desktop = attachAfterSignalling(recipient, air, grant)) {
        desktop.attached(recipient);
        var sessions = recipient.bean(RemoteSessions.class);
        var transport = recipient.bean(PeerTransport.class);
        TestCore.await(() -> sessions.connected(grant), "the restarted recipient to reconnect its saved grant");
        String first = transport.channels().getFirst().session();
        TestCore.await(() -> frames(air, first, GspSession.PONG) > 0, "the first background probe to complete");
        long pongs = frames(air, first, GspSession.PONG);
        TestCore.await(() -> frames(air, first, GspSession.PONG) > pongs,
            "an idle session to exchange another heartbeat on the 30-second schedule", Duration.ofSeconds(42));
        assertThat(frames(air, first, GspSession.PING)).isPositive();
        assertThat(transport.channels()).singleElement().satisfies(path -> {
          assertThat(path.session()).isEqualTo(first);
          assertThat(path.relayed()).isFalse();
        });
        assertThat(desktop.relayOnly.get(first)).isFalse();
        assertThat(desktop.iceServers.get(first).toString()).as("automatic ICE includes TURN").contains("turn:");

        // Both simulated transports now report a relay pair. Observe which ICE policy the recipient actually sent.
        desktop.relayed = hostDesktop.relayed = true;
        desktop.disconnect(first);
        TestCore.await(() -> sessions.connected(grant)
                && transport.channels().stream().anyMatch(path -> !path.session().equals(first)),
            "a reported channel loss to reconnect without waiting for the next heartbeat");

        String next = transport.channels().getFirst().session();
        assertThat(desktop.relayOnly.get(next)).as("recovery after a direct path requests TURN").isTrue();
        assertThat(desktop.iceServers.get(next).toString()).contains("turn:");
        assertThat(transport.channels()).singleElement().satisfies(path -> assertThat(path.relayed()).isTrue());

        // The relay goes silent. A new pair can connect directly once the missing pong is detected.
        desktop.relayed = hostDesktop.relayed = false;
        desktop.brokenSession = next;
        String device = recipient.bean(Teams.class).status().device().id();
        int upgrades = world.upgrades.get(device).get();
        desktop.resume();
        TestCore.await(() -> world.upgrades.get(device).get() > upgrades, "system wake to restore signaling");
        TestCore.await(() -> sessions.connected(grant)
                && transport.channels().stream().anyMatch(path -> path.grant().equals(grant) && !path.session().equals(next)),
            "a new authenticated session after the silent path stopped answering", Duration.ofSeconds(20));
        var direct = transport.channels().getFirst();
        assertThat(direct.relayed()).isFalse();
        assertThat(desktop.relayOnly.get(direct.session())).isFalse();
        assertThat(desktop.iceServers.get(direct.session()).toString()).as("the recipient gathers direct candidates")
            .contains("stun:").doesNotContain("turn:", "turns:");
        assertThat(FakeConnectors.EXECUTIONS).hasSize(executions);

        host.bean(Shares.class).revokeGrant(grant);
        TestCore.await(() -> recipient.jdbc().queryForObject(
            "select count(*) from team_grant where id = ? and state = 'revoked'", Integer.class, grant) == 1
            && !sessions.connected(grant) && transport.channels().isEmpty(), "revocation to close the recovered path");
        int opened = world.startedSessions.size();
        tick(sessions);
        assertThat(world.startedSessions).hasSize(opened);
        assertThat(FakeConnectors.EXECUTIONS).hasSize(executions);
      }
    }
  }

  private static FakeDesktop attachAfterSignalling(TestCore recipient, FakeDesktop.Air air, String grant) {
    TestCore.await(() -> recipient.bean(TeamEvents.class).connected(), "signalling to return before the desktop");
    assertThat(recipient.bean(RemoteSessions.class).connected(grant)).isFalse();
    return new FakeDesktop(recipient, air, 'B');
  }

  private static void tick(RemoteSessions sessions) {
    ReflectionTestUtils.invokeMethod(sessions, "sweep");
  }

  private static long frames(FakeDesktop.Air air, String session, int type) {
    return air.framesBySession.getOrDefault(session, List.of()).stream()
        .filter(frame -> frame.length == GspSession.HEADER_BYTES + GspSession.TAG_BYTES
        && frame[0] == type).count();
  }
}
