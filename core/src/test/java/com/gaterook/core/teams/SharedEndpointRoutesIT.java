package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.ExecContext;
import com.gaterook.connector.api.ToolCall;
import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.connectors.ConnectorRegistry;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.endpoints.EndpointTools;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.ReceivedGrants;
import com.gaterook.core.teams.internal.PeerRendezvous;
import com.gaterook.core.teams.internal.PeerUnavailable;
import com.gaterook.core.teams.internal.RemoteSessions;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import java.util.Optional;
import org.junit.jupiter.api.Test;

class SharedEndpointRoutesIT {
  @Test
  void bothAcceptedHostsShareOneAddressAndOneToolSetAndTheAddressSurvivesLosingEitherHost() throws Exception {
    var air = new FakeDesktop.Air();
    try (var world = new TeamWorld(); var alice = world.start("routes-admin"); var bob = world.start("routes-host");
        var carol = world.start("routes-client"); var a = new FakeDesktop(alice, air, 'A');
        var b = new FakeDesktop(bob, air, 'B'); var c = new FakeDesktop(carol, air, 'C')) {
      a.attached(alice);
      b.attached(bob);
      c.attached(carol);
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      world.signIn(carol, "carol");
      world.makeClient("bob");
      world.makeClient("carol");
      for (var home : List.of(alice, bob, carol)) home.bean(OrgLogs.class).sync(world.org);
      TeamFixtures.endpoint(alice, "source", "source-db");
      var shares = alice.bean(Shares.class);
      var root = shares.create("source", world.org, null, "Development", "remote", List.of(),
          List.of(new Shares.Offered("source-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null,
          new Distribution.Audience("people", List.of(), List.of("bob@acme.test", "carol@acme.test")), List.of(
              new Distribution.Participant("alice@acme.test", "host"), new Distribution.Participant("bob@acme.test", "host"),
              new Distribution.Participant("carol@acme.test", "client")));
      var adminRoute = shares.list().stream().filter(s -> root.id().equals(s.root()) && "remote".equals(s.mode()))
          .findFirst().orElseThrow();
      var first = TeamFixtures.approve(alice, adminRoute.id(), TeamFixtures.accept(world, carol, "carol"));
      var received = carol.bean(ReceivedShares.class);
      String slug = "grshare-development";
      var snapshots = carol.bean(EndpointSnapshotService.class);
      TestCore.await(() -> snapshots.bySlug(slug).stream().flatMap(e -> e.pairs().stream())
          .anyMatch(p -> p.tool().name().endsWith("sql_query")), "the first host to publish its tool");
      var original = snapshots.bySlug(slug).orElseThrow();
      var connection = original.connections().getFirst().config();
      var tools = carol.bean(EndpointTools.class);
      var row = tools.list(slug).stream().filter(g -> connection.name().equals(g.connection()))
          .flatMap(g -> g.tools().stream()).filter(t -> t.name().endsWith("sql_query")).findFirst().orElseThrow();
      var registry = carol.bean(ConnectorRegistry.class);
      var call = new ToolCall("call", row.name(), connection.name(), TeamsJson.object(), null);
      var approved = registry.connectorFor(connection).orElseThrow().describeAction(call, connection).payload();
      assertThat(approved.path("grant").asString()).isEqualTo(first.id());
      tools.setMode(slug, row.toolKey(), connection.name(), Mode.OFF, row.definitionHash(), null, row.version(), "test");

      var copy = TeamFixtures.approve(alice, root.id(), TeamFixtures.accept(world, bob, "bob"));
      var copies = bob.bean(ReceivedShares.class);
      TestCore.await(() -> copies.list().stream().anyMatch(r -> copy.id().equals(r.id())
          && (r.copy() != null && r.copy().endpoint() != null || "ready".equals(r.state()))), "the assigned host's copy");
      var incoming = copies.list().stream().filter(r -> copy.id().equals(r.id())).findFirst().orElseThrow();
      if (incoming.copy().endpoint() == null) {
        var preview = copies.copyPreview(copy.id());
        copies.addCopy(copy.id(), "host-data", preview.path("version").asLong(), preview.path("hash").asString());
      }
      var held = bob.bean(ShareStore.class).grant(copy.id()).orElseThrow();
      var hostEndpoint = copies.list().stream().filter(r -> copy.id().equals(r.id())).findFirst().orElseThrow().copy().endpoint();
      var child = bob.bean(Shares.class).publishAssignedRoute(hostEndpoint, world.org, root.id(), copy.id(),
          bob.bean(ReceivedGrants.class).distribution(held), held.expiresAt());
      var next = TeamFixtures.approve(bob, child.id(), TeamFixtures.accept(world, carol, "carol"));
      TestCore.await(() -> received.list().stream().anyMatch(r -> next.id().equals(r.grant())
          && "standby".equals(r.state()) && r.endpoints().equals(List.of(slug))), "the second host to become a standby");
      assertThat(snapshots.bySlug(slug + "-2")).isEmpty();
      assertThat(snapshots.bySlug(slug).orElseThrow().connections()).hasSize(1);

      var remote = carol.bean(RemoteSessions.class);
      var rendezvous = carol.bean(PeerRendezvous.class);
      remote.carrier((target, timeout) -> {
        if (target.id().equals(first.id())) throw new PeerUnavailable("host-offline", "The primary is offline");
        return rendezvous.open(target, timeout);
      });
      remote.close(first.id(), "The primary went offline");
      assertThatThrownBy(() -> remote.refresh(first.id(), java.time.Duration.ofSeconds(5)))
          .isInstanceOf(PeerUnavailable.class);

      TestCore.await(() -> snapshots.bySlug(slug).stream().flatMap(e -> e.connections().stream())
          .anyMatch(k -> next.id().equals(k.config().string("/grant"))), "the surviving host to take over the existing connection");
      var after = snapshots.bySlug(slug).orElseThrow();
      assertThat(after.id()).isEqualTo(original.id());
      assertThat(after.connections()).singleElement().satisfies(k -> assertThat(k.config().id()).isEqualTo(connection.id()));
      TestCore.await(() -> tools.list(slug).stream().flatMap(g -> g.tools().stream())
          .anyMatch(t -> t.name().equals(row.name()) && "off".equalsIgnoreCase(t.mode())), "the local Off rule to survive");
      var replacement = snapshots.bySlug(slug).orElseThrow().connections().getFirst().config();
      var context = mock(ExecContext.class);
      when(context.approved()).thenReturn(true);
      when(context.approvedPayload()).thenReturn(Optional.of(approved));
      assertThatThrownBy(() -> registry.connectorFor(replacement).orElseThrow().execute(call, replacement, null, context))
          .isInstanceOf(ConnectorException.class).hasMessageContaining("different host");
      when(context.approvedPayload()).thenReturn(Optional.empty());
      when(context.approvalId()).thenReturn(Optional.of("ap_test"));
      assertThatThrownBy(() -> registry.connectorFor(replacement).orElseThrow().execute(call, replacement, null, context))
          .isInstanceOf(ConnectorException.class).hasMessageContaining("does not identify the host");
      received.remove(first.id());
      received.remove(next.id());
      TestCore.await(() -> snapshots.bySlug(slug).isEmpty(), "the last host to release the endpoint");
    }
  }
}
