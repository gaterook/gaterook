package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import tools.jackson.databind.JsonNode;

/**
 * A company's trusted domains (docs/teams.md §6): any admin trusts any domain, without proof, in a confirmed action
 * signed into its history. A domain brings nobody in, since people join only by accepting an invitation: it counts
 * the people the company invites there as its own, by the address their identity provider vouches for. A domain
 * that isn't the admin's own is trusted only once every member's computer reads such a binding, and a newcomer whose
 * GateRook can't read the history updates first.
 */
class TrustedDomainsIT {

  private static TeamActions.Action action(String kind, String org, TeamActions.OrgChange change) {
    return new TeamActions.Action(kind, null, null, org, null, null, null, null, null, change);
  }

  private static TeamActions.OrgChange create(String name) {
    return new TeamActions.OrgChange(null, name, "company", false, null, null, null, null, null, null, null, null,
        null);
  }

  private static TeamActions.OrgChange invite(String address) {
    return new TeamActions.OrgChange("invite", null, null, null, List.of(address), null, null, null, null, null, null,
        null, null);
  }

  private static TeamActions.OrgChange widen(String what) {
    return new TeamActions.OrgChange(what, null, null, null, null, null, null, null, null, null, null, null, null);
  }

  private static TeamActions.Action trust(String org, String domain) {
    return action("org-widen", org, new TeamActions.OrgChange("domain", null, null, null, null, null, null, null, null,
        null, null, null, null, null, null, null, null, null, domain));
  }

  private static Object run(TeamActions actions, TeamActions.Action a) {
    return actions.run(a, actions.describe(a).confirmed());
  }

  private static Object confirm(TeamActions actions, TeamActions.Action a, String text) {
    TeamActions.Described shown = actions.describe(a);
    assertThat(shown.text()).isEqualTo(text);
    return actions.run(a, shown.confirmed());
  }

  /** {@code address} accepts the invitation to {@code org} on {@code core}, after looking at the company. */
  private static void accepts(TestCore core, String org) {
    Organizations theirs = core.bean(Organizations.class);
    theirs.accept(theirs.invitations().stream().filter(i -> i.org().equals(org)).findFirst().orElseThrow().id(), org,
        theirs.firstContact(org).genesis());
  }

  private static String device(TestCore core) {
    return core.bean(Teams.class).status().device().id();
  }

  private static String refusal(Runnable r) {
    try {
      r.run();
    } catch (ProblemException e) {
      return e.getMessage();
    }
    throw new AssertionError("Not refused");
  }

