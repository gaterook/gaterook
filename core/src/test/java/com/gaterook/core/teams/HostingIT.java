package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.FakeConnectors;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * The organization's roles (docs/teams.md §6, the owner's decisions of 2026-11-18 and 2026-11-20): an admin gives a
 * copy only to a host, whose computer accepted the role; the host serves it by remote access to a team it is in, to
 * people already in that team, so the credentials stay on the host's computer; a share of the whole organization is
 * an admin's; a client receives no copy and offers nothing.
 */
class HostingIT {

  @Test
  void anAdminsCopyGoesToTheHostWhichServesItToTheClients() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore alice = world.start("hosting-alice");
        TestCore bob = world.start("hosting-bob"); TestCore carol = world.start("hosting-carol");
        FakeDesktop aliceDesktop = new FakeDesktop(alice, air, 'A'); FakeDesktop bobDesktop = new FakeDesktop(bob, air,
            'B'); FakeDesktop carolDesktop = new FakeDesktop(carol, air, 'C')) {
      aliceDesktop.attached(alice);
      bobDesktop.attached(bob);
      carolDesktop.attached(carol);
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      world.signIn(carol, "carol");
      // Alice administers; Carol is a client; Bob becomes a host below.
      world.makeClient("carol");
      for (TestCore each : List.of(alice, bob, carol)) {
        each.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      }
      TestCore.await(() -> alice.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected()
          && carol.bean(TeamEvents.class).connected(), "the realtime channels");

      // Alice offers a copy to Bob and Carol, and both ask for it.
      TeamFixtures.endpoint(alice, "dev-share", "dev-db");
      Shares shares = alice.bean(Shares.class);
      Shares.Share copy = shares.create("dev-share", world.org, null, "Dev data", "copy", List.of(
          new Shares.Invitee("bob@acme.test", false), new Shares.Invitee("carol@acme.test", false)), List.of(
              new Shares.Offered("dev-db", "sql_query", "READ_ONLY")), null, "confirm", null, null);
      String bobRequest = TeamFixtures.accept(world, bob, "bob");
      String carolRequest = TeamFixtures.accept(world, carol, "carol");

      // Carol is a client: her request can't be approved, since only a host gets credentials.
      Shares.Request carols = shares.request(copy.id(), carolRequest);
      assertThat(carols.problem()).contains("A copy goes only to a host");
      assertThatThrownBy(() -> shares.approve(copy.id(), carolRequest, carols.device(), carols.email()))
          .isInstanceOf(ProblemException.class).hasMessageContaining("only to a host");

      // Bob becomes a host of the organization on his computer; then his request is approved and the copy arrives.
      assertThat(shares.request(copy.id(), bobRequest).problem()).as("not a host yet").isNotNull();
      // A role that another computer of his holds doesn't make this one a host: credentials go only to the computer
      // the organization's history attests.
      com.gaterook.teams.protocol.DeviceKey laptop = com.gaterook.teams.protocol.DeviceKey.generate(world.random);
      world.enroll(laptop, "bob");
      world.makeClient("bob");
      com.gaterook.core.teams.internal.OrgLogs alicesLogs = alice.bean(com.gaterook.core.teams.internal.OrgLogs.class);
      alicesLogs.sync(world.org);
      alice.bean(Proxies.class).designate(world.org, Organizations.memberId("test:bob"), List.of("serve"), null, null,
          laptop.id());
      world.logs.append(world.org, world.logs.sign(world.org, com.gaterook.teams.protocol.OrgOperation.Op.HOST_ACCEPT,
          TeamsJson.object().put("designation", world.logs.state(world.org).hosts().get("test:bob").designation())
              .put("device", laptop.id()), com.gaterook.teams.protocol.OrgSigner.of(laptop)));
      alicesLogs.sync(world.org);
      assertThat(alicesLogs.trusted(world.org).orElseThrow().hosts().get("test:bob").holder()).isEqualTo(laptop.id());
      Shares.Request onAnotherComputer = shares.request(copy.id(), bobRequest);
      assertThat(onAnotherComputer.problem()).contains("A copy goes only to a host").contains("on the computer "
          + "that asks");
      assertThatThrownBy(() -> shares.approve(copy.id(), bobRequest, onAnotherComputer.device(),
          onAnotherComputer.email())).isInstanceOf(ProblemException.class).hasMessageContaining("only to a host");
      TeamFixtures.host(world, alice, bob, "bob");
      carol.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      Shares.Grant grant = TeamFixtures.approve(alice, copy.id(), bobRequest);
      ReceivedShares received = bob.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())
          && "ready".equals(r.state())), "the package to reach the host");
      ObjectNode shown = received.copyPreview(grant.id());
      received.addCopy(grant.id(), "alice-dev", shown.path("version").asLong(), shown.path("hash").asString());
      assertThat(received.list().stream().filter(r -> r.id().equals(grant.id())).findFirst().orElseThrow().copy()
          .hosted()).as("held as a host: it serves the clients by remote access").isTrue();

      // Bob and Carol are in the team Platform, where Bob shares (the owner's decision of 2026-11-20).
      String platform = TeamFixtures.team(world, alice, "Platform", "bob", "carol");
      for (TestCore each : List.of(bob, carol)) {
        each.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      }

      // The host serves it on by remote access only, to a team it is in: never to the whole organization.
      Shares hostShares = bob.bean(Shares.class);
      assertThatThrownBy(() -> hostShares.create("alice-dev", world.org, platform, "Dev data", "copy",
          List.of(new Shares.Invitee("carol@acme.test", false)), List.of(new Shares.Offered(
              connection(bob, "alice-dev"), "sql_query", "READ_ONLY")), null, "confirm", null, null))
          .hasMessageContaining("only an admin");
      assertThatThrownBy(() -> hostShares.create("alice-dev", world.org, null, "Dev data", "remote",
          List.of(new Shares.Invitee("carol@acme.test", false)), List.of(new Shares.Offered(
              connection(bob, "alice-dev"), "sql_query", "READ_ONLY")), null, "confirm", null, null))
          .hasMessageContaining("Sharing with the whole of Acme takes an admin");
      // Who approves a copy's calls isn't the teammate's to say, and the copy goes to people it was given for only.
      assertThatThrownBy(() -> hostShares.create("alice-dev", world.org, platform, "Dev data", "remote",
          List.of(new Shares.Invitee("carol@acme.test", false)), List.of(new Shares.Offered(
              connection(bob, "alice-dev"), "sql_query", "READ_ONLY")), null, "confirm", "recipient", null))
          .hasMessageContaining("its calls that need approval wait for you");
      assertThatThrownBy(() -> hostShares.create("alice-dev", world.org, platform, "Dev data", "remote",
          List.of(new Shares.Invitee("dave@acme.test", false)), List.of(new Shares.Offered(
              connection(bob, "alice-dev"), "sql_query", "READ_ONLY")), null, "confirm", null, null))
          .hasMessageContaining("isn't a member");
      Shares.Share served = hostShares.create("alice-dev", world.org, platform, "Dev data", "remote",
          List.of(new Shares.Invitee("carol@acme.test", false)), List.of(new Shares.Offered(
              connection(bob, "alice-dev"), "sql_query", "READ_ONLY")), null, "confirm", null, null);
      String carolsAccess = TeamFixtures.accept(world, carol, "carol");
      Shares.Grant through = TeamFixtures.approve(bob, served.id(), carolsAccess);
      ReceivedShares carolReceived = carol.bean(ReceivedShares.class);
      TestCore.await(() -> carolReceived.list().stream().anyMatch(r -> r.id().equals(through.id())),
          "the host's approval to reach Carol");
      TeamFixtures.emptyEndpoint(carol, "my-dev");
      ReceivedShares.Added added = carolReceived.use(through.id(), "my-dev", null);
      assertThat(added.tools()).as("the copy's tool, served by the host").isPositive();

      // Carol's call runs on Bob's computer, with the copy's credentials, which Carol's computer never holds.
      int before = FakeConnectors.EXECUTIONS.size();
      PlaygroundService.CallResult read = carol.bean(PlaygroundService.class).call("my-dev", "dev_sql_query",
          TeamsJson.object().put("host_connection", connection(bob, "alice-dev")).put("sql", "select 1"),
          PlaygroundService.LEGACY);
      assertThat(read.isError()).as(read.text()).isFalse();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      assertThat(carol.jdbc().queryForObject("select count(*) from team_copy", Integer.class)).isZero();

      // Alice withdraws Bob's role: his computer hears it, and the copy is served to nobody any more.
      alice.bean(Proxies.class).withdraw(world.org, Organizations.memberId("test:bob"));
      TestCore.await(() -> !bob.bean(Proxies.class).hosts(world.org, null), "Bob's computer to stop hosting");
      PlaygroundService.CallResult after = carol.bean(PlaygroundService.class).call("my-dev", "dev_sql_query",
          TeamsJson.object().put("host_connection", connection(bob, "alice-dev")).put("sql", "select 2"),
          PlaygroundService.LEGACY);
      assertThat(after.isError()).as("served by nobody once the role ended").isTrue();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);

      // A client offers nothing of her own.
      TeamFixtures.endpoint(carol, "carol-share", "carol-db");
      assertThatThrownBy(() -> TeamFixtures.share(carol, "carol-share", "carol-db", "Carol's", "bob@acme.test",
          "host")).hasMessageContaining("Clients use what hosts and admins share");
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void aTeammateServedACopyThatEndsHearsWhyItsToolsLeft() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore alice = world.start("hosted-end-alice");
        TestCore bob = world.start("hosted-end-bob"); TestCore carol = world.start("hosted-end-carol");
        FakeDesktop aliceDesktop = new FakeDesktop(alice, air, 'A'); FakeDesktop bobDesktop = new FakeDesktop(bob, air,
            'B'); FakeDesktop carolDesktop = new FakeDesktop(carol, air, 'C')) {
      aliceDesktop.attached(alice);
      bobDesktop.attached(bob);
      carolDesktop.attached(carol);
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      world.signIn(carol, "carol");
      // Alice administers; Carol is a client; Bob becomes a host below.
      world.makeClient("carol");
      for (TestCore each : List.of(alice, bob, carol)) {
        each.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      }
      TestCore.await(() -> alice.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected()
          && carol.bean(TeamEvents.class).connected(), "the realtime channels");

      // Alice's copy goes to Bob, the host, who serves it to Carol by remote access.
      TeamFixtures.endpoint(alice, "dev-share", "dev-db");
      Shares shares = alice.bean(Shares.class);
      Shares.Share copy = shares.create("dev-share", world.org, null, "Dev data", "copy", List.of(
          new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("dev-db", "sql_query",
              "READ_ONLY")), null, "confirm", null, null);
      String bobRequest = TeamFixtures.accept(world, bob, "bob");
      TeamFixtures.host(world, alice, bob, "bob");
      carol.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      Shares.Grant grant = TeamFixtures.approve(alice, copy.id(), bobRequest);
      ReceivedShares received = bob.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())
          && "ready".equals(r.state())), "the package to reach the host");
      ObjectNode shown = received.copyPreview(grant.id());
      received.addCopy(grant.id(), "alice-dev", shown.path("version").asLong(), shown.path("hash").asString());
      String copied = connection(bob, "alice-dev");
      // Bob serves it to Carol in the team Platform, where both are: a host shares with a team it is in.
      String platform = TeamFixtures.team(world, alice, "Platform", "bob", "carol");
      for (TestCore each : List.of(bob, carol)) {
        each.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      }
      Shares.Share served = bob.bean(Shares.class).create("alice-dev", world.org, platform, "Dev data", "remote",
          List.of(new Shares.Invitee("carol@acme.test", false)), List.of(new Shares.Offered(copied, "sql_query",
              "READ_ONLY")), null, "confirm", null, null);
      Shares.Grant through = TeamFixtures.approve(bob, served.id(), TeamFixtures.accept(world, carol, "carol"));
      ReceivedShares carolReceived = carol.bean(ReceivedShares.class);
      TestCore.await(() -> carolReceived.list().stream().anyMatch(r -> r.id().equals(through.id())),
          "the host's approval to reach Carol");
      TeamFixtures.emptyEndpoint(carol, "my-dev");
      carolReceived.use(through.id(), "my-dev", null);
      PlaygroundService playground = carol.bean(PlaygroundService.class);
      ObjectNode args = TeamsJson.object().put("host_connection", copied).put("sql", "select 1");
      assertThat(playground.call("my-dev", "dev_sql_query", args, PlaygroundService.LEGACY).isError()).isFalse();

      // What Carol's share offers is what her calls may hear about on Bob's computer, and nothing else.
      com.gaterook.core.teams.internal.TeamPrincipals principals = bob.bean(
          com.gaterook.core.teams.internal.TeamPrincipals.class);
      assertThat(principals.offered(com.gaterook.core.platform.Caller.Kind.TEAM_PEER, through.id(), "sql_query"))
          .isTrue();
      assertThat(principals.offered(com.gaterook.core.platform.Caller.Kind.TEAM_PEER, through.id(), "sql_execute"))
          .isFalse();
      assertThat(principals.offered(com.gaterook.core.platform.Caller.Kind.LOCAL_TOKEN, through.id(), "sql_query"))
          .isFalse();

      // Alice revokes the copy: Bob's computer wipes it and ends what it served of it. A call made meanwhile is
      // answered with why, never as a tool that doesn't exist.
      int before = FakeConnectors.EXECUTIONS.size();
      shares.revokeGrant(grant.id());
      PlaygroundService.CallResult atOnce = playground.call("my-dev", "dev_sql_query", args, PlaygroundService.LEGACY);
      assertThat(atOnce.text()).doesNotContain("Unknown tool");
      TestCore.await(() -> carolReceived.list().stream().anyMatch(r -> r.id().equals(through.id())
          && "revoked".equals(r.state())), "the served share to end on Carol's computer");
      PlaygroundService.CallResult after = playground.call("my-dev", "dev_sql_query", args, PlaygroundService.LEGACY);
      assertThat(after.isError()).isTrue();
      assertThat(after.text()).isEqualTo("dev_sql_query left this endpoint: “Dev data” was revoked by bob@acme.test. "
          + "Not executed.");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void aShareOfSomebodyWhoIsNoLongerAnAdminStopsAtOnce() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore bob = world.start("demoted-bob");
        TestCore carol = world.start("demoted-carol"); FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B');
        FakeDesktop carolDesktop = new FakeDesktop(carol, air, 'C')) {
      bobDesktop.attached(bob);
      carolDesktop.attached(carol);
      world.signIn(bob, "bob");
      world.signIn(carol, "carol");
      world.makeClient("carol");
      for (TestCore each : List.of(bob, carol)) {
        each.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      }
      TestCore.await(() -> bob.bean(TeamEvents.class).connected() && carol.bean(TeamEvents.class).connected(),
          "the realtime channels");

      // Bob, an admin, shares an endpoint of his own with Carol, who uses it.
      TeamFixtures.endpoint(bob, "dev-share", "dev-db");
      Shares.Share share = bob.bean(Shares.class).create("dev-share", world.org, null, "Dev data", "remote",
          List.of(new Shares.Invitee("carol@acme.test", false)), List.of(new Shares.Offered("dev-db", "sql_query",
              "READ_ONLY")), null, "confirm", null, null);
      Shares.Grant grant = TeamFixtures.approve(bob, share.id(), TeamFixtures.accept(world, carol, "carol"));
      ReceivedShares carolReceived = carol.bean(ReceivedShares.class);
      TestCore.await(() -> carolReceived.list().stream().anyMatch(r -> r.id().equals(grant.id())),
          "Bob's approval to reach Carol");
      TeamFixtures.emptyEndpoint(carol, "my-dev");
      carolReceived.use(grant.id(), "my-dev", null);
      PlaygroundService playground = carol.bean(PlaygroundService.class);
      ObjectNode args = TeamsJson.object().put("host_connection", "dev-db").put("sql", "select 1");
      assertThat(playground.call("my-dev", "dev_sql_query", args, PlaygroundService.LEGACY).isError()).isFalse();

      // Bob is an admin no more, and a share of the whole organization is an admin's (the owner's decision of
      // 2026-11-20): the share he made stops at once, on both computers. His serves nothing of it, and Carol's uses it
      // no more.
      world.makeClient("bob");
      for (TestCore each : List.of(bob, carol)) {
        each.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      }
      assertThat(bob.bean(com.gaterook.core.teams.internal.GrantGate.class).refusal(grant.id(), true))
          .contains(com.gaterook.core.teams.internal.GrantGate.Refusal.SHARE_UNAVAILABLE);
      assertThat(carol.bean(com.gaterook.core.teams.internal.ReceivedGrants.class).sourced(
          carol.bean(com.gaterook.core.teams.internal.ShareStore.class).grant(grant.id()).orElseThrow())).isFalse();
      int before = FakeConnectors.EXECUTIONS.size();
      assertThat(playground.call("my-dev", "dev_sql_query", args, PlaygroundService.LEGACY).isError()).isTrue();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);
    }
  }

  /** The name of the connection a received copy put on endpoint {@code slug}. */
  private static String connection(TestCore core, String slug) {
    return core.bean(com.gaterook.core.endpoints.EndpointSnapshotService.class).bySlug(slug).orElseThrow()
        .connections().getFirst().config().name();
  }
}
