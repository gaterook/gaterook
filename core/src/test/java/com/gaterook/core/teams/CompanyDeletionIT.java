package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class CompanyDeletionIT {
  @Test
  void anotherAdminRequestsDeletionAndOnlyTheCreatorCanFinishAfterQuorum() throws Exception {
    try (var world = new TeamWorld(); var creator = world.start("delete-creator"); var second = world.start("delete-second");
        var third = world.start("delete-third")) {
      world.joinOnSignIn = false;
      world.signIn(creator, "alice");
      world.signIn(second, "bob");
      world.signIn(third, "carol");
      var alice = creator.bean(Organizations.class);
      var bob = second.bean(Organizations.class);
      var carol = third.bean(Organizations.class);
      String org = alice.create("Deletion review", "company", true).org().id();
      makeAdmin(world, alice, bob, "bob", org);
      makeAdmin(world, alice, carol, "carol", org);
      assertThat(alice.get(org).key().creatorMember()).isEqualTo(Organizations.memberId("test:alice"));

      var actions = second.bean(TeamActions.class);
      var request = root(org, "delete", null);
      var question = actions.describe(request);
      assertThat(question.text()).contains("ask the company creator", "end everything shared");
      var waiting = (Organizations.Proposal) actions.run(request, question.confirmed());
      assertThat(waiting.op()).isEqualTo("company.delete");
      assertThat(waiting.creatorSigned()).isFalse();
      assertThat(waiting.needed()).isOne();
      assertThat(world.logs.state(org).deleted()).isFalse();
      assertThat(creator.bean(TeamInbox.class).inbox(true).proposals()).anyMatch(p -> p.id().equals(waiting.id())
          && "company.delete".equals(p.op()) && Boolean.FALSE.equals(p.creatorSigned()));
      assertThat(third.bean(TeamInbox.class).inbox(true).proposals()).noneMatch(p -> p.id().equals(waiting.id()));
      assertThatThrownBy(() -> carol.signProposal(org, waiting.id())).isInstanceOf(ProblemException.class)
          .hasMessageContaining("creator");
      bob.withdrawProposal(org, waiting.id());
      assertThatThrownBy(() -> alice.signProposal(org, waiting.id())).isInstanceOf(ProblemException.class);
      assertThat(world.logs.state(org).deleted()).isFalse();

      // A creator initiating under k=2 still needs another current root.
      alice.setThreshold(org, 2);
      var byCreator = alice.delete(org);
      assertThat(byCreator.creatorSigned()).isTrue();
      assertThat(world.logs.state(org).deleted()).isFalse();
      alice.withdrawProposal(org, byCreator.id());

      var byBob = bob.delete(org);
      var endorsed = carol.signProposal(org, byBob.id());
      assertThat(endorsed.state()).isEqualTo("open");
      assertThat(endorsed.signers()).hasSize(2);
      assertThat(endorsed.creatorSigned()).isFalse();
      assertThat(world.logs.state(org).deleted()).isFalse();
      var creatorActions = creator.bean(TeamActions.class);
      var sign = root(org, "sign", byBob.id());
      var prompt = creatorActions.describe(sign);
      assertThat(prompt.text()).contains("delete the company");
      var done = (Organizations.Proposal) creatorActions.run(sign, prompt.confirmed());
      assertThat(done.state()).isEqualTo("appended");
      assertThat(done.creatorSigned()).isTrue();
      assertThat(world.logs.state(org).deleted()).isTrue();
    }
  }

  @Test
  void expiredOrLegacyCompanyRequestsAreNeverSignedAndCreatorCanDeleteDirectly() throws Exception {
    try (var world = new TeamWorld(); var creator = world.start("delete-request-creator"); var peer = world.start("delete-request-admin")) {
      world.joinOnSignIn = false;
      world.signIn(creator, "alice");
      world.signIn(peer, "bob");
      var alice = creator.bean(Organizations.class);
      var bob = peer.bean(Organizations.class);
      String org = alice.create("Deletion validity", "company", false).org().id();
      makeAdmin(world, alice, bob, "bob", org);
      var service = world.logs.org(org);
      var signer = OrgSigner.of(peer.bean(TeamAccounts.class).key());
      var past = Instant.now().minusSeconds(7200);
      var expired = OrgOperation.payload(OrgOperation.Op.COMPANY_DELETE, org, service.state.seq(), past,
          past.plusSeconds(3600), TeamsJson.object(), world.random);
      service.proposals.put("prop_expired", new ArrayList<>(List.of(OrgOperation.sign(signer, expired))));
      assertThat(alice.proposals(org)).noneMatch(p -> p.id().equals("prop_expired"));
      assertThatThrownBy(() -> alice.signProposal(org, "prop_expired")).isInstanceOf(ProblemException.class);
      assertThat(service.proposals.get("prop_expired")).hasSize(1);
      var legacy = world.logs.sign(org, OrgOperation.Op.ORG_DELETE, TeamsJson.object(), signer);
      service.proposals.put("prop_legacy", new ArrayList<>(legacy));
      assertThat(alice.proposals(org)).noneMatch(p -> p.id().equals("prop_legacy"));
      assertThatThrownBy(() -> alice.signProposal(org, "prop_legacy")).isInstanceOf(ProblemException.class);
      assertThat(world.logs.state(org).deleted()).isFalse();

      bob.setRole(org, Organizations.memberId("test:alice"), "member");
      assertThatThrownBy(() -> bob.delete(org)).isInstanceOf(ProblemException.class).hasMessageContaining("creator");
      bob.setRole(org, Organizations.memberId("test:alice"), "admin");
      assertThat(alice.delete(org)).isNull();
      assertThat(world.logs.state(org).deleted()).isTrue();
    }
  }

  @Test
  void aReplacementCreatorDeviceRequiresItsIndependentEnrollmentProof() throws Exception {
    try (var world = new TeamWorld(); var original = world.start("delete-original"); var replacement = world.start("delete-recovered")) {
      world.joinOnSignIn = false;
      world.signIn(original, "alice");
      var created = original.bean(Organizations.class).create("Device replacement", "company", true);
      String org = created.org().id();
      world.signIn(replacement, "alice");
      var recovered = replacement.bean(Organizations.class);
      recovered.follow(org, recovered.firstContact(org).genesis());
      assertThat(recovered.recover(org, created.recoveryCode())).isNull();
      String replacementDevice = replacement.bean(TeamAccounts.class).key().id();
      var actual = world.enrollCertificates.remove(replacementDevice);
      assertThat(actual).isNotNull();
      try {
        assertThatThrownBy(() -> recovered.delete(org)).isInstanceOf(ProblemException.class)
            .hasMessageContaining("creator's signing computer");
        assertThat(world.logs.state(org).deleted()).isFalse();
      } finally {
        world.enrollCertificates.put(replacementDevice, actual);
      }
      assertThat(recovered.delete(org)).isNull();
      assertThat(world.logs.state(org).deleted()).isTrue();
    }
  }

  private static void makeAdmin(TeamWorld world, Organizations owner, Organizations recipient, String name, String org) {
    owner.invite(org, List.of(name + "@acme.test"), null);
    var invite = recipient.invitations().stream().filter(i -> org.equals(i.org())).findFirst().orElseThrow();
    recipient.accept(invite.id(), org, recipient.firstContact(org).genesis());
    TestCore.await(() -> world.logs.state(org).member("test:" + name), "the invited member to join");
    owner.setRole(org, Organizations.memberId("test:" + name), "admin");
  }

  private static TeamActions.Action root(String org, String what, String proposal) {
    var change = new TeamActions.OrgChange(what, null, null, null, null, null, null, null, null, null, null, proposal, null);
    return new TeamActions.Action("org-root", null, null, org, null, null, null, null, null, change);
  }
}
