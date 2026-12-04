package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.teams.internal.RemoteSessions;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.FakeConnectors;
import com.gaterook.testfixtures.TestCore;
import java.time.Duration;
import java.time.Instant;
import java.util.OptionalLong;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * What a home does with the Team Service's events (docs/teams.md §2, §9): a statement it can verify with a key it
 * pinned ends grants; everything else is a hint to look, and ends nothing.
 */
class TeamEventsIT {

  /** Two homes with a share in use between them: alice hosts, bob received it and added it to an endpoint. */
  private record Pair(TeamWorld world, TestCore host, TestCore bob, FakeDesktop hostDesktop, FakeDesktop bobDesktop,
      String share, String grant, String connection) implements AutoCloseable {

    static Pair start(String name) throws Exception {
      FakeDesktop.Air air = new FakeDesktop.Air();
      TeamWorld world = new TeamWorld();
      TestCore host = world.start(name + "-host");
      TestCore bob = world.start(name + "-bob");
      FakeDesktop hostDesktop = new FakeDesktop(host, air, 'A').attached(host);
      FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B').attached(bob);
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      Shares.Share share = TeamFixtures.share(host, "stage-share", "stage-db", "Stage analytics", "bob@acme.test",
          "host");
      world.signIn(bob, "bob");
      TestCore.await(() -> host.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
          "both realtime channels");
      String request = TeamFixtures.accept(world, bob, "bob");
      Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);
      ReceivedShares received = bob.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())),
          "the approval to be taken");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      String connection = received.use(grant.id(), "my-dev", null).connection();
      return new Pair(world, host, bob, hostDesktop, bobDesktop, share.id(), grant.id(), connection);
    }

    boolean call(String sql) {
      return !bob.bean(PlaygroundService.class).call("my-dev", "stage_sql_query", TeamsJson.object()
          .put("host_connection", "stage-db").put("sql", sql), PlaygroundService.LEGACY).isError();
    }

    String hostState() {
      return host.jdbc().queryForObject("select state from team_grant where id = ?", String.class, grant);
    }

    String bobState() {
      return bob.jdbc().queryForObject("select state from team_grant where id = ?", String.class, grant);
    }

    int hostSessions() {
      return host.bean(Shares.class).list().get(0).grants().get(0).sessions();
    }

    @Override
    public void close() {
      hostDesktop.close();
      bobDesktop.close();
      bob.close();
      host.close();
      world.close();
    }
  }

  @Test
  void aRequestShowsTheMomentItArrives() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("events-inbox-host");
        TestCore bob = world.start("events-inbox-bob")) {
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      TeamFixtures.share(host, "stage-share", "stage-db", "Stage analytics", "bob@acme.test", "host");
      world.signIn(bob, "bob");
      TestCore.await(() -> host.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
          "both realtime channels");
      assertThat(host.bean(TeamInbox.class).inbox(false).requests()).isEmpty();
      try (EventBus.Subscription page = host.bean(EventBus.class).subscribe(OptionalLong.empty())) {
        TeamFixtures.accept(world, bob, "bob");
        boolean told = false;
        for (int i = 0; i < 40 && !told; i++) {
          told = page.next(Duration.ofMillis(250)).filter(e -> e.type().equals("team.inbox")).isPresent();
        }
        assertThat(told).as("the host's page is told to look").isTrue();
      }
      TeamInbox inbox = host.bean(TeamInbox.class);
      try (EventBus.Subscription notifications = host.bean(EventBus.class).subscribe(OptionalLong.empty())) {
        var requests = inbox.inbox(false).requests();
        assertThat(requests).as("without waiting for the kept answer").hasSize(1);
        inbox.inbox(true);
        TeamFixtures.approve(host, requests.getFirst().share(), requests.getFirst().id());
        assertThat(inbox.inbox(true).requests()).isEmpty();
        var notices = new java.util.ArrayList<EventBus.GatewayEvent>();
        for (var event = notifications.next(Duration.ZERO); event.isPresent(); event = notifications.next(Duration.ZERO)) {
          if ("teams-inbox".equals(event.get().data().path("id").asString(""))) notices.add(event.get());
        }
        assertThat(notices).extracting(EventBus.GatewayEvent::type).containsExactly("notify.desktop", "notify.resolved");
        assertThat(notices.getFirst().data().path("route").asString()).isEqualTo("/teams");
      }
      assertThat(air.frames).isEmpty();
    }
  }

  @Test
  void whatTheServiceOnlyClaimsEndsNothing() throws Exception {
    try (Pair p = Pair.start("events-claims")) {
      assertThat(p.call("select 1")).isTrue();
      assertThat(p.hostSessions()).isEqualTo(1);
      String hostDevice = p.host.bean(Teams.class).status().device().id();
      String bobDevice = p.bob.bean(Teams.class).status().device().id();

      // The service says it ended the grant (a member removed, it says): no statement, no end. The host's open
      // session closes, and the next call comes back through a rendezvous as before.
      ObjectNode ended = TeamsJson.object().put("id", p.grant).put("share", p.share).put("state", "ended");
      p.world.push(hostDevice, "grant.updated", ended);
      p.world.push(bobDevice, "grant.updated", ended);
      p.world.push(hostDevice, "member.changed", TeamsJson.object().put("org", p.world.org)
          .put("account", "ac_test_bob").put("role", "member").put("state", "removed"));
      TestCore.await(() -> p.hostSessions() == 0, "the host to close the session");
      assertThat(p.hostState()).isEqualTo("live");
      assertThat(p.bobState()).isEqualTo("live");
      assertThat(p.call("select 2")).as("the service still arranges it, so it still works").isTrue();

      // A revocation signed by a device neither side pinned (an admin's, the service says): the same.
      DeviceKey admin = DeviceKey.generate(p.world.random);
      ObjectNode body = TeamsJson.object().put("share", p.share).put("reason", "admin-revoked");
      body.putArray("grants").add(p.grant);
      String jws = Statements.sign(admin, Statements.Type.REVOCATION, p.world.org, null, body, Instant.now(),
          p.world.random).jws();
      ObjectNode revocation = TeamsJson.object().put("id", "rv1").put("share", p.share).put("reason", "admin-revoked")
          .put("jws", jws);
      revocation.putArray("grants").add(p.grant);
      p.world.push(hostDevice, "revocation", revocation);
      p.world.push(bobDevice, "revocation", revocation);
      TestCore.await(() -> p.hostSessions() == 0, "the host to close the session again");
      assertThat(p.hostState()).isEqualTo("live");
      assertThat(p.bobState()).isEqualTo("live");

      // The host's signature under another share's revocation, replayed for this grant by its id: it names
      // another share, so it concerns no grant here.
      DeviceKey alice = p.host.bean(TeamAccounts.class).key();
      ObjectNode other = TeamsJson.object().put("share", "sh_other00000000000000001").put("reason", "source-revoked");
      other.putArray("grants").add(p.grant);
      ObjectNode replayed = TeamsJson.object().put("id", "rv2").put("share", p.share).put("reason", "source-revoked")
          .put("jws", Statements.sign(alice, Statements.Type.REVOCATION, p.world.org, null, other, Instant.now(),
              p.world.random).jws());
      replayed.putArray("grants").add(p.grant);
      p.world.push(bobDevice, "revocation", replayed);
      p.world.push(bobDevice, "invitation.updated", TeamsJson.object());
      Thread.sleep(300);
      assertThat(p.bobState()).isEqualTo("live");
      assertThat(p.call("select 3")).isTrue();
    }
  }

  @Test
  void anOpenSessionStopsServingAtTheHostsProviderDeadline() throws Exception {
    try (Pair p = Pair.start("events-host-deadline")) {
      assertThat(p.call("select 1")).isTrue();
      p.world.revalidationRequired.set(true);
      p.world.revalidation = Duration.ofSeconds(2);
      p.host.bean(Organizations.class).list();
      var hostAccount = p.host.bean(TeamAccounts.class);
      TestCore.await(() -> !hostAccount.mayServe(), "the host identity deadline");
      int before = FakeConnectors.EXECUTIONS.size();
      assertThat(p.call("select 2")).isFalse();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);
      assertThat(p.hostState()).isEqualTo("live");
    }
  }

  @Test
  void disablingSharingSuspendsAnAlreadyOpenGrantWithoutExecutingOrEndingIt() throws Exception {
    try (Pair p = Pair.start("events-policy-suspension")) {
      assertThat(p.call("select 1")).isTrue();
      p.host.bean(Organizations.class).setPolicy(p.world.org, TestCore.json("{\"sharing\":{\"enabled\":false}}"));
      int before = FakeConnectors.EXECUTIONS.size();
      assertThat(p.call("select 2")).isFalse();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);
      assertThat(p.hostState()).isEqualTo("live");
    }
  }

  @Test
  void databaseBackupDropsTheDeviceAndOutstandingInvitationRoles(@org.junit.jupiter.api.io.TempDir java.nio.file.Path dir)
      throws Exception {
    try (Pair p = Pair.start("events-backup")) {
      p.host.jdbc().update("INSERT OR REPLACE INTO setting(key, value, version, updated_at) VALUES (?, ?, 0, CURRENT_TIMESTAMP)",
          "teams.invite-roles", "[]");
      var copy = dir.resolve("manual.db");
      p.host.bean(com.gaterook.core.platform.GatewayDatabase.class).backupInto(copy);
      var backup = new org.sqlite.SQLiteDataSource();
      backup.setUrl("jdbc:sqlite:" + copy);
      var db = new org.springframework.jdbc.core.JdbcTemplate(backup);
      assertThat(db.queryForObject("SELECT count(*) FROM team_device", Integer.class)).isZero();
      assertThat(db.queryForObject("SELECT count(*) FROM team_grant", Integer.class)).isZero();
      assertThat(db.queryForObject("SELECT count(*) FROM setting WHERE key='teams.invite-roles'", Integer.class)).isZero();
      assertThat(db.queryForObject("SELECT count(*) FROM endpoint", Integer.class)).isPositive();
      assertThat(p.hostState()).isEqualTo("live");
    }
  }

  @Test
  void anOrganizationAdminRevokesAnAlreadyServingSession() throws Exception {
    try (Pair p = Pair.start("events-admin-revocation")) {
      assertThat(p.call("select 1")).isTrue();
      assertThat(p.hostSessions()).isEqualTo(1);
      ObjectNode body = TeamsJson.object().put("share", p.share).put("reason", "admin-revoked");
      body.putArray("grants").add(p.grant);
      String statement = Statements.sign(p.world.rootKey, Statements.Type.REVOCATION, p.world.org, null,
          body, Instant.now(), p.world.random).jws();
      String host = p.host.bean(Teams.class).status().device().id();
      p.world.push(host, "revocation", TeamsJson.object().put("jws", statement));
      TestCore.await(() -> "revoked".equals(p.hostState()), "the locally verified admin revocation");
      TestCore.await(() -> p.hostSessions() == 0, "the established session to close");
      assertThat(p.call("select 2")).isFalse();
    }
  }

  @Test
  void theRecipientsOwnRemovalEndsTheGrantOnTheHost() throws Exception {
    try (Pair p = Pair.start("events-removal")) {
      assertThat(p.call("select 1")).isTrue();
      p.bob.bean(ReceivedShares.class).remove(p.grant);
      // Signed by the device the host pinned when it approved: the host's own record ends.
      TestCore.await(() -> "revoked".equals(p.hostState()), "the host to take the recipient's removal");
      assertThat(p.hostSessions()).isZero();
      assertThat(p.bobState()).isEqualTo("revoked");
    }
  }

  @Test
  void aRemovedDeviceIsNeverTrustedAgain() throws Exception {
    try (Pair p = Pair.start("events-device")) {
      assertThat(p.call("select 1")).isTrue();
      String hostDevice = p.host.bean(Teams.class).status().device().id();
      String bobDevice = p.bob.bean(Teams.class).status().device().id();

      // Somebody else's device says bob's is gone: it speaks for no device of bob's account.
      DeviceKey mallory = DeviceKey.generate(p.world.random);
      ObjectNode forged = TeamsJson.object().put("device", bobDevice).put("reason", "device-removed");
      p.world.push(hostDevice, "device.revoked", TeamsJson.object().put("device", bobDevice).put("statement",
          Statements.sign(mallory, Statements.Type.DEVICE_REVOCATION, p.world.org, null, forged, Instant.now(),
              p.world.random).jws()));
      p.world.push(hostDevice, "invitation.updated", TeamsJson.object());
      Thread.sleep(300);
      assertThat(p.hostState()).isEqualTo("live");

      // Bob's device says so itself: the host's pin of it becomes a tombstone, and the grant ends.
      DeviceKey bob = p.bob.bean(TeamAccounts.class).key();
      p.world.push(hostDevice, "device.revoked", TeamsJson.object().put("device", bobDevice).put("statement",
          Statements.sign(bob, Statements.Type.DEVICE_REVOCATION, p.world.org, null, forged, Instant.now(),
              p.world.random).jws()));
      TestCore.await(() -> "revoked".equals(p.hostState()), "the host to end the removed device's grant");
      assertThat(p.host.jdbc().queryForObject("select state from team_pin where device_id = ?", String.class,
          bobDevice)).isEqualTo("revoked");
      int before = FakeConnectors.EXECUTIONS.size();
      assertThat(p.call("select 2")).as("the removed device cannot run a tool").isFalse();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);
      TestCore.await(() -> p.world.revocations.contains(p.grant), "the service to verify the host's signed revocation");
    }
  }

  @Test
  void aSessionThroughTheRelayIsReplacedBeforeTheRelayStops() throws Exception {
    try (Pair p = Pair.start("events-relay")) {
      // A path that needs no relay is kept for as long as it is used.
      assertThat(p.call("select 1")).isTrue();
      int direct = p.world.startedSessions.size();
      assertThat(p.call("select 2")).isTrue();
      assertThat(p.world.startedSessions).hasSize(direct);

      // A path through the relay lasts as long as the rendezvous' credentials: here, two seconds.
      p.bob.bean(RemoteSessions.class).close(p.grant, "test");
      p.bobDesktop.relayed = true;
      p.world.peerSessionLife = Duration.ofSeconds(2);
      assertThat(p.call("select 3")).isTrue();
      assertThat(p.world.startedSessions).hasSize(direct + 1);
      assertThat(p.call("select 4")).as("still young: the same session").isTrue();
      assertThat(p.world.startedSessions).hasSize(direct + 1);
      Thread.sleep(1800);
      // Four fifths of its time have passed: the next call opens another session first and goes over that one.
      assertThat(p.call("select 5")).isTrue();
      assertThat(p.world.startedSessions).hasSize(direct + 2);
      TestCore.await(() -> p.hostSessions() == 1, "the replaced session to end");
      assertThat(p.call("select 6")).isTrue();
      assertThat(p.world.startedSessions).hasSize(direct + 2);
    }
  }

  @Test
  void aSessionThatEndsIsToldOverSoThatItsPlaceComesBack() throws Exception {
    try (Pair p = Pair.start("events-slots")) {
      // As the service keeps it: an account has only so many open sessions, one here.
      p.world.openSessionLimit = 1;
      for (int i = 0; i < 3; i++) {
        p.bob.bean(RemoteSessions.class).close(p.grant, "test");
        TestCore.await(() -> p.world.peerSessions.isEmpty(), "the ended session to be told over");
        assertThat(p.call("select " + i)).as("a call over session " + (i + 1)).isTrue();
      }
      assertThat(p.world.refusedPeerSessions.get()).isZero();
      assertThat(p.world.sessionEnds).anyMatch(e -> e.endsWith(":closed"));
    }
  }

  @Test
  void aShareJustAddedIsListedAsReachable() throws Exception {
    try (Pair p = Pair.start("events-health")) {
      TestCore.await(() -> p.bob.bean(com.gaterook.core.connections.ConnectionConfigs.class).byName(p.connection)
          .map(c -> c.health() != null && c.health().state() == com.gaterook.connector.api.HealthResult.State.HEALTHY)
          .orElse(false), "the new share's connection to be healthy");
      Thread.sleep(1000);
      assertThat(p.bob.bean(com.gaterook.core.connections.ConnectionConfigs.class).byName(p.connection).orElseThrow()
          .health().state()).as("not set back by its first check").isEqualTo(com.gaterook.connector.api.HealthResult
              .State.HEALTHY);
    }
  }

  @Test
  void aNewVersionIsFetchedAlsoWithoutAnOpenSession() throws Exception {
    try (Pair p = Pair.start("events-version")) {
      p.bob.bean(RemoteSessions.class).close(p.grant, "test");
      var snapshots = p.bob.bean(EndpointSnapshotService.class);
      long previousConfig = snapshots.bySlug("my-dev").orElseThrow().connection(p.connection).orElseThrow()
          .config().version();
      long before = p.bob.bean(com.gaterook.core.teams.internal.PeerCatalogs.class).of(p.bob.bean(
          com.gaterook.core.teams.internal.ShareStore.class).grant(p.grant).orElseThrow()).orElseThrow().version();
      // The host turns a shared tool off: its next version reaches Bob before his next call.
      TeamFixtures.mode(p.host, "stage-share", "stage-db", "sql_execute", com.gaterook.connector.api.ToolDefinition
          .Mode.OFF);
      TestCore.await(() -> p.bob.bean(com.gaterook.core.teams.internal.PeerCatalogs.class).of(p.bob.bean(
          com.gaterook.core.teams.internal.ShareStore.class).grant(p.grant).orElseThrow()).orElseThrow().version()
          > before, "the new version to be fetched");
      TestCore.await(() -> snapshots.bySlug("my-dev").filter(endpoint -> {
        var tools = endpoint.onPairs().stream().filter(pair -> p.connection.equals(pair.connectionName()))
            .map(pair -> pair.tool().name()).toList();
        return endpoint.connection(p.connection).filter(wired -> wired.config().version() > previousConfig).isPresent()
            && tools.contains("stage_sql_query") && !tools.contains("stage_sql_execute");
      }).isPresent(), "the endpoint to publish the revised shared connection and tools");
      var result = p.bob.bean(PlaygroundService.class).call("my-dev", "stage_sql_query", TeamsJson.object()
          .put("host_connection", "stage-db").put("sql", "select 1"), PlaygroundService.LEGACY);
      assertThat(result.isError()).as(result.text()).isFalse();
    }
  }

  @Test
  void aCallThatWaitsForAccessSaysWhyItStopped() throws Exception {
    try (Pair p = Pair.start("events-window")) {
      p.host.bean(Shares.class).update(p.share, null, "ask", null);
      // The host says not now while the call waits: it ends at once, saying so.
      java.util.concurrent.CompletableFuture<PlaygroundService.CallResult> waiting = java.util.concurrent
          .CompletableFuture.supplyAsync(() -> p.bob.bean(PlaygroundService.class).call("my-dev", "stage_sql_query",
              TeamsJson.object().put("host_connection", "stage-db").put("sql", "select 1"), PlaygroundService.LEGACY));
      TestCore.await(() -> !p.host.bean(Shares.class).windowRequests().isEmpty(), "Bob's request to open access");
      p.host.bean(Shares.class).closeWindow(p.grant);
      PlaygroundService.CallResult declined = waiting.get(15, java.util.concurrent.TimeUnit.SECONDS);
      assertThat(declined.isError()).isTrue();
      assertThat(declined.text()).contains("said not now");
      assertThat(p.host.bean(Shares.class).windowRequests()).as("not listed again").isEmpty();

      // Never opened: the call stops before its own time runs out, and says that it waits for the host.
      // (The "not now" holds two minutes; the test takes it back instead of waiting.)
      p.host.bean(com.gaterook.core.teams.internal.PeerIngress.class).windowDecided(p.grant);
      PlaygroundService.CallResult unopened = p.bob.bean(PlaygroundService.class).call("my-dev", "stage_sql_query",
          TeamsJson.object().put("host_connection", "stage-db").put("sql", "select 2"), PlaygroundService.LEGACY);
      assertThat(unopened.isError()).isTrue();
      assertThat(unopened.text()).contains("Waiting for alice@acme.test to allow access").doesNotContain("No answer");
    }
  }

  @Test
  void aPausedShareIsSaidToBePausedNotUnreachable() throws Exception {
    try (Pair p = Pair.start("events-paused")) {
      p.bob.bean(RemoteSessions.class).close(p.grant, "test");
      p.host.bean(Shares.class).pause(p.share);
      PlaygroundService.CallResult r = p.bob.bean(PlaygroundService.class).call("my-dev", "stage_sql_query",
          TeamsJson.object().put("host_connection", "stage-db").put("sql", "select 1"), PlaygroundService.LEGACY);
      assertThat(r.isError()).isTrue();
      assertThat(r.text()).contains("isn't serving “Stage analytics” right now").doesNotContain("couldn't be reached");
      assertThat(p.world.sessionEnds).anyMatch(e -> e.endsWith(":not-served"));
    }
  }

  @Test
  void aRefusalForTooManyConnectionsIsNotAskedForAgainAtOnce() throws Exception {
    try (Pair p = Pair.start("events-too-many")) {
      p.bob.bean(RemoteSessions.class).close(p.grant, "test");
      int made = p.world.startedSessions.size();
      p.world.tooManyPeerSessions = true;
      assertThat(p.call("select 1")).isFalse();
      assertThat(p.world.refusedPeerSessions.get()).isEqualTo(1);
      // The service would take one again, but it said "too many" a moment ago: it isn't asked for a while.
      p.world.tooManyPeerSessions = false;
      assertThat(p.call("select 2")).isFalse();
      assertThat(p.world.refusedPeerSessions.get()).isEqualTo(1);
      assertThat(p.world.startedSessions).hasSize(made);
    }
  }

  @Test
  void aChannelAnotherProcessTookOverIsNotTakenBackInALoop() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore bob = world.start("events-takeover")) {
      world.signIn(bob, "bob");
      TeamEvents channel = bob.bean(TeamEvents.class);
      TestCore.await(channel::connected, "the realtime channel");
      String device = bob.bean(Teams.class).status().device().id();
      int before = world.upgrades.get(device).get();
      world.takeOver(device);
      TestCore.await(() -> !channel.connected(), "the channel to close");
      Thread.sleep(3000);
      assertThat(world.upgrades.get(device).get()).as("no upgrade after another process took over").isEqualTo(before);
      // A sign-in starts it again.
      world.signIn(bob, "bob");
      TestCore.await(channel::connected, "the channel after signing in again");
    }
  }

  @Test
  void aServiceThatIsFullIsLeftAloneForAsLongAsItSays() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore bob = world.start("events-full")) {
      world.busyRetryAfter = "120";
      world.signIn(bob, "bob");
      String device = bob.bean(Teams.class).status().device().id();
      TestCore.await(() -> world.upgrades.containsKey(device), "the first try");
      Thread.sleep(4000);
      assertThat(world.upgrades.get(device).get()).as("asked to wait two minutes, it waits").isEqualTo(1);
      assertThat(bob.bean(TeamEvents.class).connected()).isFalse();
    }
  }

  @Test
  void aRevocationMadeWhileOfflineIsTakenAtTheNextConnection() throws Exception {
    try (Pair p = Pair.start("events-catch-up")) {
      assertThat(p.call("select 1")).isTrue();
      TeamEvents channel = p.bob.bean(TeamEvents.class);
      channel.stop();
      p.world.silent = true;
      p.host.bean(Shares.class).revokeGrant(p.grant);
      Thread.sleep(200);
      assertThat(p.bobState()).as("nothing reached the recipient").isEqualTo("live");
      p.world.silent = false;
      channel.start();
      TestCore.await(() -> "revoked".equals(p.bobState()), "the revocation to be taken after reconnecting");
      assertThat(p.bob.jdbc().queryForObject("select end_reason from team_grant where id = ?", String.class,
          p.grant)).isEqualTo("source-revoked");
    }
  }
}
