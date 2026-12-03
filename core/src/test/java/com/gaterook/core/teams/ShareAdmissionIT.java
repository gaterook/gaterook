package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * Admission through a share (docs/teams.md §6, §11): approving the request of somebody the organization's history
 * doesn't name yet makes them a member, by an operation the approving computer signs. The prompt says so; an admin's
 * computer may always, a host's only for a colleague of the company's own domain while the organization lets hosts
 * admit, and a place in a team is an admin's or the team admin's to give.
 */
class ShareAdmissionIT {

  private static TeamActions.Action approving(String share, String request) {
    return new TeamActions.Action("approve-request", share, request, null, null, null, null, null, null);
  }

  @Test
  void approvingARequestSignsThePersonIntoTheOrganizationWhenThisComputerMay() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore alice = world.start("admission-alice");
        TestCore bob = world.start("admission-bob")) {
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      // Alice administers; Bob is a host of the whole organization, and no admin.
      TeamFixtures.host(world, alice, bob, "bob");
      String org = world.org;
      String bobsDevice = bob.bean(Teams.class).status().device().id();
      // From here nobody joins by signing in: the people below aren't members until somebody admits them.
      world.joinOnSignIn = false;

      // Bob hosts, and shares in the team Platform, which he is in (the owner's decision of 2026-11-20): never with
      // the whole organization, and only with people already in the team. Only an admin's computer adds people.
      String platform = TeamFixtures.team(world, alice, "Platform", "bob");
      bob.bean(OrgLogs.class).sync(org);
      TeamFixtures.endpoint(bob, "stage-share", "stage-db");
      for (String scope : java.util.Arrays.asList(null, platform)) {
        assertThatThrownBy(() -> bob.bean(Shares.class).create("stage-share", org, scope, "Stage analytics",
            "remote", List.of(new Shares.Invitee("erin@acme.test", false)), List.of(new Shares.Offered("stage-db",
                "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null))
            .isInstanceOf(ProblemException.class).hasMessageContaining(scope == null
                ? "Sharing with the whole of Acme takes an admin"
                : "erin@acme.test isn't in “Platform”. A host shares with people already in the team: only an admin "
                    + "of Acme adds people to it.");
      }
      assertThat(bob.bean(com.gaterook.core.teams.internal.ShareStore.class).shares()).isEmpty();

      // Alice shares an endpoint of hers with Erin, a colleague of the company's domain who isn't a member yet. Her
      // prompt says what approving does beyond the share, and her computer signs Erin in with the computer she asked
      // from.
      TeamFixtures.endpoint(alice, "stage-share", "stage-db");
      Shares alicesShares = alice.bean(Shares.class);
      Shares.Share share = alicesShares.create("stage-share", org, null, "Stage analytics", "remote", List.of(
          new Shares.Invitee("erin@acme.test", false), new Shares.Invitee("gina@acme.test", false)), List.of(
              new Shares.Offered("stage-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null);
      DeviceKey erin = DeviceKey.generate(world.random);
      world.request(share.id(), erin, "erin", "req_erin00000041");
      assertThat(world.logs.state(org).member("test:erin")).isFalse();
      Shares.Request shown = alicesShares.request(share.id(), "req_erin00000041");
      assertThat(shown.problem()).isNull();
      assertThat(shown.joinsOrg()).isEqualTo("Acme");
      assertThat(shown.joinsTeam()).isNull();
      TeamActions actions = alice.bean(TeamActions.class);
      TeamActions.Described asked = actions.describe(approving(share.id(), "req_erin00000041"));
      assertThat(asked.text()).startsWith("share “Stage analytics” with erin@acme.test, who becomes a member of "
          + "“Acme”: ");
      actions.run(approving(share.id(), "req_erin00000041"), asked.confirmed());
      OrgState.Member admitted = world.logs.state(org).members().get("test:erin");
      assertThat(admitted.how()).as("admitted through the share").isEqualTo("offer");
      assertThat(admitted.device()).isEqualTo(erin.id());
      assertThat(admitted.external()).isFalse();
      assertThat(world.logs.org(org).entries.getLast().op()).as("signed by the admin's computer alone").hasSize(1);
      assertThat(com.gaterook.teams.protocol.OrgOperation.parse(world.logs.org(org).entries.getLast().op()
          .getFirst()).signer()).isNotEqualTo(bobsDevice);
      // A member's later request says nothing about joining.
      DeviceKey erinsLaptop = DeviceKey.generate(world.random);
      world.request(share.id(), erinsLaptop, "erin", "req_erin00000042");
      assertThat(alicesShares.request(share.id(), "req_erin00000042").joinsOrg()).isNull();

      // An admin's computer admits through its own share whatever that setting says, and gives a place in a team.
      TeamFixtures.endpoint(alice, "team-share", "team-db");
      Shares shares = alice.bean(Shares.class);
      Shares.Share forTeam = shares.create("team-share", org, platform, "Platform data", "remote", List.of(
          new Shares.Invitee("hank@acme.test", false)), List.of(new Shares.Offered("team-db", "sql_query",
              "READ_ONLY")), "anytime", "confirm", "host", null);
      DeviceKey hank = DeviceKey.generate(world.random);
      world.request(forTeam.id(), hank, "hank", "req_hank00000044");
      TeamActions alicesActions = alice.bean(TeamActions.class);
      TeamActions.Described both = alicesActions.describe(approving(forTeam.id(), "req_hank00000044"));
      assertThat(both.text()).startsWith("share “Platform data” with hank@acme.test, who becomes a member of "
          + "“Acme” and joins the team “Platform”: ");
      alicesActions.run(approving(forTeam.id(), "req_hank00000044"), both.confirmed());
      OrgState after = world.logs.state(org);
      assertThat(after.members().get("test:hank").how()).isEqualTo("offer");
      assertThat(after.teamRole(platform, "test:hank")).isEqualTo("member");
      assertThat(world.problems).isEmpty();
    }
  }
}
