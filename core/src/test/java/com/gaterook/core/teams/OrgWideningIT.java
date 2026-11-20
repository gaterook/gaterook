package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Jcs;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * What widens an organization is a confirmed action, and what narrows it is the page's (docs/teams.md §6): turning
 * external members on, letting hosts admit colleagues, binding a domain, a looser policy and putting somebody in a
 * team are described in the core's words and run as confirmed, while the page's routes refuse them and keep their
 * narrowing forms. A proposal is described, listed and signed as its signatures say, and a request to join as the
 * certificate of the computer that asked says.
 */
class OrgWideningIT {

  private static final String CHANGED = "changed while you were confirming";
  private static final String IN_THE_APP = "confirmed in the GateRook desktop app";

  private static TeamActions.Action action(String kind, String org, String request, TeamActions.OrgChange change) {
    return new TeamActions.Action(kind, null, request, org, null, null, null, null, null, change);
  }

  private static TeamActions.OrgChange create(String name) {
    return new TeamActions.OrgChange(null, name, "company", false, null, null, null, null, null, null, null, null,
        null);
  }

  private static TeamActions.OrgChange join() {
    return widen("join");
  }

  private static TeamActions.OrgChange widen(String what) {
    return new TeamActions.OrgChange(what, null, null, null, null, null, null, null, null, null, null, null, null);
  }

  private static TeamActions.OrgChange root(String what, String member, Integer threshold, String proposal) {
    return new TeamActions.OrgChange(what, null, null, null, null, null, member, null, null, null, threshold,
        proposal, null);
  }

  private static TeamActions.OrgChange team(String team, String member, String role) {
    return new TeamActions.OrgChange("team", null, null, null, null, team, member, null, null, null, null, null, null,
        role, null);
  }

  private static TeamActions.OrgChange policy(String team, String policy) {
    return new TeamActions.OrgChange("policy", null, null, null, null, team, null, null, null, null, null, null, null,
        null, TestCore.json(policy));
  }

  /** Describes {@code a}, as the prompt would show it, and runs it as confirmed. */
  private static Object confirm(TeamActions actions, TeamActions.Action a, String text) {
    TeamActions.Described shown = actions.describe(a);
    assertThat(shown.text()).isEqualTo(text);
    return actions.run(a, shown.confirmed());
  }

  private static Object run(TeamActions actions, TeamActions.Action a) {
    return actions.run(a, actions.describe(a).confirmed());
  }

  /** {@code sub} asks to join {@code org} from {@code core}, the admin's computer lets them in, and theirs follows. */
  private static void joins(TestCore core, TestCore admin, String org, String address, String text) {
    Organizations theirs = core.bean(Organizations.class);
    theirs.askToJoin(org);
    Organizations.JoinRequest asked = admin.bean(Organizations.class).joinRequests(org).stream()
        .filter(j -> j.person().email().equals(address)).findFirst().orElseThrow();
    assertThat(asked.problem()).isNull();
    confirm(admin.bean(TeamActions.class), action("org-admit", org, asked.id(), join()), text);
    theirs.follow(org, theirs.firstContact(org).genesis());
  }

  private static String canonical(JsonNode node) {
    return Jcs.text(node);
  }

