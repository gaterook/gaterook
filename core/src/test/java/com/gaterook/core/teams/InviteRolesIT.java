package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.tuple;

import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.SettingStore;
import com.gaterook.core.teams.internal.InviteRoleStore;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * A role named with an invitation (docs/teams.md §6): the invitation's prompt says it, the inviting admin's computer
 * keeps it under a row MAC, and once the person joins it gives it without asking again: the computer they joined
 * from is designated the host, which they accept there, or joins the admins. A withdrawn invitation takes its role
 * with it, and a record changed outside GateRook gives nothing.
 */
class InviteRolesIT {

  private static TeamActions.Action invite(String org, String address, String team, String role) {
    return new TeamActions.Action("org-admit", null, null, org, null, null, null, null, null,
        new TeamActions.OrgChange("invite", null, null, null, List.of(address), team, null, null, null, null, null,
            null, null, role, null));
  }

  private static TeamActions.Action create(String name) {
    return new TeamActions.Action("org-create", null, null, null, null, null, null, null, null,
        new TeamActions.OrgChange(null, name, "company", false, null, null, null, null, null, null, null, null, null));
  }

  private static Object run(TeamActions actions, TeamActions.Action a) {
    return actions.run(a, actions.describe(a).confirmed());
  }

  /** {@code core}'s person accepts their invitation to {@code org} after looking at who runs it. */
  private static void accepts(TestCore core, String org) {
    Organizations theirs = core.bean(Organizations.class);
    theirs.accept(theirs.invitations().stream().filter(i -> i.org().equals(org)).findFirst().orElseThrow().id(), org,
        theirs.firstContact(org).genesis());
  }

