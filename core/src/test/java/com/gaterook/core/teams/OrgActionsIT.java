package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.teams.protocol.OrgRecovery;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * The confirmed actions of organizations (docs/teams.md §6, §11): every change that widens who is in an organization
 * or who administers it is described in words for the system's prompt, and runs only as the very thing the person
 * confirmed. A changed address, member, number, proposal or recovery code after the prompt is another action.
 */
class OrgActionsIT {

  private static final String CHANGED = "changed while you were confirming";

  private static TeamActions.Action action(String kind, String org, String request, TeamActions.OrgChange change) {
    return new TeamActions.Action(kind, null, request, org, null, null, null, null, null, change);
  }

  private static TeamActions.OrgChange create(String name, boolean recovery) {
    return new TeamActions.OrgChange(null, name, "company", recovery, null, null, null, null, null, null, null, null,
        null);
  }

  private static TeamActions.OrgChange invite(String... addresses) {
    return new TeamActions.OrgChange("invite", null, null, null, List.of(addresses), null, null, null, null, null,
        null, null, null);
  }

  private static TeamActions.OrgChange root(String what, String member, Integer threshold, String proposal) {
    return new TeamActions.OrgChange(what, null, null, null, null, null, member, null, null, null, threshold,
        proposal, null);
  }

  private static TeamActions.OrgChange computer(String member, String device) {
    return new TeamActions.OrgChange("device", null, null, null, null, null, member, null, device, null, null, null,
        null);
  }

  private static TeamActions.OrgChange code(String code) {
    return new TeamActions.OrgChange(null, null, null, null, null, null, null, null, null, null, null, null, code);
  }

  /** Describes {@code a}, as the prompt would show it, and runs it as confirmed. */
  private static Object confirm(TeamActions actions, TeamActions.Action a, String text) {
    TeamActions.Described shown = actions.describe(a);
    assertThat(shown.text()).isEqualTo(text);
    return actions.run(a, shown.confirmed());
  }

