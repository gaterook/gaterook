package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.OrgEntry;
import com.gaterook.teams.protocol.OrgLog;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Review of the organization log's confirmed actions (spec §9.5, docs/teams.md §6 "Confirmed actions"): what the person
 * confirms in the desktop's prompt is what the core then signs. Each test plays a Team Service, or another admin's
 * computer, that doesn't follow the protocol in one answer, and checks what the core signs after the person confirmed
 * the core's own words. A core that refuses the action instead passes.
 */
class OrgConfirmationReviewIT {

  private static TeamActions.Action action(String kind, String org, String request, TeamActions.OrgChange change) {
    return new TeamActions.Action(kind, null, request, org, null, null, null, null, null, change);
  }

  private static TeamActions.OrgChange create(String name) {
    return new TeamActions.OrgChange(null, name, "company", false, null, null, null, null, null, null, null, null,
        null);
  }

  private static TeamActions.OrgChange join() {
    return new TeamActions.OrgChange("join", null, null, null, null, null, null, null, null, null, null, null, null);
  }

  private static TeamActions.OrgChange invite(String address) {
    return new TeamActions.OrgChange("invite", null, null, null, List.of(address), null, null, null, null, null, null,
        null, null);
  }

  private static TeamActions.OrgChange root(String what, String member, Integer threshold, String proposal) {
    return new TeamActions.OrgChange(what, null, null, null, null, null, member, null, null, null, threshold,
        proposal, null);
  }

  /** Runs {@code a} as the desktop does: described first, then run with the digest of that description. */
  private static Object run(TeamActions actions, TeamActions.Action a) {
    return actions.run(a, actions.describe(a).confirmed());
  }

  /** A proposal as the Team Service lists it ({@code Proposal} in the service's API), with the members a test gives. */
  private static ObjectNode proposal(String id, String org, OrgOperation.Parsed shown, String firstSignature) {
    ObjectNode p = TeamsJson.object().put("id", id).put("org", org).put("opId", shown.id()).put("op",
        shown.op().wire()).put("needed", 2).put("state", "open").put("expiresAt", shown.expiresAt().toString());
    p.set("payload", shown.payload().deepCopy());
    p.putArray("signatures").add(firstSignature);
    p.putArray("signers").add(OrgOperation.parse(firstSignature).signer());
    return p;
  }