  @Test
  void anAdminTrustsAnyDomainOnceEveryMembersComputerReadsIt() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore first = world.start("trusted-a");
        TestCore second = world.start("trusted-b"); TestCore third = world.start("trusted-c");
        TestCore fourth = world.start("trusted-d")) {
      world.joinOnSignIn = false;
      world.signIn(first, "alice");
      TeamActions alices = first.bean(TeamActions.class);
      Organizations alicesOrgs = first.bean(Organizations.class);
      String org = ((Organizations.Created) run(alices, action("org-create", null, create("Acme")))).org().id();
      run(alices, action("org-widen", org, widen("external")));

      // Bob, of the company's domain, joins as its own; Carol, of partner.example, as an external member.
      world.signIn(second, "bob");
      run(alices, action("org-admit", org, invite("bob@acme.test")));
      accepts(second, org);
      world.domain = "partner.example";
      world.signIn(third, "carol");
      world.domain = "acme.test";
      run(alices, action("org-admit", org, invite("carol@partner.example")));
      accepts(third, org);
      TestCore.await(() -> world.logs.state(org).members().size() == 3, "Alice's computer admits Bob and Carol");
      assertThat(world.logs.state(org).members().get("test:carol").external()).isTrue();

      // Bob's computer runs a GateRook that reads only the older rules. The field names him, and a domain that isn't
      // Alice's own waits for him: nothing is signed, and the prompt isn't even shown.
      String bobsDevice = device(second);
      world.olderComputers.add(bobsDevice);
      Organizations.TrustedDomains field = alicesOrgs.domains(org);
      assertThat(field.own()).as("Alice's own domain is the company's since it was made").isNull();
      assertThat(field.provider()).isEqualTo("test");
      assertThat(field.serviceReady()).isTrue();
      assertThat(field.behind()).extracting(Organizations.Behind::address).containsExactly("bob@acme.test");
      long seq = world.logs.state(org).seq();
      assertThat(refusal(() -> alices.describe(trust(org, "partner.example"))))
          .contains("every member's computer needs a GateRook that reads it").contains("Waiting for bob@acme.test");

      // What is never a company's own domain is refused before any prompt: a suffix many owners share, a public
      // email domain, an address, a single label; and a domain trusted already.
      assertThat(refusal(() -> alices.describe(trust(org, "co.uk")))).contains("a suffix many owners share");
      assertThat(refusal(() -> alices.describe(trust(org, "Gmail.com")))).contains("public email domain");
      assertThat(refusal(() -> alices.describe(trust(org, "outlook.com")))).contains("public email domain");
      assertThat(refusal(() -> alices.describe(trust(org, "10.0.0.1")))).contains("Type a domain name");
      assertThat(refusal(() -> alices.describe(trust(org, "intranet")))).contains("Type a domain name");
      assertThat(refusal(() -> alices.describe(trust(org, "carol@partner.example")))).contains("Type a domain name");
      assertThat(refusal(() -> alices.describe(trust(org, "ACME.test.")))).contains("is one of Acme's domains");
      // Only an admin trusts a domain.
      assertThat(refusal(() -> second.bean(TeamActions.class).describe(trust(org, "beta.example"))))
          .contains("Only an admin of Acme adds its domains");
      // The page's routes only say that it is confirmed.
      AdminMvc page = new AdminMvc(first.context(), first.bean(LocalListener.class).port());
      page.expect(422, HttpMethod.POST, "/api/orgs/" + org + "/sources", null);
      JsonNode shown = page.expect(200, HttpMethod.GET, "/api/orgs/" + org + "/domains", null);
      assertThat(shown.path("behind").get(0).path("address").asString("")).isEqualTo("bob@acme.test");
      assertThat(world.logs.state(org).seq()).isEqualTo(seq);

      // Bob updates; his next request says so. Alice trusts partner.example as she typed it, and the prompt names
      // Carol, whom it makes the company's own.
      world.olderComputers.remove(bobsDevice);
      second.bean(Organizations.class).list();
      assertThat(alicesOrgs.domains(org).behind()).isEmpty();
      confirm(alices, trust(org, " Partner.Example. "), "trust partner.example in “Acme”: people it invites at "
          + "partner.example count as its own, including carol@partner.example, who was external until now");
      OrgState trusted = world.logs.state(org);
      OrgState.Source partner = new OrgState.Source("test", "partner.example");
      assertThat(trusted.sources()).contains(partner);
      assertThat(trusted.binding(partner)).hasValueSatisfying(b -> {
        assertThat(b.how()).isEqualTo("trusted");
        assertThat(b.address()).isEqualTo("alice@acme.test");
      });
      assertThat(trusted.members().get("test:carol").external()).isFalse();
      assertThat(world.logs.org(org).requiredVersion).isEqualTo(2);
      assertThat(alicesOrgs.get(org).sources()).filteredOn(s -> "partner.example".equals(s.domain())).singleElement()
          .satisfies(s -> {
            assertThat(s.how()).isEqualTo("trusted");
            assertThat(s.by()).isEqualTo("alice@acme.test");
            assertThat(s.at()).isNotNull();
          });
      assertThat(refusal(() -> alices.describe(trust(org, "partner.example"))))
          .contains("partner.example is one of Acme's domains already");

      // Dave's GateRook reads only the older rules: the history he would join needs the newer ones, so he updates
      // before he can accept. Then he joins, as the company's own.
      world.signIn(fourth, "dave");
      run(alices, action("org-admit", org, invite("dave@acme.test")));
      world.olderComputers.add(device(fourth));
      assertThat(refusal(() -> accepts(fourth, org))).contains("needs a newer GateRook on the computer this is for");
      world.olderComputers.remove(device(fourth));
      accepts(fourth, org);
      TestCore.await(() -> world.logs.state(org).member("test:dave"), "Alice's computer admits Dave");
      assertThat(world.logs.state(org).members().get("test:dave").external()).isFalse();

      // Removing the domain narrows: the page's, at once. Carol stays a member and stays the company's own.
      page.expect(204, HttpMethod.DELETE, "/api/orgs/" + org + "/sources/test:partner.example", null);
      assertThat(world.logs.state(org).sources()).doesNotContain(partner);
      assertThat(world.logs.state(org).members().get("test:carol").external()).isFalse();
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void anAddressAtATrustedDomainCountsAsTheCompanysOwnWhateverItsWorkspaceSays() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore first = world.start("by-address-a");
        TestCore second = world.start("by-address-b"); TestCore third = world.start("by-address-c")) {
      world.joinOnSignIn = false;
      world.signIn(first, "alice");
      TeamActions alices = first.bean(TeamActions.class);
      Organizations alicesOrgs = first.bean(Organizations.class);
      String org = ((Organizations.Created) run(alices, action("org-create", null, create("Acme")))).org().id();
      world.signIn(second, "bob");
      run(alices, action("org-admit", org, invite("bob@acme.test")));
      accepts(second, org);
      TestCore.await(() -> world.logs.state(org).member("test:bob"), "Alice's computer admits Bob");
      run(alices, trust(org, "partner.example"));
      assertThat(world.logs.state(org).allowExternal()).as("external members stay off").isFalse();

      // Erin's identity provider vouches for erin@partner.example, while her Workspace is partner-corp.test, which
      // Acme doesn't trust: like a Microsoft account, whose tenant says nothing of its address.
      world.domain = "partner-corp.test";
      world.mailDomain = "partner.example";
      world.signIn(third, "erin");
      world.domain = "acme.test";
      world.mailDomain = null;
      run(alices, action("org-admit", org, invite("erin@partner.example")));
      assertThat(world.logs.state(org).invitations().values()).singleElement()
          .satisfies(i -> assertThat(i.external()).as("invited as the company's own").isFalse());

      // While Bob's computer reads only the older rules, which count her by her Workspace alone, the admission of
      // her as the company's own waits.
      String bobsDevice = device(second);
      world.olderComputers.add(bobsDevice);
      accepts(third, org);
      assertThat(alicesOrgs.completeInvitations(org)).isZero();
      assertThat(world.logs.state(org).member("test:erin")).isFalse();

      // Once he updated, Alice's computer admits her as the company's own, with the Workspace her certificate names.
      world.olderComputers.remove(bobsDevice);
      second.bean(Organizations.class).list();
      TestCore.await(() -> alicesOrgs.completeInvitations(org) == 1 || world.logs.state(org).member("test:erin"),
          "Alice's computer admits Erin");
      OrgState.Member erin = world.logs.state(org).members().get("test:erin");
      assertThat(erin.external()).isFalse();
      assertThat(erin.organization()).isEqualTo("partner-corp.test");
      assertThat(erin.address()).isEqualTo("erin@partner.example");
      assertThat(world.problems).isEmpty();
    }
  }
}