  @Test
  void everyChangeThatWidensAnOrganizationRunsOnlyAsThePersonConfirmedIt() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore first = world.start("org-actions-a");
        TestCore second = world.start("org-actions-b")) {
      world.joinOnSignIn = false;
      world.signIn(first, "alice");
      TeamActions alices = first.bean(TeamActions.class);
      Organizations alicesOrgs = first.bean(Organizations.class);

      // A company is made as the prompt named it: another name, or no recovery code, is another action.
      TeamActions.Action make = action("org-create", null, null, create("Acme", true));
      TeamActions.Described making = alices.describe(make);
      assertThat(making.text()).isEqualTo("create the company “Acme”, with this computer as its admin's, and a "
          + "recovery code");
      assertThatThrownBy(() -> alices.run(action("org-create", null, null, create("Acme Holdings", true)),
          making.confirmed())).isInstanceOf(ProblemException.class).hasMessageContaining(CHANGED);
      assertThatThrownBy(() -> alices.run(action("org-create", null, null, create("Acme", false)),
          making.confirmed())).isInstanceOf(ProblemException.class).hasMessageContaining(CHANGED);
      Organizations.Created made = (Organizations.Created) alices.run(make, making.confirmed());
      String org = made.org().id();
      assertThat(OrgRecovery.isCode(made.recoveryCode())).isTrue();
      assertThat(world.logs.state(org).admins()).containsExactly("test:alice");

      // Invitations: the addresses the prompt showed, and no other.
      TeamActions.Action inviting = action("org-admit", org, null, invite("dave@acme.test", "Carol@acme.test"));
      TeamActions.Described invited = alices.describe(inviting);
      assertThat(invited.text()).isEqualTo("invite carol@acme.test, dave@acme.test to “Acme”");
      assertThatThrownBy(() -> alices.run(action("org-admit", org, null, invite("dave@acme.test",
          "mallory@elsewhere.test")), invited.confirmed())).isInstanceOf(ProblemException.class)
          .hasMessageContaining(CHANGED);
      assertThat(world.logs.state(org).invitations()).isEmpty();
      alices.run(inviting, invited.confirmed());
      assertThat(world.logs.state(org).invitations().values()).extracting(OrgState.Invitation::address)
          .containsExactlyInAnyOrder("carol@acme.test", "dave@acme.test");

      // Joining is by invitation only: no action admits anybody else, whatever request it names.
      assertThatThrownBy(() -> alices.describe(action("org-admit", org, "jr_abcdefghijkl", new TeamActions.OrgChange(
          "join", null, null, null, null, null, null, null, null, null, null, null, null))))
          .isInstanceOf(ProblemException.class).hasMessageContaining("accepting an invitation");

      // Bob is invited and accepts on his computer once it showed him who administers the company and its code.
      // Alice's computer verifies his certificate for the invited address and signs him in.
      world.signIn(second, "bob");
      Organizations bobsOrgs = second.bean(Organizations.class);
      TeamActions bobs = second.bean(TeamActions.class);
      String bobsDevice = second.bean(Teams.class).status().device().id();
      assertThatThrownBy(() -> bobs.describe(action("org-admit", org, null, invite("eve@acme.test"))))
          .as("a computer that hasn't verified the company's history confirms nothing about it")
          .isInstanceOf(ProblemException.class);
      confirm(alices, action("org-admit", org, null, invite("bob@acme.test")), "invite bob@acme.test to “Acme”");
      Organizations.FirstContact seen = bobsOrgs.firstContact(org);
      assertThat(seen.companyCode()).isEqualTo(made.org().key().companyCode());
      bobsOrgs.accept(bobsOrgs.invitations().getFirst().id(), org, seen.genesis());
      TestCore.await(() -> world.logs.state(org).member("test:bob"), "Alice's computer admits Bob");
      assertThat(world.logs.state(org).members().get("test:bob").device()).isEqualTo(bobsDevice);
      assertThat(world.logs.state(org).members().get("test:bob").how()).isEqualTo("invite");
      TestCore.await(() -> bobsOrgs.get(org).followed(), "Bob's computer verifies the company's history");
      String bob = Organizations.memberId("test:bob");
      String alice = Organizations.memberId("test:alice");

      // Bob's computer is lost: Alice puts another computer of his in its place. Her prompt names him by his
      // address, the computer is her choice among his, and the one confirmed is the one that is signed in.
      com.gaterook.teams.protocol.DeviceKey laptop = com.gaterook.teams.protocol.DeviceKey.generate(world.random);
      world.enroll(laptop, "bob");
      world.deviceNames.put(laptop.id(), "Bob's laptop");
      world.deviceNames.put(bobsDevice, "Bob's desk");
      TeamActions.Action replace = action("org-admit", org, null, computer(bob, laptop.id()));
      TeamActions.Described replacing = alices.describe(replace);
      assertThat(replacing.text()).isEqualTo("let bob@acme.test act in “Acme” from their computer “Bob's laptop”, in "
          + "place of their computer “Bob's desk”");
      assertThatThrownBy(() -> alices.describe(action("org-admit", org, null, computer(bob, bobsDevice))))
          .as("the computer the history names for him already").isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> alices.run(action("org-admit", org, null, computer(alice, laptop.id())),
          replacing.confirmed())).isInstanceOf(ProblemException.class);
      alices.run(replace, replacing.confirmed());
      assertThat(world.logs.state(org).members().get("test:bob").device()).isEqualTo(laptop.id());
      assertThat(world.logs.state(org).attested(bobsDevice, java.time.Instant.now())).as("the lost computer signs "
          + "nothing for him").isEmpty();
      // Found again, it is put back the same way.
      confirm(alices, action("org-admit", org, null, computer(bob, bobsDevice)), "let bob@acme.test act in “Acme” "
          + "from their computer “Bob's desk”, in place of their computer “Bob's laptop”");
      assertThat(world.logs.state(org).members().get("test:bob").device()).isEqualTo(bobsDevice);

      // Admins: with a threshold of one the change is made at once.
      confirm(alices, action("org-root", org, null, root("admin", bob, null, null)),
          "make bob@acme.test an admin of “Acme”");
      assertThat(world.logs.state(org).admins()).containsExactly("test:alice", "test:bob");
      TeamActions.Action two = action("org-root", org, null, root("threshold", null, 2, null));
      TeamActions.Described asked = alices.describe(two);
      assertThat(asked.text()).isEqualTo("make changes to the admins of “Acme” need 2 of 2 admins' computers");
      assertThatThrownBy(() -> alices.run(action("org-root", org, null, root("threshold", null, 1, null)),
          asked.confirmed())).isInstanceOf(ProblemException.class).hasMessageContaining(CHANGED);
      assertThatThrownBy(() -> alices.describe(action("org-root", org, null, root("threshold", null, 3, null))))
          .isInstanceOf(ProblemException.class).hasMessageContaining("Between 1 and 2");
      alices.run(two, asked.confirmed());
      assertThat(world.logs.state(org).k()).isEqualTo(2);

      // From here a change of the admins is a proposal: the first admin's prompt says so, and the second admin's
      // prompt says in words what the proposal does. What it signs is that very operation.
      Organizations.Proposal proposed = (Organizations.Proposal) confirm(alices, action("org-root", org, null,
          root("threshold", null, 1, null)), "propose to make changes to the admins of “Acme” need 1 of 2 admins' "
              + "computers");
      assertThat(proposed.state()).isEqualTo("open");
      assertThat(world.logs.state(org).k()).isEqualTo(2);
      TestCore.await(() -> second.bean(com.gaterook.core.teams.internal.OrgLogs.class).trusted(org)
          .filter(s -> s.k() == 2).isPresent(), "Bob's computer to read that two admins sign now");
      TeamActions.Action signing = action("org-root", org, null, root("sign", null, null, proposed.id()));
      TeamActions.Described sign = bobs.describe(signing);
      assertThat(sign.text()).isEqualTo("sign a change of “Acme” that another admin proposed: make changes to the "
          + "admins need 1");
      // Alice withdraws it and proposes something else: what Bob confirmed is gone.
      alicesOrgs.withdrawProposal(org, proposed.id());
      assertThatThrownBy(() -> bobs.run(signing, sign.confirmed())).isInstanceOf(ProblemException.class)
          .hasMessageContaining("no longer open");
      Organizations.Proposal second2 = (Organizations.Proposal) confirm(alices, action("org-root", org, null,
          root("threshold", null, 1, null)), "propose to make changes to the admins of “Acme” need 1 of 2 admins' "
              + "computers");
      assertThatThrownBy(() -> bobs.run(action("org-root", org, null, root("sign", null, null, second2.id())),
          sign.confirmed())).as("another proposal than the one the prompt described")
          .isInstanceOf(ProblemException.class).hasMessageContaining(CHANGED);
      Organizations.Proposal done = (Organizations.Proposal) confirm(bobs, action("org-root", org, null,
          root("sign", null, null, second2.id())), "sign a change of “Acme” that another admin proposed: make "
              + "changes to the admins need 1");
      assertThat(done.state()).isEqualTo("appended");
      assertThat(world.logs.state(org).k()).isEqualTo(1);

      // Bob stops being an admin, and the member named in the prompt is the one it happens to.
      first.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(org);
      TeamActions.Action demote = action("org-root", org, null, root("member", bob, null, null));
      TeamActions.Described demoting = alices.describe(demote);
      assertThat(demoting.text()).isEqualTo("stop bob@acme.test being an admin of “Acme”");
      assertThatThrownBy(() -> alices.run(action("org-root", org, null, root("member", alice, null, null)),
          demoting.confirmed())).isInstanceOf(ProblemException.class).hasMessageContaining(CHANGED);
      alices.run(demote, demoting.confirmed());
      assertThat(world.logs.state(org).admins()).containsExactly("test:alice");

      // The recovery code, typed on Bob's computer, makes that computer an admin's: the code he confirmed with,
      // and no other.
      second.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(org);
      TeamActions.Action recover = action("org-recovery", org, null, code(made.recoveryCode()));
      TeamActions.Described recovering = bobs.describe(recover);
      assertThat(recovering.text()).isEqualTo("recover admin access to “Acme” with its recovery code: this computer "
          + "becomes an admin's");
      assertThat(recovering.confirmed()).doesNotContain(made.recoveryCode());
      assertThatThrownBy(() -> bobs.run(action("org-recovery", org, null, code(OrgRecovery.newCode(world.random))),
          recovering.confirmed())).isInstanceOf(ProblemException.class).hasMessageContaining(CHANGED);
      bobs.run(recover, recovering.confirmed());
      assertThat(world.logs.state(org).admins()).containsExactly("test:alice", "test:bob");

      // Bob's computer is removed from his account while the history still names it: an admin takes that one
      // computer out of the ones that sign, and the prompt says whose it is and why.
      first.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(org);
      world.logs.removedDevices.add(bobsDevice);
      TeamActions.Action out = action("org-root", org, null, new TeamActions.OrgChange("computer", null, null, null,
          null, null, null, null, bobsDevice, null, null, null, null));
      TeamActions.Described taking = alices.describe(out);
      assertThat(taking.text()).isEqualTo("stop a computer of bob@acme.test signing for “Acme”, since it was "
          + "removed from their account");
      String alicesDevice = first.bean(Teams.class).status().device().id();
      assertThatThrownBy(() -> alices.run(action("org-root", org, null, new TeamActions.OrgChange("computer", null,
          null, null, null, null, null, null, alicesDevice, null, null, null, null)), taking.confirmed()))
          .as("another computer than the one confirmed").isInstanceOf(ProblemException.class)
          .hasMessageContaining(CHANGED);
      alices.run(out, taking.confirmed());
      assertThat(world.logs.state(org).admins()).containsExactly("test:alice");
      assertThat(world.logs.state(org).roots()).doesNotContainKey(bobsDevice);
      world.logs.removedDevices.clear();

      // A new recovery code replaces the old one, and deleting the company ends it.
      first.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(org);
      Organizations.Created replaced = (Organizations.Created) confirm(alices, action("org-root", org, null,
          root("recovery", null, null, null)), "make a new recovery code for “Acme”, replacing the one it has");
      assertThat(replaced.recoveryCode()).isNotEqualTo(made.recoveryCode());
      assertThat(world.logs.state(org).recovery().orElseThrow().id())
          .isEqualTo(OrgRecovery.signer(replaced.recoveryCode()).id());
      confirm(alices, action("org-root", org, null, root("delete", null, null, null)),
          "delete “Acme” with its teams, and end everything shared in it");
      assertThat(world.logs.state(org).deleted()).isTrue();
      assertThat(world.problems).isEmpty();
    }
  }
}