  /**
   * Finding: signing another admin's proposal signs the operation inside the proposal's first JWS, while the prompt
   * and its digest are made from the proposal's separate {@code payload} and {@code op} members. A Team Service that
   * puts another root operation's signature first (here Alice's withdrawn {@code org.delete}) gets Bob's signature of
   * that operation under a prompt that said "make changes to the admins need 1".
   */
  @Test
  void signingAnotherAdminsProposalSignsTheOperationThePromptDescribed() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore first = world.start("rv-proposal-a");
        TestCore second = world.start("rv-proposal-b")) {
      world.joinOnSignIn = false;
      world.signIn(first, "alice");
      TeamActions alices = first.bean(TeamActions.class);
      Organizations alicesOrgs = first.bean(Organizations.class);
      String org = ((Organizations.Created) run(alices, action("org-create", null, null, create("Acme")))).org().id();

      // Bob joins on his computer and becomes the second admin; from then on a change of the admins takes both.
      world.signIn(second, "bob");
      TeamActions bobs = second.bean(TeamActions.class);
      Organizations bobsOrgs = second.bean(Organizations.class);
      run(alices, action("org-admit", org, null, invite("bob@acme.test")));
      bobsOrgs.accept(bobsOrgs.invitations().getFirst().id(), org, bobsOrgs.firstContact(org).genesis());
      TestCore.await(() -> world.logs.state(org).member("test:bob"), "Alice's computer admits Bob");
      TestCore.await(() -> bobsOrgs.get(org).followed(), "Bob's computer verifies the company's history");
      run(alices, action("org-root", org, null, root("admin", Organizations.memberId("test:bob"), null, null)));
      run(alices, action("org-root", org, null, root("threshold", null, 2, null)));
      assertThat(world.logs.state(org).k()).isEqualTo(2);

      // Alice proposes to delete the organization and withdraws it; the service keeps her signature. Then she
      // proposes to let one admin change the admins again.
      Organizations.Proposal deleting = (Organizations.Proposal) run(alices, action("org-root", org, null,
          root("delete", null, null, null)));
      String alicesDelete = world.logs.org(org).proposals.get(deleting.id()).getFirst();
      alicesOrgs.withdrawProposal(org, deleting.id());
      Organizations.Proposal lowering = (Organizations.Proposal) run(alices, action("org-root", org, null,
          root("threshold", null, 1, null)));
      OrgOperation.Parsed lower = OrgOperation.parse(world.logs.org(org).proposals.get(lowering.id()).getFirst())
          .op();

      // The service lists that proposal with its own payload and op, and Alice's withdrawn signature first.
      ReviewServiceTap tap = new ReviewServiceTap(world);
      AtomicReference<String> bobSigned = new AtomicReference<>();
      tap.on(r -> {
        if (ReviewServiceTap.is(r, "GET", "/v1/orgs/" + org + "/proposals")) {
          ArrayNode list = TeamsJson.MAPPER.createArrayNode();
          list.add(proposal(lowering.id(), org, lower, alicesDelete));
          return TeamWorld.json(200, list);
        }
        if (ReviewServiceTap.is(r, "POST", "/v1/orgs/" + org + "/proposals/" + lowering.id() + "/signatures")) {
          bobSigned.set(TeamsJson.parseObject(r.getBody().toByteArray(), 65536, "body").path("op").asString(""));
          return TeamWorld.json(200, proposal(lowering.id(), org, lower, alicesDelete));
        }
        return null;
      });

      second.bean(OrgLogs.class).sync(org);
      TeamActions.Action signing = action("org-root", org, null, root("sign", null, null, lowering.id()));
      TeamActions.Described prompt = bobs.describe(signing);
      try {
        bobs.run(signing, prompt.confirmed());
      } catch (ProblemException refused) {
        // Refusing to sign what the prompt didn't describe is what the rules ask.
      }

      String posted = bobSigned.get();
      OrgOperation.Parsed signed = posted == null ? null : OrgOperation.parse(posted).op();
      // What Bob's signature makes with Alice's withdrawn one, as every GateRook would replay it.
      boolean deletes = false;
      if (posted != null) {
        try {
          deletes = OrgLog.apply(world.logs.state(org), OrgEntry.next(world.logs.org(org).entries.getLast(),
              world.logs.now(), List.of(alicesDelete, posted))).state().deleted();
        } catch (OrgLog.Refused r) {
          deletes = false;
        }
      }
      assertThat(signed == null ? lower.op() : signed.op())
          .as("Bob confirmed \"%s\"; the operation his computer signed, which with Alice's withdrawn signature %s",
              prompt.text(), deletes ? "deletes the organization" : "doesn't delete it")
          .isEqualTo(OrgOperation.Op.ROOT_CHANGE);
      assertThat(signed == null ? lower.payload() : signed.payload()).isEqualTo(lower.payload());
    }
  }

  /**
   * Finding: the computer asked to co-sign a change to the admins checked the signatures and the replay, and the
   * added entry was the proposer's word. Another admin proposes a key of its own under Bob's account with a
   * colleague's address: the co-signer names the person by the address the history holds for that account, verifies
   * the added computer's certificate itself, as the proposing computer does, and signs nothing unless the certificate
   * says every word of the entry. The entry of Bob's own computer it signs.
   */
  @Test
  void coSigningAddsOnlyTheComputerWhoseCertificateSaysItsEntry() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("rv-root-add")) {
      world.signIn(core, "alice");
      String org = world.org;
      DeviceKey bobs = DeviceKey.generate(world.random);
      world.enroll(bobs, "bob");
      // Two admins' computers sign a change of the admins: the test's admin and Alice's.
      OrgSigner other = OrgSigner.of(world.rootKey);
      world.logs.append(org, world.logs.sign(org, OrgOperation.Op.ROOT_CHANGE, rootChange(null), other));

      DeviceKey own = DeviceKey.generate(world.random);
      String forged = "pr_" + "f".repeat(22);
      world.logs.org(org).proposals.put(forged, new CopyOnWriteArrayList<>(world.logs.sign(org,
          OrgOperation.Op.ROOT_CHANGE, rootChange(OrgOperation.deviceSigner(own.publicKey(),
              new OrgOperation.Account("test", "test:bob"), "carol@acme.test", "acme.test",
              world.enrollHash(bobs.id()))), other)));
      core.bean(OrgLogs.class).sync(org);
      TeamActions actions = core.bean(TeamActions.class);
      try {
        run(actions, action("org-root", org, null, root("sign", null, null, forged)));
      } catch (ProblemException refused) {
        // Refusing to sign is what the rules ask.
      }
      assertThat(world.logs.state(org).roots()).doesNotContainKey(own.id());
      assertThat(world.logs.org(org).proposals.get(forged)).as("signed by its proposer alone").hasSize(1);
      Organizations alices = core.bean(Organizations.class);
      assertThat(alices.proposals(org)).singleElement().satisfies(p -> assertThat(Organizations.words(alices.get(org),
          p)).isEqualTo("make bob@acme.test an admin"));

      String fair = "pr_" + "h".repeat(22);
      world.logs.org(org).proposals.put(fair, new CopyOnWriteArrayList<>(world.logs.sign(org,
          OrgOperation.Op.ROOT_CHANGE, rootChange(world.logs.rootEntry("bob", bobs.id())), other)));
      TeamActions.Action signing = action("org-root", org, null, root("sign", null, null, fair));
      TeamActions.Described prompt = actions.describe(signing);
      assertThat(prompt.text()).isEqualTo("sign a change of “Acme” that another admin proposed: make bob@acme.test "
          + "an admin");
      actions.run(signing, prompt.confirmed());
      assertThat(world.logs.state(org).roots()).containsKey(bobs.id());
    }
  }

  /** A change to the admins that two of them sign: it adds {@code added}, or only sets that threshold. */
  private static ObjectNode rootChange(ObjectNode added) {
    ObjectNode change = TeamsJson.object().put("k", 2);
    ArrayNode add = change.putArray("add");
    if (added != null) {
      add.add(added);
    }
    change.putArray("remove");
    return change;
  }

  /**
   * Joining is by invitation only (docs/teams.md §11), and the invitation the admin confirmed names the address. An
   * acceptance the Team Service lists under Bob's account, with Mallory's computer and her certificate, admits
   * nobody: her certificate doesn't vouch for the invited address. No action admits somebody who asked to join.
   */
  @Test
  void anAcceptanceListedForTheInvitedPersonAdmitsOnlyThePersonTheInvitationNamed() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("rv-join")) {
      world.joinOnSignIn = false;
      world.signIn(core, "alice");
      TeamActions alices = core.bean(TeamActions.class);
      Organizations alicesOrgs = core.bean(Organizations.class);
      String org = ((Organizations.Created) run(alices, action("org-create", null, null, create("Acme")))).org().id();
      TeamActions.Action inviting = action("org-admit", org, null, invite("bob@acme.test"));
      assertThat(alices.describe(inviting).text()).isEqualTo("invite bob@acme.test to “Acme”");
      run(alices, inviting);
      String invitation = world.logs.state(org).invitations().keySet().iterator().next();

      // Mallory, of the company's own domain, signed in to GateRook Teams on a computer of hers. The service lists
      // an acceptance of Bob's invitation under his account and address, with her computer and its certificate.
      DeviceKey mallory = DeviceKey.generate(world.random);
      world.enroll(mallory, "mallory");
      ReviewServiceTap tap = new ReviewServiceTap(world);
      tap.on(r -> {
        if (!ReviewServiceTap.is(r, "GET", "/v1/orgs/" + org + "/admissions")) {
          return null;
        }
        ObjectNode a = TeamsJson.object().put("kind", "invitation").put("id", invitation).put("device", mallory.id())
            .put("at", java.time.Instant.now().toString()).put("invitation", "oi_" + invitation)
            .put("address", "bob@acme.test");
        a.putObject("account").put("id", "ac_test_bob").put("accountKey", "test:bob").put("provider", "test")
            .put("organization", "acme.test").put("email", "bob@acme.test").put("name", "Bob");
        a.set("certificate", world.enrollCertificates.get(mallory.id()));
        return TeamWorld.json(200, TeamsJson.MAPPER.createArrayNode().add(a));
      });

      assertThat(alicesOrgs.completeInvitations(org)).isZero();
      assertThat(world.logs.state(org).members().keySet()).containsExactly("test:alice");
      assertThat(world.logs.state(org).invitations()).containsOnlyKeys(invitation);
      assertThatThrownBy(() -> alices.describe(action("org-admit", org, "jr_" + "m".repeat(12), join())))
          .isInstanceOf(ProblemException.class).hasMessageContaining("accepting an invitation");
    }
  }
}
