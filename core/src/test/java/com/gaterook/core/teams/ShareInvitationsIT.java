package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Jws;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The invitations of a share that wait for their people (docs/teams.md §8): read from the Team Service each time, of
 * the addresses the host's own signed offer names only, and withdrawn by signing the offer again without the address.
 */
class ShareInvitationsIT {

  private static final List<Shares.Offered> QUERY = List.of(new Shares.Offered("stage-db", "sql_query", "READ_ONLY"));

  @Test
  void theInvitationsThatWaitAreTheOnesNobodyAnsweredYet() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore alice = world.start("invitations-alice")) {
      world.signIn(alice, "alice");
      TeamFixtures.endpoint(alice, "stage-share", "stage-db");
      Shares shares = alice.bean(Shares.class);
      Shares.Share share = shares.create("stage-share", world.org, null, "Stage analytics", "remote", List.of(
          new Shares.Invitee("erin@acme.test", false), new Shares.Invitee("gina@acme.test", false),
          new Shares.Invitee("hank@acme.test", false), new Shares.Invitee("ivan@partner.test", true)), QUERY,
          "anytime", "confirm", "host", null);

      List<Shares.Invitation> all = shares.invitations();
      assertThat(all).extracting(Shares.Invitation::address).containsExactlyInAnyOrder("erin@acme.test",
          "gina@acme.test", "hank@acme.test", "ivan@partner.test");
      Shares.Invitation erin = all.stream().filter(i -> i.address().equals("erin@acme.test")).findFirst()
          .orElseThrow();
      assertThat(erin.id()).isEqualTo(world.invitation(share.id(), "erin@acme.test"));
      assertThat(erin.share()).isEqualTo(share.id());
      assertThat(erin.external()).isFalse();
      assertThat(erin.expiresAt()).isBetween(Instant.now().plus(Duration.ofDays(13)),
          Instant.now().plus(Duration.ofDays(15)));
      assertThat(all.stream().filter(i -> i.address().equals("ivan@partner.test")).findFirst().orElseThrow()
          .external()).as("the offer's own mark").isTrue();

      // Erin asked (the service accepted her invitation), Hank declined, Gina's ran out: only Ivan's waits.
      state(world, share.id(), "erin@acme.test").put("state", "accepted");
      state(world, share.id(), "hank@acme.test").put("state", "declined");
      state(world, share.id(), "gina@acme.test").put("expiresAt", Instant.now().minusSeconds(60).toString());
      // The service can't put anybody on the list whom the offer this computer signed doesn't name.
      world.invitations.put("inv_999999999999", TeamsJson.object().put("id", "inv_999999999999")
          .put("share", share.id()).put("address", "mallory@evil.test").put("external", true).put("state", "sent")
          .put("emailState", "sent").put("expiresAt", Instant.now().plus(Duration.ofDays(14)).toString()));
      assertThat(shares.invitations()).extracting(Shares.Invitation::address).containsExactly("ivan@partner.test");

      // A share that was stopped invites nobody any more.
      shares.revoke(share.id());
      assertThat(shares.invitations()).isEmpty();
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void withdrawingAnInvitationSignsTheOfferAgainWithoutThatAddress() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore alice = world.start("withdraw-alice")) {
      world.signIn(alice, "alice");
      TeamFixtures.endpoint(alice, "stage-share", "stage-db");
      Shares shares = alice.bean(Shares.class);
      Shares.Share share = shares.create("stage-share", world.org, null, "Stage analytics", "remote", List.of(
          new Shares.Invitee("erin@acme.test", false), new Shares.Invitee("gina@acme.test", false)), QUERY,
          "anytime", "confirm", "host", null);
      ObjectNode before = payload(world.offers.get(share.id()));
      String gina = world.invitation(share.id(), "gina@acme.test");

      // In the same second as the share was made: the new offer is still newer than the one the service holds.
      shares.withdraw(share.id(), gina);
      assertThat(world.offerUpdates).containsExactly(share.id());
      ObjectNode after = payload(world.offers.get(share.id()));
      assertThat(after.path("invitees")).hasSize(1);
      assertThat(after.path("invitees").get(0).path("address").asString()).isEqualTo("erin@acme.test");
      assertThat(after.path("iat").asLong()).isGreaterThan(before.path("iat").asLong());
      // Nothing else the offer says changed.
      for (String member : List.of("share", "mode", "env", "title", "access", "updates", "approvals", "expiresAt",
          "org")) {
        assertThat(after.path(member)).as(member).isEqualTo(before.path(member));
      }
      assertThat(world.invitations.get(gina).path("state").asString()).isEqualTo("cancelled");
      assertThat(shares.invitations()).extracting(Shares.Invitation::address).containsExactly("erin@acme.test");
      assertThat(alice.bean(ShareStore.class).share(share.id()).orElseThrow().offerJws())
          .as("this computer keeps the offer it gave").isEqualTo(world.offers.get(share.id()));

      // A request from the withdrawn address can't be approved any more: the offer no longer names it.
      DeviceKey ginasLaptop = DeviceKey.generate(world.random);
      world.request(share.id(), ginasLaptop, "gina", "req_gina00000051");
      assertThat(shares.request(share.id(), "req_gina00000051").problem())
          .isEqualTo("gina@acme.test wasn't invited to this share.");

      // An invitation that no longer waits isn't withdrawn twice, and the last one can't be: the share stops instead.
      assertThatThrownBy(() -> shares.withdraw(share.id(), gina)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("isn't waiting any more");
      String erin = world.invitation(share.id(), "erin@acme.test");
      assertThatThrownBy(() -> shares.withdraw(share.id(), erin)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("“Stage analytics” invites only erin@acme.test. Stop sharing it instead.");
      assertThat(world.offerUpdates).hasSize(1);
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void withdrawingTheInvitationOfSomebodyWhoAskedLeavesTheirRequest() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore alice = world.start("withdraw-asked-alice")) {
      world.signIn(alice, "alice");
      TeamFixtures.endpoint(alice, "stage-share", "stage-db");
      Shares shares = alice.bean(Shares.class);
      Shares.Share share = shares.create("stage-share", world.org, null, "Stage analytics", "remote", List.of(
          new Shares.Invitee("erin@acme.test", false), new Shares.Invitee("gina@acme.test", false)), QUERY,
          "anytime", "confirm", "host", null);
      // Erin asked: her invitation was accepted, so it no longer waits and has no Withdraw.
      state(world, share.id(), "erin@acme.test").put("state", "accepted");
      String erin = world.invitation(share.id(), "erin@acme.test");
      assertThatThrownBy(() -> shares.withdraw(share.id(), erin)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("isn't waiting any more");
      // Withdrawing Gina's keeps Erin in the offer, so her request can still be approved.
      DeviceKey erinsLaptop = DeviceKey.generate(world.random);
      world.request(share.id(), erinsLaptop, "erin", "req_erin00000052");
      shares.withdraw(share.id(), world.invitation(share.id(), "gina@acme.test"));
      assertThat(shares.request(share.id(), "req_erin00000052").problem()).isNull();
      assertThat(TeamFixtures.approve(alice, share.id(), "req_erin00000052").email()).isEqualTo("erin@acme.test");
      assertThat(world.problems).isEmpty();
    }
  }

  /** The invitation of {@code address} to {@code share} as the fake service holds it. */
  private static ObjectNode state(TeamWorld world, String share, String address) {
    return world.invitations.get(world.invitation(share, address));
  }

  private static ObjectNode payload(String jws) {
    JsonNode p = TeamsJson.parseObject(Jws.parse(jws, 16384).payload(), 16384, "offer");
    return (ObjectNode) p;
  }
}
