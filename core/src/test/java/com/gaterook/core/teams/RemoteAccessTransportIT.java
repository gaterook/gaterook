package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.endpoints.EndpointTools;
import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.PeerCarrier.PathPreference;
import com.gaterook.core.teams.internal.PeerRendezvous;
import com.gaterook.core.teams.internal.PeerUnavailable;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.FakeConnectors;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.admin.AdminMvc;
import com.gaterook.testfixtures.TestCore;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * Remote access between two computers (docs/teams.md §6, §7, §9, §10): two cores, a host and a recipient, each with
 * its own Team Service session and realtime channel, a fake Team Service that only relays, and a fake desktop
 * transport on each side that carries what the cores hand it. Offer, request, approval, a tool call through a real
 * GSP/1 session set up by a rendezvous, and a revocation.
 */
class RemoteAccessTransportIT {

  @Test
  void aRetryPrefersLocalCandidatesWithinTheSignedPolicyAndTracksTheActualPair() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("ice-host");
        TestCore bob = world.start("ice-recipient"); FakeDesktop atHost = new FakeDesktop(host, air, 'A');
        FakeDesktop atBob = new FakeDesktop(bob, air, 'B')) {
      atHost.attached(host);
      atBob.attached(bob);
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      var share = TeamFixtures.share(host, "stage-share", "stage-db", "Analytics", "bob@acme.test", "host");
      world.signIn(bob, "bob");
      TestCore.await(() -> host.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
          "both realtime channels");
      var grantId = TeamFixtures.approve(host, share.id(), TeamFixtures.accept(world, bob, "bob")).id();
      var store = bob.bean(ShareStore.class);
      TestCore.await(() -> store.grant(grantId).isPresent(), "the grant to arrive");
      var grant = store.grant(grantId).orElseThrow();
      var rendezvous = bob.bean(PeerRendezvous.class);
      var timeout = Duration.ofSeconds(10);
      atHost.relayed = atBob.relayed = true;

      var direct = rendezvous.open(grant, timeout, PathPreference.DIRECT);
      assertThat(atBob.iceServers.get(direct.session()).toString()).contains("stun:").doesNotContain("turn:", "turns:");
      assertThat(atHost.iceServers.get(direct.session()).toString()).contains("turn:");
      assertThat(direct.path()).as("the host can supply the selected relay").isEqualTo(PathPreference.RELAY);
      atBob.switchPath(direct.session(), false);
      TestCore.await(() -> direct.path() == PathPreference.DIRECT, "the new selected pair");
      direct.link().close("Test finished");
      assertThat(direct.path()).isEqualTo(PathPreference.DIRECT);

      var relay = rendezvous.open(grant, timeout, PathPreference.RELAY);
      assertThat(atBob.relayOnly.get(relay.session())).isTrue();
      assertThat(atHost.relayOnly.get(relay.session())).isFalse();
      relay.link().close("Test finished");

      var ice = TeamsJson.MAPPER.createArrayNode();
      ice.addObject().putArray("urls").add("stun:stun.cloudflare.com:3478").add("turn:turn.cloudflare.com:3478");
      ice.addObject().put("username", "fixture").put("credential", "fixture").putArray("urls")
          .add("turn:elsewhere.example:3478");
      world.initiatorIceServers = ice;
      var asymmetric = rendezvous.open(grant, timeout, PathPreference.RELAY);
      assertThat(atBob.relayOnly.get(asymmetric.session())).as("only the host has a usable TURN server").isFalse();
      assertThat(atBob.iceServers.get(asymmetric.session()).toString()).contains("stun:").doesNotContain("turn:");
      assertThat(asymmetric.path()).isEqualTo(PathPreference.RELAY);
      asymmetric.link().close("Test finished");
      world.initiatorIceServers = null;

      world.peerTransport = "direct-only";
      atHost.relayed = atBob.relayed = false;
      var restricted = rendezvous.open(grant, timeout, PathPreference.RELAY);
      assertThat(atBob.relayOnly.get(restricted.session())).isFalse();
      assertThat(atBob.iceServers.get(restricted.session()).toString()).doesNotContain("turn:", "turns:");
      restricted.link().close("Test finished");

      host.bean(Organizations.class).setPolicy(share.org(), TestCore.json("{\"transport\":{\"relay\":\"relay-only\"}}"));
      var logs = bob.bean(OrgLogs.class);
      logs.sync(share.org());
      assertThat(logs.policy(grant).get("transport.relay").asString()).isEqualTo("relay-only");
      assertThatThrownBy(() -> rendezvous.open(grant, timeout, PathPreference.DIRECT))
          .isInstanceOf(PeerUnavailable.class).hasMessageContaining("signed transport policy");
      world.peerTransport = "relay-only";
      atHost.relayed = atBob.relayed = true;
      var required = rendezvous.open(grant, timeout, PathPreference.DIRECT);
      assertThat(atBob.relayOnly.get(required.session())).isTrue();
      assertThat(atHost.relayOnly.get(required.session())).isTrue();
      required.link().close("Test finished");
      world.peerSessionLife = Duration.ofSeconds(-1);
      assertThatThrownBy(() -> rendezvous.open(grant, timeout, PathPreference.RELAY))
          .isInstanceOf(PeerUnavailable.class);
    }
  }

  @Test
  void aShareApprovedOnOneComputerIsUsedFromAnother() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("e2e-host");
        TestCore bob = world.start("e2e-bob"); FakeDesktop hostDesktop = new FakeDesktop(host, air, 'A');
        FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B')) {
      hostDesktop.attached(host);
      bobDesktop.attached(bob);

      // Offer.
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      Shares.Share share = TeamFixtures.share(host, "stage-share", "stage-db", "Stage analytics", "bob@acme.test",
          "host");
      world.signIn(bob, "bob");
      String hostDevice = host.bean(Teams.class).status().device().id();
      String bobDevice = bob.bean(Teams.class).status().device().id();
      TestCore.await(() -> host.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
          "both realtime channels");
      assertThat(world.sockets).containsKeys(hostDevice, bobDevice);

      // Request and approval.
      String request = TeamFixtures.accept(world, bob, "bob");
      Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);
      ReceivedShares received = bob.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())),
          "the approval to be taken");

      // The share's tools join one of the recipient's endpoints: what it lists comes over a session that a
      // rendezvous at the Team Service set up and the two transports carried.
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      ReceivedShares.Added added = received.use(grant.id(), "my-dev", null);
      var api = new AdminMvc(bob.context(), bob.bean(LocalListener.class).port());
      JsonNode mapped = api.ok("/api/connections").path("items");
      assertThat(java.util.stream.StreamSupport.stream(mapped.spliterator(), false)
          .filter(row -> added.connection().equals(row.path("name").asString()))
          .findFirst().orElseThrow().path("sharedServices")).singleElement().satisfies(service -> {
            assertThat(service.path("name").asString()).isEqualTo("stage-db");
            assertThat(service.path("tools").asInt()).isPositive();
          });
      var stored = host.bean(com.gaterook.core.connections.ConnectionConfigs.class).byName("stage-db").orElseThrow();
      var monitor = host.bean(com.gaterook.core.connections.ConnectionService.class);
      var healthRoute = "/api/teams/received/connections/" + added.connection() + "/health";
      monitor.recordHealth(stored.id(), com.gaterook.connector.api.HealthResult.State.UNREACHABLE, null, "private detail");
      assertThat(api.ok(healthRoute).toString()).isEqualTo("{\"stage-db\":\"unreachable\"}");
      monitor.recordHealth(stored.id(), com.gaterook.connector.api.HealthResult.State.HEALTHY, 10L, "recovered");
      assertThat(api.ok(healthRoute).path("stage-db").asString()).isEqualTo("healthy");
      assertThat(world.startedSessions).as("a rendezvous was made").isNotEmpty();
      String rendezvous = world.startedSessions.keySet().iterator().next();
      assertThat(world.startedSessions.get(rendezvous)).containsExactly(bobDevice, hostDevice);
      JsonNode ice = bobDesktop.iceServers.get(rendezvous);
      assertThat(ice.toString()).as("only the offered ICE servers on allowed hosts")
          .contains("turn-credential", "stun:stun.cloudflare.com:3478", "turn:turn.cloudflare.com:3478?transport=udp",
              "turns:turn.cloudflare.com:443?transport=tcp", "fixture-cloudflare-credential")
          .doesNotContain("elsewhere.example");
      assertThat(hostDesktop.iceServers.get(rendezvous)).isEqualTo(ice);
      List<EndpointTools.ToolRow> tools = bob.bean(EndpointTools.class).list("my-dev").stream()
          .filter(g -> added.connection().equals(g.connection())).findFirst().orElseThrow().tools();
      assertThat(tools).extracting(EndpointTools.ToolRow::name).contains("stage_sql_query", "stage_sql_execute");

      // A tool call through the session: it runs on the host, and nothing the transports or the Team Service
      // carried says what was asked or answered.
      int before = FakeConnectors.EXECUTIONS.size();
      PlaygroundService.CallResult read = bob.bean(PlaygroundService.class).call("my-dev", "stage_sql_query",
          TeamsJson.object().put("host_connection", "stage-db").put("sql", "select 'needle-in-the-call'"),
          PlaygroundService.LEGACY);
      assertThat(read.isError()).as(read.text()).isFalse();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      assertThat(FakeConnectors.EXECUTIONS.get(before).sql()).isEqualTo("select 'needle-in-the-call'");
      assertThat(host.jdbc().queryForObject("select count(*) from tool_call where principal_kind = 'TEAM_PEER' and "
          + "tool_name = 'sql_query' and token_label = 'bob@acme.test'", Integer.class))
          .as("attributed to the teammate by the address their identity provider vouched for")
          .isPositive();
      assertThat(air.frames).as("the session ran over the transports").hasSizeGreaterThan(4);
      for (byte[] frame : air.frames) {
        String seen = new String(frame, StandardCharsets.ISO_8859_1);
        assertThat(seen).as("a transport carries ciphertext").doesNotContain("needle-in-the-call")
            .doesNotContain("sql_query").doesNotContain("stage-db");
      }
      assertThat(String.join("\n", world.relayedSignals)).as("the Team Service relays signaling only")
          .doesNotContain("needle-in-the-call").doesNotContain("sql_query");
      for (JsonNode event : world.pushed.getOrDefault(bobDevice, List.of())) {
        assertThat(event.toString()).doesNotContain("needle-in-the-call");
      }
      assertThat(received.list().get(0).connected()).isTrue();
      assertThat(received.list().get(0).services()).contains("stage-db");
      // The recipient's map shows each service's mark: its connector type, as the host's catalog names it.
      assertThat(received.list().get(0).serviceTypes()).containsEntry("stage-db", stored.config().type());
      assertThat(received.list().get(0).org()).isEqualTo(share.org());
      assertThat(api.ok("/api/teams/peer-paths")).singleElement().satisfies(path -> {
        assertThat(path.path("path").asString()).isEqualTo("direct");
        assertThat(path.path("role").asString()).isEqualTo("recipient");
        assertThat(path.path("grant").asString()).isEqualTo(grant.id());
        assertThat(path.propertyNames()).containsExactlyInAnyOrder("role", "path", "grant", "since");
      });
      assertThat(host.bean(Shares.class).list().get(0).grants().get(0).sessions()).isEqualTo(1);
      // Each side knows the channel it holds: whose grant, which side it is, and which path it took.
      assertThat(bob.bean(PeerTransport.class).channels()).singleElement().satisfies(c -> {
        assertThat(c.grant()).isEqualTo(grant.id());
        assertThat(c.role()).isEqualTo("recipient");
        assertThat(c.relayed()).isFalse();
      });
      assertThat(host.bean(PeerTransport.class).channels()).singleElement().satisfies(c -> {
        assertThat(c.grant()).isEqualTo(grant.id());
        assertThat(c.role()).isEqualTo("host");
      });

      var localPath = bob.bean(PeerTransport.class);
      var channel = localPath.channels().getFirst();
      bobDesktop.switchPath(channel.session(), true);
      TestCore.await(() -> localPath.paths().stream().anyMatch(p -> p.grant().equals(grant.id()) && "relay".equals(p.path())),
          "the selected TURN pair on the existing session");
      assertThat(localPath.channels()).singleElement().satisfies(c -> {
        assertThat(c.relayed()).isTrue();
        assertThat(c.since()).isEqualTo(channel.since());
      });
      bobDesktop.switchPath(channel.session(), false);
      TestCore.await(() -> localPath.paths().stream().anyMatch(p -> "direct".equals(p.path())), "the selected direct pair");

      // The host turns a shared tool off: a new version a few seconds later. The host says so over the open session
      // itself (the Team Service's event is held back here), and the recipient fetches the new catalog at once.
      world.versionEvents = false;
      TeamFixtures.mode(host, "stage-share", "stage-db", "sql_execute", com.gaterook.connector.api.ToolDefinition
          .Mode.OFF);
      TestCore.await(() -> world.versions.stream().anyMatch(v -> v.startsWith(share.id() + ":2:")),
          "the host to announce version 2");
      TestCore.await(() -> bob.bean(EndpointTools.class).list("my-dev").stream()
          .filter(g -> added.connection().equals(g.connection())).flatMap(g -> g.tools().stream())
          .noneMatch(t -> t.name().equals("stage_sql_execute")), "the tool to leave the recipient's endpoint");

      // A direct-only rendezvous cannot continue on a TURN pair after Chromium migrates the existing channel.
      world.peerTransport = "direct-only";
      bob.bean(com.gaterook.core.teams.internal.RemoteSessions.class).close(grant.id(), "Renew the test route");
      assertThat(api.ok(healthRoute).path("stage-db").asString()).isEqualTo("healthy");
      var directOnly = localPath.channels().getFirst();
      assertThat(directOnly.session()).isNotEqualTo(channel.session());
      bobDesktop.switchPath(directOnly.session(), true);
      TestCore.await(() -> localPath.channels().stream().noneMatch(c -> c.session().equals(directOnly.session())),
          "the disallowed TURN path to close");

      // Revocation: the host's own table decides at once and its session closes. The signed statement reaches the
      // recipient through the Team Service, which verifies it against the device it pinned: the share ends there
      // too, and its connection goes from the endpoint.
      host.bean(Shares.class).revokeGrant(grant.id());
      TestCore.await(() -> "revoked".equals(received.list().get(0).state()), "the revocation to arrive");
      assertThat(received.list().get(0).reason()).isEqualTo("source-revoked");
      // The grant ends first; its connection and its catalog follow in the same step.
      TestCore.await(() -> bob.jdbc().queryForObject("select count(*) from connection where type = 'peer-endpoint'",
          Integer.class) == 0, "the share's connection to go");
      assertThat(bob.jdbc().queryForObject("select count(*) from team_catalog", Integer.class)).isZero();
      TestCore.await(() -> bob.bean(PeerTransport.class).channels().isEmpty()
          && host.bean(PeerTransport.class).channels().isEmpty(), "both channels to close");
      PlaygroundService.CallResult after = bob.bean(PlaygroundService.class).call("my-dev", "stage_sql_query",
          TeamsJson.object().put("host_connection", "stage-db").put("sql", "select 2"), PlaygroundService.LEGACY);
      assertThat(after.isError()).as("nothing runs after the revocation").isTrue();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      assertThat(world.problems).isEmpty();
    }
  }
}