  @Test
  void aRoleNamedWithTheInvitationIsGivenOnceThePersonJoins() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore first = world.start("invite-role-a");
        TestCore second = world.start("invite-role-b"); TestCore third = world.start("invite-role-c")) {
      world.joinOnSignIn = false;
      world.signIn(first, "alice");
      TeamActions alices = first.bean(TeamActions.class);
      Organizations alicesOrgs = first.bean(Organizations.class);
      InviteRoleStore roles = first.bean(InviteRoleStore.class);
      String org = ((Organizations.Created) run(alices, create("Acme"))).org().id();
      Organizations.Team platform = alicesOrgs.createTeam(org, "Platform");

      // The prompt says the role and what it lets the person do; a role no invitation names is refused.
      TeamActions.Action asHost = invite(org, "bob@acme.test", platform.id(), "host");
      assertThat(alices.describe(asHost).text()).isEqualTo("invite bob@acme.test to “Platform” in “Acme” as its "
          + "host: the computer they join from is asked to hold credentials admins give and serve them to clients");
      TeamActions.Action asAdmin = invite(org, "carol@acme.test", null, "admin");
      assertThat(alices.describe(asAdmin).text()).isEqualTo("invite carol@acme.test to “Acme” as an admin: the "
          + "computer they join from signs for “Acme” as an admin's");
      assertThat(alices.describe(invite(org, "dan@acme.test", null, "client")).text())
          .isEqualTo("invite dan@acme.test to “Acme”");
      assertThatThrownBy(() -> alices.describe(invite(org, "dan@acme.test", null, "owner")))
          .isInstanceOf(ProblemException.class).hasMessageContaining("clients, hosts or admins");
      // The digest stands for the role: a prompt shown for a client doesn't run an invitation as a host.
      TeamActions.Described forClient = alices.describe(invite(org, "bob@acme.test", platform.id(), null));
      assertThatThrownBy(() -> alices.run(asHost, forClient.confirmed())).isInstanceOf(ProblemException.class)
          .hasMessageContaining("changed while you were confirming");

      run(alices, asHost);
      run(alices, asAdmin);
      List<Organizations.Waiting> waiting = alicesOrgs.get(org).invitations();
      assertThat(waiting).extracting(Organizations.Waiting::address, Organizations.Waiting::role)
          .containsExactlyInAnyOrder(tuple("bob@acme.test", "host"), tuple("carol@acme.test", "admin"));
      // The roles are this computer's record, under a row MAC, not part of the signed invitations.
      assertThat(first.bean(SettingStore.class).find(InviteRoleStore.KEY).orElseThrow().verified()).isTrue();
      assertThat(alicesOrgs.history(org)).filteredOn(e -> e.op().equals("member.invite")).hasSize(2)
          .allSatisfy(e -> assertThat(e.fields().has("role")).isFalse());

      // Bob accepts: Alice's computer admits him, then designates the computer he joined from as Platform's host,
      // which waits for him to accept it there.
      world.signIn(second, "bob");
      accepts(second, org);
      TestCore.await(() -> world.logs.state(org).hosts().containsKey("test:bob"),
          "Alice's computer designates the computer Bob joined from");
      OrgState after = world.logs.state(org);
      OrgState.HostRole role = after.hosts().get("test:bob");
      assertThat(role.team()).isEqualTo(platform.id());
      assertThat(role.device()).isEqualTo(after.members().get("test:bob").device());
      assertThat(role.roles()).containsExactly("relay", "serve");
      assertThat(role.accepted()).isFalse();
      assertThat(after.teamRole(platform.id(), "test:bob")).isEqualTo("member");
      TestCore.await(() -> roles.of(org).size() == 1, "Bob's role leaves the record");
      assertThat(roles.of(org)).extracting(InviteRoleStore.Pending::address).containsExactly("carol@acme.test");
      // He accepts on that computer, as a confirmed action of his own: then he hosts Platform.
      TeamActions bobs = second.bean(TeamActions.class);
      TestCore.await(() -> {
        try {
          second.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(org);
          bobs.describe(new TeamActions.Action("accept-host", null, null, org, null, null, null, null, null));
          return true;
        } catch (RuntimeException e) {
          return false;
        }
      }, "Bob's computer reads the designation");
      run(bobs, new TeamActions.Action("accept-host", null, null, org, null, null, null, null, null));
      assertThat(world.logs.state(org).hosts().get("test:bob").accepted()).isTrue();

      // Carol accepts: Alice's computer admits her, then adds the computer she joined from to the admins.
      world.signIn(third, "carol");
      accepts(third, org);
      TestCore.await(() -> world.logs.state(org).admin("test:carol"), "Alice's computer makes Carol an admin");
      OrgState now = world.logs.state(org);
      assertThat(now.roots()).containsKey(now.members().get("test:carol").device());
      TestCore.await(() -> roles.of(org).isEmpty(), "Carol's role leaves the record");
      assertThat(alicesOrgs.history(org)).extracting(Organizations.HistoryEntry::op)
          .contains("member.invite", "member.add", "host.designate", "host.accept", "root.change");
      assertThat(world.problems).isEmpty();
    }
  }

  /**
   * The role goes to the person the invitation named. Another admin's computer may admit somebody else under the
   * invited address, which the history takes on its signer's word: the inviting computer then finds a member admitted
   * through its invitation, and gives the role only when the certificate of the computer they joined from vouches for
   * that address.
   */
  @Test
  void aRoleIsGivenOnlyToAComputerWhoseCertificateVouchesForTheInvitedAddress() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("invite-role-vouch")) {
      // Alice administers the test's company beside the test's admin.
      world.signIn(core, "alice");
      world.joinOnSignIn = false;
      String org = world.org;
      run(core.bean(TeamActions.class), invite(org, "carol@acme.test", null, "admin"));
      String invitation = world.logs.state(org).invitations().values().stream()
          .filter(i -> i.address().equals("carol@acme.test")).findFirst().orElseThrow().id();

      // The test's admin admits Mallory's computer, of the company's own domain, under Carol's address.
      DeviceKey mallory = DeviceKey.generate(world.random);
      world.enroll(mallory, "mallory");
      ObjectNode add = TeamsJson.object().put("address", "carol@acme.test").put("external", false)
          .put("organization", "acme.test").put("certificate", world.enrollHash(mallory.id()))
          .put("invite", invitation);
      add.set("account", OrgOperation.account("test", "test:mallory"));
      add.set("device", OrgOperation.device(mallory.publicKey()));
      world.logs.append(org, world.logs.sign(org, OrgOperation.Op.MEMBER_ADD, add, OrgSigner.of(world.rootKey)));

      core.bean(OrgLogs.class).sync(org);
      core.bean(InviteRoles.class).give(org);
      Thread.sleep(1_000);
      assertThat(world.logs.state(org).admin("test:mallory")).isFalse();
      assertThat(world.logs.state(org).roots()).doesNotContainKey(mallory.id());
    }
  }

  @Test
  void aQueuedRoleFromAnOlderInvitationCannotFollowAnAddressIntoANewMembership() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore admin = world.start("invite-queue-admin");
        TestCore joiner = world.start("invite-queue-person")) {
      world.joinOnSignIn = false;
      world.signIn(admin, "alice");
      var actions = admin.bean(TeamActions.class);
      var orgs = admin.bean(Organizations.class);
      var roles = admin.bean(InviteRoleStore.class);
      String org = ((Organizations.Created) run(actions, create("Acme"))).org().id();
      run(actions, invite(org, "bob@acme.test", null, "admin"));
      var queuedBeforeLeaving = roles.of(org).getFirst();
      orgs.uninvite(org, queuedBeforeLeaving.invite());
      TestCore.await(() -> roles.of(org).isEmpty(), "the first invitation to be withdrawn");
      run(actions, invite(org, "bob@acme.test", null, "client"));
      world.signIn(joiner, "bob");
      accepts(joiner, org);
      TestCore.await(() -> world.logs.state(org).member("test:bob"), "the replacement invitation to be admitted");
      // The pending role of a computer that was offline through the withdrawal and the new admission.
      roles.add(List.of(queuedBeforeLeaving));
      assertThat(admin.bean(InviteRoles.class).give(org)).isZero();
      assertThat(roles.of(org)).isEmpty();
      assertThat(world.logs.state(org).admin("test:bob")).isFalse();
    }
  }

  @Test
  void aWithdrawnInvitationTakesItsRoleAndAChangedRecordGivesNothing() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore first = world.start("invite-role-d");
        TestCore second = world.start("invite-role-e")) {
      world.joinOnSignIn = false;
      world.signIn(first, "alice");
      TeamActions alices = first.bean(TeamActions.class);
      Organizations alicesOrgs = first.bean(Organizations.class);
      InviteRoleStore roles = first.bean(InviteRoleStore.class);
      String org = ((Organizations.Created) run(alices, create("Acme"))).org().id();

      // Withdrawn: the role goes with the invitation.
      run(alices, invite(org, "dan@acme.test", null, "admin"));
      String dan = alicesOrgs.get(org).invitations().getFirst().id();
      assertThat(roles.of(org)).hasSize(1);
      alicesOrgs.uninvite(org, dan);
      TestCore.await(() -> roles.of(org).isEmpty(), "the withdrawn invitation's role leaves the record");

      // A record changed outside GateRook: it gives nothing, and says so.
      run(alices, invite(org, "bob@acme.test", null, "host"));
      assertThat(roles.of(org)).singleElement().satisfies(p -> assertThat(p.role()).isEqualTo("host"));
      first.jdbc().update("update setting set value = replace(value, '\"host\"', '\"admin\"') where key = ?",
          InviteRoleStore.KEY);
      assertThat(roles.all()).isEmpty();
      assertThat(first.bean(IntegrityAlerts.class).has(SettingStore.ALERT_KIND, InviteRoleStore.KEY)).isTrue();
      assertThat(alicesOrgs.get(org).invitations()).singleElement().satisfies(w -> assertThat(w.role()).isNull());
      world.signIn(second, "bob");
      accepts(second, org);
      TestCore.await(() -> world.logs.state(org).member("test:bob"), "Alice's computer admits Bob");
      // Bob joined as a client: nothing was designated, and he isn't an admin.
      Thread.sleep(1_000);
      OrgState s = world.logs.state(org);
      assertThat(s.hosts()).doesNotContainKey("test:bob");
      assertThat(s.admin("test:bob")).isFalse();

      // The next invitation with a role writes the record again, signed, and the alert goes.
      run(alices, invite(org, "carol@acme.test", null, "host"));
      assertThat(first.bean(SettingStore.class).find(InviteRoleStore.KEY).orElseThrow().verified()).isTrue();
      assertThat(first.bean(IntegrityAlerts.class).has(SettingStore.ALERT_KIND, InviteRoleStore.KEY)).isFalse();
      assertThat(roles.of(org)).extracting(InviteRoleStore.Pending::address).containsExactly("carol@acme.test");
    }
  }
}