  @Test
  void wideningAnOrganizationIsConfirmedAndNarrowingItIsThePages() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore first = world.start("widen-a");
        TestCore second = world.start("widen-b"); TestCore third = world.start("widen-c")) {
      world.joinOnSignIn = false;
      world.signIn(first, "alice");
      TeamActions alices = first.bean(TeamActions.class);
      Organizations alicesOrgs = first.bean(Organizations.class);
      AdminMvc page = new AdminMvc(first.context(), first.bean(LocalListener.class).port());
      String org = ((Organizations.Created) run(alices, action("org-create", null, null, create("Acme")))).org().id();

      // External members on: the page's route refuses it, and the prompt says whom it lets in.
      JsonNode refused = page.expect(422, HttpMethod.PATCH, "/api/orgs/" + org, "{\"allowExternal\":true}");
      assertThat(refused.path("title").asString("")).isEqualTo("Confirm in the desktop app");
      assertThatThrownBy(() -> alicesOrgs.update(org, null, true, null)).isInstanceOf(ProblemException.class)
          .hasMessageContaining(IN_THE_APP);
      assertThat(world.logs.state(org).allowExternal()).isFalse();
      confirm(alices, action("org-widen", org, null, widen("external")), "let people outside the domains of “Acme” "
          + "be invited to it as external members");
      assertThat(world.logs.state(org).allowExternal()).isTrue();
      assertThatThrownBy(() -> alices.describe(action("org-widen", org, null, widen("external"))))
          .isInstanceOf(ProblemException.class).hasMessageContaining("already");
      // Turning them off narrows: the page's, and a second time changes nothing and signs nothing.
      page.expect(200, HttpMethod.PATCH, "/api/orgs/" + org, "{\"allowExternal\":false}");
      assertThat(world.logs.state(org).allowExternal()).isFalse();
      long seq = world.logs.state(org).seq();
      alicesOrgs.update(org, null, false, null);
      assertThat(world.logs.state(org).seq()).isEqualTo(seq);
      run(alices, action("org-widen", org, null, widen("external")));

      // Hosts admitting colleagues: keeping admissions to admins is the page's, and letting hosts admit again is
      // nobody's any more (the owner's decision of 2026-11-20): only an admin adds people, from the page or confirmed.
      alicesOrgs.update(org, null, null, "none");
      assertThat(world.logs.state(org).admissionHosts()).isEqualTo("none");
      assertThatThrownBy(() -> alicesOrgs.update(org, null, null, "internal")).isInstanceOf(ProblemException.class)
          .hasMessageContaining("hosts admit nobody");
      assertThatThrownBy(() -> alices.describe(action("org-widen", org, null, widen("admission"))))
          .isInstanceOf(ProblemException.class).hasMessageContaining("Only an admin of “Acme” adds people to it");
      assertThat(world.logs.state(org).admissionHosts()).isEqualTo("none");

      // Bob of the company's domain joins; Carol, of another one, joins as an external member.
      world.signIn(second, "bob");
      joins(second, first, org, "bob@acme.test", "let bob@acme.test join “Acme”");
      world.domain = "beta.test";
      world.signIn(third, "carol");
      world.domain = "acme.test";
      joins(third, first, org, "carol@beta.test", "let carol@beta.test join “Acme” as an external member, from "
          + "outside its own domains");
      assertThat(world.logs.state(org).members().get("test:carol").external()).isTrue();
      String bob = Organizations.memberId("test:bob");
      String alice = Organizations.memberId("test:alice");

      // Putting Bob in a team is confirmed, for the very member and team the prompt named.
      Organizations.Team platform = alicesOrgs.createTeam(org, "Platform");
      page.expect(422, HttpMethod.PUT, "/api/orgs/" + org + "/teams/" + platform.id() + "/members/" + bob,
          "{\"role\":\"member\"}");
      TeamActions.Action adding = action("org-widen", org, null, team(platform.id(), bob, null));
      TeamActions.Described add = alices.describe(adding);
      assertThat(add.text()).isEqualTo("add bob@acme.test to the team “Platform” in “Acme”");
      assertThatThrownBy(() -> alices.run(action("org-widen", org, null, team(platform.id(), alice, null)),
          add.confirmed())).isInstanceOf(ProblemException.class).hasMessageContaining(CHANGED);
      assertThatThrownBy(() -> alices.run(action("org-widen", org, null, team(platform.id(), bob, "admin")),
          add.confirmed())).isInstanceOf(ProblemException.class).hasMessageContaining(CHANGED);
      assertThat(world.logs.state(org).teamRole(platform.id(), "test:bob")).isNull();
      alices.run(adding, add.confirmed());
      assertThat(world.logs.state(org).teamRole(platform.id(), "test:bob")).isEqualTo("member");
      // Making him its admin widens again; making him a member of it again is the page's.
      assertThatThrownBy(() -> alicesOrgs.setTeamMember(org, platform.id(), bob, "admin"))
          .isInstanceOf(ProblemException.class).hasMessageContaining(IN_THE_APP);
      confirm(alices, action("org-widen", org, null, team(platform.id(), bob, "admin")), "make bob@acme.test an admin "
          + "of the team “Platform” in “Acme”, who adds people to it");
      assertThat(world.logs.state(org).teamRole(platform.id(), "test:bob")).isEqualTo("admin");
      page.expect(204, HttpMethod.PUT, "/api/orgs/" + org + "/teams/" + platform.id() + "/members/" + bob,
          "{\"role\":\"member\"}");
      assertThat(world.logs.state(org).teamRole(platform.id(), "test:bob")).isEqualTo("member");
      assertThatThrownBy(() -> alices.describe(action("org-widen", org, null, team(platform.id(), bob, "member"))))
          .isInstanceOf(ProblemException.class).hasMessageContaining("without confirming");

      // A policy as strict as the one in force, or stricter, is the page's. The history holds none yet: what is in
      // force is GateRook's defaults, and a setting a policy leaves out is at its default.
      page.expect(200, HttpMethod.PUT, "/api/orgs/" + org + "/policy", "{\"sharing\":{\"enabled\":false}}");
      assertThat(canonical(world.logs.state(org).policy())).isEqualTo("{\"sharing\":{\"enabled\":false}}");
      // Turning sharing on again loosens; a longest production share of 30 days instead of the default 90 doesn't.
      String looser = "{\"sharing\":{\"enabled\":true},\"share\":{\"maxDays\":{\"prod\":30}}}";
      JsonNode looserRefused = page.expect(422, HttpMethod.PUT, "/api/orgs/" + org + "/policy", looser);
      assertThat(looserRefused.path("detail").asString("")).isEqualTo("This policy is looser than the one in force: "
          + "sharing is on. Loosening a policy is confirmed in the GateRook desktop app.");
      TeamActions.Action loosening = action("org-widen", org, null, policy(null, looser));
      TeamActions.Described loosen = alices.describe(loosening);
      assertThat(loosen.text()).isEqualTo("loosen the policy of “Acme”: sharing is on");
      assertThatThrownBy(() -> alices.run(action("org-widen", org, null, policy(null, "{\"sharing\":{\"enabled\":"
          + "true},\"share\":{\"maxDays\":{\"prod\":365}}}")), loosen.confirmed())).isInstanceOf(ProblemException.class)
          .hasMessageContaining(CHANGED);
      alices.run(loosening, loosen.confirmed());
      assertThat(canonical(world.logs.state(org).policy())).isEqualTo(canonical(TestCore.json(looser)));
      assertThat(world.logs.state(org).policyVersion()).isEqualTo(3);
      // Setting by setting: a shorter longest share is stricter, and needs no confirmation.
      String shorter = "{\"sharing\":{\"enabled\":true},\"share\":{\"maxDays\":{\"prod\":7}}}";
      assertThatThrownBy(() -> alices.describe(action("org-widen", org, null, policy(null, shorter))))
          .isInstanceOf(ProblemException.class).hasMessageContaining("change it without confirming");
      alicesOrgs.setPolicy(org, TestCore.json(shorter));
      assertThat(world.logs.state(org).policyVersion()).isEqualTo(4);
      // A setting this version doesn't know counts as looser, and the prompt doesn't name it.
      assertThat(alices.describe(action("org-widen", org, null, policy(null, "{\"sharing\":{\"enabled\":true},"
          + "\"share\":{\"maxDays\":{\"prod\":7}},\"tomorrow\":{\"anything\":\"goes\"}}"))).text())
          .isEqualTo("loosen the policy of “Acme”: one setting that GateRook can't name");

      // A team's policy is compared by what its shares get: its own values, the organization's where it has none.
      ReviewServiceTap tap = new ReviewServiceTap(world);
      tap.on(r -> "GET".equals(r.getMethod()) && r.getTarget().equals("/v1/teams/" + platform.id() + "/policy")
          ? TeamWorld.json(200, TeamsJson.object()) : null);
      alicesOrgs.setTeamPolicy(org, platform.id(), TestCore.json("{\"share\":{\"maxDays\":{\"prod\":3}}}"));
      assertThatThrownBy(() -> alicesOrgs.setTeamPolicy(org, platform.id(), TestCore.json("{}")))
          .isInstanceOf(ProblemException.class).hasMessageContaining("production shares last up to 7 days");
      confirm(alices, action("org-widen", org, null, policy(platform.id(), "{}")), "loosen the policy of the team "
          + "“Platform” in “Acme”: production shares last up to 7 days");
      assertThat(world.logs.state(org).teams().get(platform.id()).policy().isEmpty()).isTrue();

      // Carol, an admin now, binds the domain of her own account: its people join as the company's own. The page's
      // route only says that it is confirmed.
      confirm(alices, action("org-root", org, null, root("admin", Organizations.memberId("test:carol"), null, null)),
          "make carol@beta.test an admin of “Acme”");
      AdminMvc carolsPage = new AdminMvc(third.context(), third.bean(LocalListener.class).port());
      carolsPage.expect(422, HttpMethod.POST, "/api/orgs/" + org + "/sources", null);
      TeamActions carols = third.bean(TeamActions.class);
      confirm(carols, action("org-widen", org, null, widen("source")), "bind beta.test to “Acme”: its people join as "
          + "the company's own");
      assertThat(world.logs.state(org).sources()).contains(new OrgState.Source("test", "beta.test"));
      assertThatThrownBy(() -> carols.describe(action("org-widen", org, null, widen("source"))))
          .isInstanceOf(ProblemException.class).hasMessageContaining("already");
      // Bob's own domain is bound since the company was made.
      assertThatThrownBy(() -> second.bean(TeamActions.class).describe(action("org-widen", org, null,
          widen("source")))).isInstanceOf(ProblemException.class);
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void thePolicyIsReadFromTheHistoryAndChangedFromWhatWasRead() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore first = world.start("policy-a")) {
      world.joinOnSignIn = false;
      world.signIn(first, "alice");
      TeamActions alices = first.bean(TeamActions.class);
      AdminMvc page = new AdminMvc(first.context(), first.bean(LocalListener.class).port());
      String org = ((Organizations.Created) run(alices, action("org-create", null, null, create("Acme")))).org().id();

      // A new organization's history holds an empty policy: the page reads it as GateRook's defaults, every
      // setting of them, with the version the history gives it.
      JsonNode read = page.expect(200, HttpMethod.GET, "/api/orgs/" + org + "/policy", null);
      assertThat(read.path("version").intValue()).isEqualTo(1);
      assertThat(read.path("share").path("maxDays").path("prod").intValue()).isEqualTo(90);
      assertThat(read.path("modes").path("copy").path("prod").stringValue()).isEqualTo("not-allowed");
      assertThat(read.path("sharing").path("enabled").booleanValue()).isTrue();

      // What the page read, one setting stricter, is set as it is: the whole policy, at the next version, without the
      // version it was read at.
      ObjectNode stricter = (ObjectNode) read.deepCopy();
      ((ObjectNode) stricter.get("share").get("maxDays")).put("prod", 30);
      page.expect(200, HttpMethod.PUT, "/api/orgs/" + org + "/policy", stricter.toString());
      OrgState set = world.logs.state(org);
      assertThat(set.policyVersion()).isEqualTo(2);
      assertThat(set.policy().path("share").path("maxDays").path("prod").intValue()).isEqualTo(30);
      assertThat(set.policy().path("modes").path("copy").path("prod").stringValue()).isEqualTo("not-allowed");
      assertThat(set.policy().has("version")).isFalse();

      // Sent again from the version it was made from, it is refused: the history moved past that version.
      JsonNode stale = page.expect(409, HttpMethod.PUT, "/api/orgs/" + org + "/policy", stricter.toString());
      assertThat(stale.path("title").asString("")).isEqualTo("Changed meanwhile");
      assertThat(stale.path("detail").asString("")).contains("changed since you opened it");
      assertThat(world.logs.state(org).seq()).isEqualTo(set.seq());
      // So is a looser one, before the prompt says anything.
      ObjectNode looser = stricter.deepCopy();
      ((ObjectNode) looser.get("share").get("maxDays")).put("prod", 180);
      assertThatThrownBy(() -> alices.describe(action("org-widen", org, null, policy(null, looser.toString()))))
          .isInstanceOf(ProblemException.class).hasMessageContaining("changed since you opened it");

      // From the version read now, the looser one is confirmed, and the prompt names what it lets in.
      looser.put("version", 2);
      confirm(alices, action("org-widen", org, null, policy(null, looser.toString())), "loosen the policy of “Acme”: "
          + "production shares last up to 180 days");
      JsonNode now = page.expect(200, HttpMethod.GET, "/api/orgs/" + org + "/policy", null);
      assertThat(now.path("version").intValue()).isEqualTo(3);
      assertThat(now.path("share").path("maxDays").path("prod").intValue()).isEqualTo(180);
      assertThat(world.logs.state(org).policyVersion()).isEqualTo(3);
      String path = "/api/orgs/" + org + "/policy";
      ObjectNode delegate = (ObjectNode) now.deepCopy();
      delegate.putObject("hosting").put("approval", "admins");
      assertThat(page.expect(422, HttpMethod.PUT, path, delegate.toString()).path("title").asString()).isEqualTo("Confirm in the desktop app");
      confirm(alices, action("org-widen", org, null, policy(null, delegate.toString())), "loosen the policy of “Acme”: "
          + "any organization administrator can authorize a host to receive credentials from an assigned host while the endpoint owner is offline");
      assertThat(first.bean(Organizations.class).get(org).hostApproval()).isEqualTo("admins");
      ObjectNode owner = (ObjectNode) page.expect(200, HttpMethod.GET, path, null).deepCopy();
      owner.putObject("hosting").put("approval", "owner");
      page.expect(200, HttpMethod.PUT, path, owner.toString());
      assertThat(world.logs.state(org).adminsApproveHosts()).isFalse();
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void aProposalIsListedDescribedAndSignedAsItsSignaturesSay() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore first = world.start("sign-a");
        TestCore second = world.start("sign-b"); TestCore third = world.start("sign-c")) {
      world.joinOnSignIn = false;
      world.signIn(first, "alice");
      TeamActions alices = first.bean(TeamActions.class);
      Organizations alicesOrgs = first.bean(Organizations.class);
      String org = ((Organizations.Created) run(alices, action("org-create", null, null, create("Acme")))).org().id();
      world.signIn(second, "bob");
      joins(second, first, org, "bob@acme.test", "let bob@acme.test join “Acme”");
      world.signIn(third, "carol");
      joins(third, first, org, "carol@acme.test", "let carol@acme.test join “Acme”");
      run(alices, action("org-root", org, null, root("admin", Organizations.memberId("test:bob"), null, null)));
      run(alices, action("org-root", org, null, root("admin", Organizations.memberId("test:carol"), null, null)));
      run(alices, action("org-root", org, null, root("threshold", null, 3, null)));
      assertThat(world.logs.state(org).k()).isEqualTo(3);
      TeamActions bobs = second.bean(TeamActions.class);
      TeamActions carols = third.bean(TeamActions.class);

      // Alice proposes to let one admin change the admins again. Bob's signature is the second of three: his
      // computer replays the operation with every rule but the number of signers, and it waits for Carol's.
      Organizations.Proposal lowering = (Organizations.Proposal) run(alices, action("org-root", org, null,
          root("threshold", null, 1, null)));
      Organizations.Proposal second2 = (Organizations.Proposal) confirm(bobs, action("org-root", org, null,
          root("sign", null, null, lowering.id())), "sign a change of “Acme” that another admin proposed: make "
              + "changes to the admins need 1");
      assertThat(second2.state()).isEqualTo("open");
      assertThat(world.logs.state(org).k()).isEqualTo(3);
      third.bean(OrgLogs.class).sync(org);
      TeamInbox.Inbox carolsInbox = third.bean(TeamInbox.class).inbox(true);
      assertThat(carolsInbox.proposals()).singleElement().satisfies(p -> {
        assertThat(p.words()).isEqualTo("make changes to the admins need 1");
        assertThat(p.by()).isEqualTo("alice@acme.test");
      });
      assertThatThrownBy(() -> bobs.describe(action("org-root", org, null, root("sign", null, null, lowering.id()))))
          .isInstanceOf(ProblemException.class).hasMessageContaining("signed this proposal already");

      // The Team Service lists the proposal with another operation's signature first, a deletion Alice withdrew.
      // Nobody's list shows it; the prompt would name what that signature carries, and nothing is signed.
      Organizations.Proposal deleting = (Organizations.Proposal) run(alices, action("org-root", org, null,
          root("delete", null, null, null)));
      String withdrawn = world.logs.org(org).proposals.get(deleting.id()).getFirst();
      alicesOrgs.withdrawProposal(org, deleting.id());
      OrgOperation.Parsed lower = OrgOperation.parse(world.logs.org(org).proposals.get(lowering.id()).getFirst()).op();
      ReviewServiceTap tap = new ReviewServiceTap(world);
      tap.on(r -> {
        if (!"GET".equals(r.getMethod()) || !r.getTarget().equals("/v1/orgs/" + org + "/proposals")) {
          return null;
        }
        ObjectNode p = TeamsJson.object().put("id", lowering.id()).put("org", org).put("opId", lower.id())
            .put("op", lower.op().wire()).put("needed", 3).put("state", "open")
            .put("expiresAt", lower.expiresAt().toString());
        p.set("payload", lower.payload().deepCopy());
        p.putArray("signatures").add(withdrawn);
        p.putArray("signers").add(OrgOperation.parse(withdrawn).signer());
        ArrayNode list = TeamsJson.MAPPER.createArrayNode();
        list.add(p);
        return TeamWorld.json(200, list);
      });
      assertThat(third.bean(Organizations.class).proposals(org)).isEmpty();
      assertThat(third.bean(TeamInbox.class).inbox(true).proposals()).isEmpty();
      TeamActions.Action signing = action("org-root", org, null, root("sign", null, null, lowering.id()));
      TeamActions.Described prompt = carols.describe(signing);
      assertThat(prompt.text()).isEqualTo("sign a change of “Acme” that another admin proposed: delete the "
          + "company, ending its teams, shares and grants");
      assertThatThrownBy(() -> carols.run(signing, prompt.confirmed())).isInstanceOf(ProblemException.class)
          .hasMessageContaining("otherwise than its signatures say");
      tap.clear();

      // Listed as it is, Carol's signature is the third: the change is made.
      Organizations.Proposal done = (Organizations.Proposal) confirm(carols, signing, "sign a change of “Acme” "
          + "that another admin proposed: make changes to the admins need 1");
      assertThat(done.state()).isEqualTo("appended");
      assertThat(world.logs.state(org).k()).isEqualTo(1);
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void aRequestToJoinIsListedAndDescribedAsItsCertificateSays() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("join-a")) {
      world.joinOnSignIn = false;
      world.signIn(core, "alice");
      TeamActions alices = core.bean(TeamActions.class);
      Organizations alicesOrgs = core.bean(Organizations.class);
      String org = ((Organizations.Created) run(alices, action("org-create", null, null, create("Acme")))).org().id();

      // Mallory asked to join from her computer; the Team Service lists the request under Bob's account and address.
      DeviceKey mallory = DeviceKey.generate(world.random);
      world.enroll(mallory, "mallory");
      String request = "jr_" + "m".repeat(12);
      world.logs.org(org).joinRequests.put(request, new String[] {"test:mallory", mallory.id()});
      ReviewServiceTap tap = new ReviewServiceTap(world);
      tap.on(r -> {
        if (!"GET".equals(r.getMethod()) || !r.getTarget().equals("/v1/orgs/" + org + "/admissions")) {
          return null;
        }
        ObjectNode a = TeamsJson.object().put("kind", "request").put("id", request).put("device", mallory.id())
            .put("at", java.time.Instant.now().toString());
        a.putObject("account").put("id", "ac_test_bob").put("accountKey", "test:bob").put("provider", "test")
            .put("organization", "acme.test").put("email", "bob@acme.test").put("name", "Bob");
        a.set("certificate", world.enrollCertificates.get(mallory.id()));
        return TeamWorld.json(200, TeamsJson.MAPPER.createArrayNode().add(a));
      });

      // The request names her by her certificate, says why it can't be admitted, and waits for nobody.
      assertThat(alicesOrgs.joinRequests(org)).singleElement().satisfies(j -> {
        assertThat(j.person().email()).isEqualTo("mallory@acme.test");
        assertThat(j.person().name()).isNull();
        assertThat(j.problem()).contains("another account");
      });
      TeamInbox.Inbox inbox = core.bean(TeamInbox.class).inbox(true);
      assertThat(inbox.joins()).singleElement().satisfies(j -> assertThat(j.problem()).isNotNull());
      assertThat(inbox.count()).isZero();
      // The prompt names whom the admission would name, and admitting refuses a request listed for somebody else.
      TeamActions.Action admitting = action("org-admit", org, request, join());
      TeamActions.Described prompt = alices.describe(admitting);
      assertThat(prompt.text()).isEqualTo("let mallory@acme.test join “Acme”");
      assertThatThrownBy(() -> alices.run(admitting, prompt.confirmed())).isInstanceOf(ProblemException.class)
          .hasMessageContaining("another account");
      assertThat(world.logs.state(org).members()).containsOnlyKeys("test:alice");
      assertThat(world.problems).isEmpty();
    }
  }
}
