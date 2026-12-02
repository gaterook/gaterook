package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.connections.ConnectionConfigs;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.endpoints.TokenService;
import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import java.util.function.BooleanSupplier;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * A new revision of a share an admin manages ends every grant of it and offers it again (docs/teams.md §6). The person
 * keeps what they set up meanwhile: the endpoint the first approval made, with the token their AI app has, and the
 * share's connection in the endpoints they put it in. The grant they accept next takes them over, and nothing runs
 * between the two grants (before 2026-11-21, an AI app lost its endpoint at every revision).
 */
class ShareRevisionRouteIT {

  private static final String TOOL = "development_sql_query";
  private static final String CHANGED = "“Development” changed: alice@acme.test changed who uses it or how it runs, so "
      + "this computer asks again";

  @Test
  void theGrantOfANewRevisionTakesOverTheEndpointAnAiAppUses() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore alice = world.start("revision-alice");
        TestCore bob = world.start("revision-bob"); FakeDesktop aliceDesktop = new FakeDesktop(alice, air, 'A');
        FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B')) {
      Setup s = setUp(world, alice, bob, aliceDesktop, bobDesktop);
      TokenService tokens = bob.bean(TokenService.class);
      TokenService.Issued app = tokens.issue(s.made, "bobs-ai-app", null, "An AI app of Bob's");
      TeamFixtures.emptyEndpoint(bob, "bobs-work");
      s.received.use(s.first.id(), "bobs-work", null);
      assertThat(s.read("bobs-work").isError()).isFalse();

      // Alice leaves the approval of changes to Bob's computer: revision 2, which ends Bob's grant on both computers.
      assertThat(s.shares.update(s.root.id(), "recipient", null, null).revision()).isEqualTo(2);
      TestCore.await(() -> s.bobs.grant(s.first.id()).filter(g -> "revoked".equals(g.state())).isPresent(),
          "Bob's computer to end the grant of revision 1");
      assertThat(s.bobs.grant(s.first.id()).orElseThrow().endReason()).isEqualTo("share-roles-changed");

      // His endpoints stay as he set them up, with the share's connection in them and his AI app's token; its tools
      // run nothing meanwhile, and say why.
      assertThat(s.snapshots.bySlug(s.made)).map(EndpointSnapshot::id).contains(s.endpointId);
      assertThat(s.configs.byName(s.connection)).isPresent();
      for (String slug : List.of(s.made, "bobs-work")) {
        PlaygroundService.CallResult refused = s.read(slug);
        assertThat(refused.isError()).as(slug).isTrue();
        assertThat(refused.text()).as(slug).contains(CHANGED);
      }
      assertThat(tokens.list(s.made)).filteredOn(t -> t.id().equals(app.id())).singleElement()
          .satisfies(t -> assertThat(t.state()).isEqualTo("active"));
      // The Team Service still offers him the share: the route waits for the grant he accepts next.
      Thread.sleep(6_000);
      assertThat(s.configs.byName(s.connection)).isPresent();

