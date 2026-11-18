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

      // Bob shares an endpoint of his own with Erin, a colleague of the company's domain who isn't a member yet.
      // His prompt says what approving does beyond the share, and his computer signs her in with the computer she
      // asked from.
      TeamFixtures.endpoint(bob, "stage-share", "stage-db");
      Shares bobs = bob.bean(Shares.class);
      Shares.Share share = bobs.create("stage-share", org, null, "Stage analytics", "remote", List.of(
          new Shares.Invitee("erin@acme.test", false), new Shares.Invitee("gina@acme.test", false)), List.of(
              new Shares.Offered("stage-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null);
      DeviceKey erin = DeviceKey.generate(world.random);
      world.request(share.id(), erin, "erin", "req_erin00000041");
      assertThat(world.logs.state(org).member("test:erin")).isFalse();
      Shares.Request shown = bobs.request(share.id(), "req_erin00000041");
      assertThat(shown.problem()).isNull();
      assertThat(shown.joinsOrg()).isEqualTo("Acme");
      assertThat(shown.joinsTeam()).isNull();
      TeamActions actions = bob.bean(TeamActions.class);
      TeamActions.Described asked = actions.describe(approving(share.id(), "req_erin00000041"));
      assertThat(asked.text()).startsWith("share “Stage analytics” with erin@acme.test, who becomes a member of "
          + "“Acme”: ");
      actions.run(approving(share.id(), "req_erin00000041"), asked.confirmed());
      OrgState.Member admitted = world.logs.state(org).members().get("test:erin");
      assertThat(admitted.how()).as("admitted through the share").isEqualTo("offer");
      assertThat(admitted.device()).isEqualTo(erin.id());
      assertThat(admitted.external()).isFalse();
      assertThat(world.logs.org(org).entries.getLast().op()).as("signed by the host's computer alone").hasSize(1);
      assertThat(com.gaterook.teams.protocol.OrgOperation.parse(world.logs.org(org).entries.getLast().op()
          .getFirst()).signer()).isEqualTo(bobsDevice);
      // A member's later request says nothing about joining.
      DeviceKey erinsLaptop = DeviceKey.generate(world.random);
      world.request(share.id(), erinsLaptop, "erin", "req_erin00000042");
      assertThat(bobs.request(share.id(), "req_erin00000042").joinsOrg()).isNull();

      // Once the organization keeps admission to its admins, a host's computer admits nobody: the request waits
      // with the reason, and nothing can be confirmed.
      alice.bean(Organizations.class).update(org, null, null, "none");
      bob.bean(OrgLogs.class).sync(org);
      DeviceKey gina = DeviceKey.generate(world.random);
      world.request(share.id(), gina, "gina", "req_gina00000043");
      assertThat(bobs.request(share.id(), "req_gina00000043").problem()).contains("gina@acme.test isn't a member "
          + "of Acme").contains("An admin invites them");
      assertThatThrownBy(() -> actions.describe(approving(share.id(), "req_gina00000043")))
          .isInstanceOf(ProblemException.class).hasMessageContaining("isn't a member");
      assertThat(world.logs.state(org).member("test:gina")).isFalse();

      // An admin's computer admits through its own share whatever that setting says, and gives a place in a team.
      Organizations alices = alice.bean(Organizations.class);
      Organizations.Team team = alices.createTeam(org, "Platform");
      TeamFixtures.endpoint(alice, "team-share", "team-db");
      Shares shares = alice.bean(Shares.class);
      Shares.Share forTeam = shares.create("team-share", org, team.id(), "Platform data", "remote", List.of(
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
      assertThat(after.teamRole(team.id(), "test:hank")).isEqualTo("member");
      assertThat(world.problems).isEmpty();
    }
  }
}
