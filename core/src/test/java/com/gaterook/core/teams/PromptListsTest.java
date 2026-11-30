package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.core.teams.internal.OrgPolicies;
import com.gaterook.teams.protocol.TeamsJson;
import java.util.List;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;

/**
 * A prompt that names only the first few things an action widens comes with all of them as its detail, which main
 * shows before the prompt: the page orders what it asks for, so it would choose what the prompt names.
 */
class PromptListsTest {
  private static final String SHARE = "sh_AAAAAAAAAAAAAAAAAAAAAA";
  private static final String ORG = "og" + "a".repeat(23);

  @Test
  void addingPeopleToAShareListsEveryoneThePromptDoesNotName() {
    var actions = new TeamActions(null, shares(), null, null, null);
    var six = IntStream.rangeClosed(1, 6).mapToObj(i -> new Shares.Invitee("p" + i + "@acme.test", i == 6)).toList();
    var shown = actions.describe(invite(six));
    assertThat(shown.text()).contains("p5@acme.test and 1 more").doesNotContain("p6@acme.test");
    assertThat(shown.detail()).isEqualTo("Everyone it invites: p1@acme.test, p2@acme.test, p3@acme.test, p4@acme.test, "
        + "p5@acme.test, p6@acme.test (outside your organization).");
    assertThat(actions.describe(invite(six.subList(0, 5))).detail()).isNull();
  }

  @Test
  void wideningASharesToolsListsEveryWideningThePromptDoesNotName() {
    Shares shares = shares();
    var tools = List.of(new Shares.Offered("db", "a", "READ_ONLY"));
    var widened = List.of("a on db: Read only", "b on db: Read only", "c on db: Read only", "d on db: Bypass");
    when(shares.toolChange(SHARE, tools)).thenReturn(new Shares.ToolChange(List.of(), widened, List.of()));
    var actions = new TeamActions(null, shares, null, null, null);
    var change = new TeamActions.Action("share-tools", SHARE, null, null, null, null, null, null, null, null, null, null,
        null, null, null, tools);
    var shown = actions.describe(change);
    assertThat(shown.text()).endsWith("c on db: Read only and 1 more");
    assertThat(shown.detail()).isEqualTo("Everything it widens: a on db: Read only; b on db: Read only; c on db: Read only; "
        + "d on db: Bypass.");
    when(shares.toolChange(SHARE, tools)).thenReturn(new Shares.ToolChange(List.of(), widened.subList(0, 3), List.of()));
    assertThat(actions.describe(change).detail()).isNull();
  }

  @Test
  void invitingToAnOrganizationListsEveryAddressThePromptDoesNotName() {
    var actions = new TeamActions(null, null, null, organizations(), null);
    var four = List.of("dee@acme.test", "bea@acme.test", "cy@acme.test", "al@acme.test");
    var shown = actions.describe(new TeamActions.Action("org-admit", null, null, ORG, null, null, null, null, null,
        new TeamActions.OrgChange("invite", null, null, null, four, null, null, null, null, null, null, null, null)));
    assertThat(shown.text()).startsWith("invite al@acme.test, bea@acme.test, cy@acme.test and 1 more to “Acme”");
    assertThat(shown.detail()).isEqualTo("Everyone it invites: al@acme.test, bea@acme.test, cy@acme.test, dee@acme.test.");
    assertThat(actions.describe(new TeamActions.Action("org-admit", null, null, ORG, null, null, null, null, null,
        new TeamActions.OrgChange("invite", null, null, null, four.subList(0, 3), null, null, null, null, null, null, null,
            null))).detail()).isNull();
  }

  @Test
  void aLooserPolicyListsEverySettingThePromptDoesNotName() {
    Organizations orgs = organizations();
    var policy = TeamsJson.object().put("later", 1);
    var four = List.of(new OrgPolicies.Loosened("sharing.enabled", "sharing is on"),
        new OrgPolicies.Loosened("modes.copy.dev", "copies of development endpoints may be shared"),
        new OrgPolicies.Loosened("proxies.serve.dev", "hosts may serve development endpoints"),
        new OrgPolicies.Loosened("later", null));
    when(orgs.policyChange(ORG, null, policy)).thenReturn(new Organizations.PolicyChange(null, null, policy, 4, four));
    var actions = new TeamActions(null, null, null, orgs, null);
    var change = new TeamActions.Action("org-widen", null, null, ORG, null, null, null, null, null,
        new TeamActions.OrgChange("policy", null, null, null, null, null, null, null, null, null, null, null, null, null,
            policy));
    var shown = actions.describe(change);
    assertThat(shown.text()).endsWith("hosts may serve development endpoints and 1 more setting");
    assertThat(shown.detail()).isEqualTo("Every setting it loosens: sharing is on; copies of development endpoints may "
        + "be shared; hosts may serve development endpoints; later, which GateRook can't name.");
    when(orgs.policyChange(ORG, null, policy)).thenReturn(new Organizations.PolicyChange(null, null, policy, 4,
        four.subList(0, 3)));
    assertThat(actions.describe(change).detail()).isNull();
  }

  private static TeamActions.Action invite(List<Shares.Invitee> people) {
    return new TeamActions.Action("share-invite", SHARE, null, null, null, null, null, null, null, null, null, null,
        null, null, null, null, people);
  }

  private static Shares shares() {
    Shares shares = mock(Shares.class);
    Shares.Share offered = mock(Shares.Share.class);
    when(shares.list()).thenReturn(List.of(offered));
    when(offered.id()).thenReturn(SHARE);
    when(offered.title()).thenReturn("Dev data");
    return shares;
  }

  private static Organizations organizations() {
    Organizations orgs = mock(Organizations.class);
    Organizations.Org org = mock(Organizations.Org.class);
    when(orgs.get(ORG)).thenReturn(org);
    when(org.followed()).thenReturn(true);
    when(org.key()).thenReturn(mock(Organizations.Key.class));
    when(org.name()).thenReturn("Acme");
    return orgs;
  }
}