      // A grant of another share of Alice's takes nothing of it: it brings an endpoint and a connection of its own.
      TeamFixtures.endpoint(alice, "other-data", "other-db");
      Shares.Share staging = s.shares.create("other-data", world.org, null, "Staging", "remote", List.of(),
          List.of(new Shares.Offered("other-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null,
          new Distribution.Audience("people", List.of(), List.of("bob@acme.test")),
          List.of(new Distribution.Participant("alice@acme.test", "host"),
              new Distribution.Participant("bob@acme.test", "client")));
      Shares.Grant other = TeamFixtures.approve(alice, staging.id(), acceptOffer(s.received, staging.id()));
      TestCore.await(() -> s.received.list().stream().anyMatch(r -> other.id().equals(r.grant())
          && "added".equals(r.state())), "the endpoint of the other share");
      ReceivedShares.Received otherUsed = s.received.list().stream().filter(r -> other.id().equals(r.grant()))
          .findFirst().orElseThrow();
      assertThat(otherUsed.connection()).isNotEqualTo(s.connection);
      assertThat(otherUsed.endpoints()).doesNotContain(s.made, "bobs-work");
      assertThat(s.bobs.grant(s.first.id()).orElseThrow().connectionId()).isNotNull();

      // Bob accepts revision 2, and Alice's computer lets him in by itself: the new grant takes over the route.
      TestCore.await(() -> s.received.offers().stream().anyMatch(o -> o.share().equals(s.root.id())),
          "the share to be offered to Bob again");
      Shares.Grant second = TeamFixtures.approve(alice, s.root.id(), TeamFixtures.accept(world, bob, "bob"));
      TestCore.await(() -> !s.read(s.made).isError(), "Bob's AI app to read through revision 2");
      assertThat(s.read("bobs-work").isError()).isFalse();
      assertThat(s.snapshots.bySlug(s.made)).map(EndpointSnapshot::id).contains(s.endpointId);
      ReceivedShares.Received now = s.received.list().stream().filter(r -> second.id().equals(r.grant())).findFirst()
          .orElseThrow();
      assertThat(now.state()).isEqualTo("added");
      assertThat(now.connection()).isEqualTo(s.connection);
      assertThat(now.endpoints()).containsExactlyInAnyOrder(s.made, "bobs-work");
      assertThat(s.bobs.grant(s.first.id()).orElseThrow().connectionId()).isNull();
      assertThat(tokens.list(s.made)).filteredOn(t -> t.id().equals(app.id())).singleElement()
          .satisfies(t -> assertThat(t.state()).isEqualTo("active"));

      // Clearing the line of revision 1 leaves the route alone: it is revision 2's now.
      s.received.forget(s.first.id());
      assertThat(s.read(s.made).isError()).isFalse();
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void aHeldRouteGoesWhenItsLineIsClearedOrTheNewRevisionLeavesThePersonOut() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore alice = world.start("released-alice");
        TestCore bob = world.start("released-bob"); FakeDesktop aliceDesktop = new FakeDesktop(alice, air, 'A');
        FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B')) {
      Setup s = setUp(world, alice, bob, aliceDesktop, bobDesktop);

      // Revision 2 keeps Bob in, so his computer holds the route; clearing the ended line lets it go at once.
      assertThat(s.shares.update(s.root.id(), "recipient", null, null).revision()).isEqualTo(2);
      TestCore.await(() -> s.bobs.grant(s.first.id()).filter(g -> "revoked".equals(g.state())).isPresent(),
          "Bob's computer to end the grant of revision 1");
      assertThat(s.configs.byName(s.connection)).isPresent();
      s.received.forget(s.first.id());
      assertThat(s.snapshots.bySlug(s.made)).isEmpty();
      assertThat(s.configs.byName(s.connection)).isEmpty();

      // He accepts revision 2: with nothing held, its approval makes the endpoint again.
      Shares.Grant second = TeamFixtures.approve(alice, s.root.id(), TeamFixtures.accept(world, bob, "bob"));
      TestCore.await(() -> s.received.list().stream().anyMatch(r -> second.id().equals(r.grant())
          && "added".equals(r.state())), "the endpoint of revision 2");
      ReceivedShares.Received again = s.received.list().stream().filter(r -> second.id().equals(r.grant()))
          .findFirst().orElseThrow();

      // Revision 3 leaves Bob out: once the Team Service no longer offers him the share, his computer lets the route
      // of revision 2 go, the endpoint its approval made with it.
      TeamActions actions = alice.bean(TeamActions.class);
      TeamActions.Action onlyAlice = new TeamActions.Action("share-audience", s.root.id(), null, null, null, null,
          null, null, null, null, null, null, 2L, null, new Distribution.Audience("people", List.of(),
              List.of("alice@acme.test")));
      assertThat(((Shares.Share) actions.run(onlyAlice, actions.describe(onlyAlice).confirmed())).revision())
          .isEqualTo(3);
      TestCore.await(() -> s.bobs.grant(second.id()).filter(g -> "revoked".equals(g.state())).isPresent(),
          "Bob's computer to end the grant of revision 2");
      awaitLong(() -> s.configs.byName(again.connection()).isEmpty()
          && s.snapshots.bySlug(again.endpoints().getFirst()).isEmpty(), "Bob's computer to let the route go");
      assertThat(world.problems).isEmpty();
    }
  }

  /** Alice's distribution with Bob its client, accepted and added: what each test starts from. */
  private record Setup(Shares shares, Shares.Share root, Shares.Grant first, ReceivedShares received, ShareStore bobs,
      EndpointSnapshotService snapshots, ConnectionConfigs configs, PlaygroundService playground, String made,
      String endpointId, String connection) {

    PlaygroundService.CallResult read(String slug) {
      ObjectNode args = TeamsJson.object().put("host_connection", "dev-db").put("sql", "select 1");
      return playground.call(slug, TOOL, args, PlaygroundService.LEGACY);
    }
  }

  private static Setup setUp(TeamWorld world, TestCore alice, TestCore bob, FakeDesktop aliceDesktop,
      FakeDesktop bobDesktop) throws Exception {
    aliceDesktop.attached(alice);
    bobDesktop.attached(bob);
    world.signIn(alice, "alice");
    world.signIn(bob, "bob");
    for (TestCore each : List.of(alice, bob)) {
      each.bean(OrgLogs.class).sync(world.org);
    }
    TestCore.await(() -> alice.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
        "the realtime channels");
    TeamFixtures.endpoint(alice, "local-data", "dev-db");
    Shares shares = alice.bean(Shares.class);
    Shares.Share root = shares.create("local-data", world.org, null, "Development", "remote", List.of(),
        List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null,
        new Distribution.Audience("people", List.of(), List.of("bob@acme.test")),
        List.of(new Distribution.Participant("alice@acme.test", "host"),
            new Distribution.Participant("bob@acme.test", "client")));
    Shares.Grant first = TeamFixtures.approve(alice, root.id(), TeamFixtures.accept(world, bob, "bob"));
    ReceivedShares received = bob.bean(ReceivedShares.class);
    PlaygroundService playground = bob.bean(PlaygroundService.class);
    // The approval made an endpoint of Bob's with the share's tools in it.
    TestCore.await(() -> received.list().stream().anyMatch(r -> first.id().equals(r.grant())
        && "added".equals(r.state())), "the endpoint the approval makes");
    ReceivedShares.Received used = received.list().stream().filter(r -> first.id().equals(r.grant())).findFirst()
        .orElseThrow();
    String made = used.endpoints().getFirst();
    assertThat(made).startsWith("grshare-development");
    EndpointSnapshotService snapshots = bob.bean(EndpointSnapshotService.class);
    Setup setup = new Setup(shares, root, first, received, bob.bean(ShareStore.class), snapshots,
        bob.bean(ConnectionConfigs.class), playground, made, snapshots.bySlug(made).orElseThrow().id(),
        used.connection());
    TestCore.await(() -> !setup.read(made).isError(), "Bob's first read through Alice's computer");
    return setup;
  }

  /** The recipient accepts the offer of share {@code share}, confirming with the device they are signed in on. */
  private static String acceptOffer(ReceivedShares received, String share) {
    ReceivedShares.Offer offer = received.offers().stream().filter(o -> o.share().equals(share) && o.problem() == null)
        .findFirst().orElseThrow();
    Teams.SignIn done = received.accept(offer.invitation(), offer.device(), offer.offer(), offer.certificate(), true);
    assertThat(done.state()).isEqualTo("confirmed");
    return received.list().stream().filter(r -> r.share().equals(share) && r.grant() == null).findFirst()
        .orElseThrow().request();
  }

  /** {@link TestCore#await} over half a minute: what waits for the Team Service's word first waits a few seconds. */
  private static void awaitLong(BooleanSupplier condition, String what) {
    for (int i = 0; ; i++) {
      try {
        TestCore.await(condition, what);
        return;
      } catch (AssertionError e) {
        if (i == 2) throw e;
      }
    }
  }
}
