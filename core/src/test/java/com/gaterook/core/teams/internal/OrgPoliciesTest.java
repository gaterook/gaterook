package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.testfixtures.TestCore;
import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * Whether a policy loosens the one in force (docs/teams.md §6), setting by setting: what makes changing it a
 * confirmed action. Whatever can't be shown to be as strict counts as looser.
 */
class OrgPoliciesTest {

  private static List<String> loosened(String now, String next) {
    return OrgPolicies.organization(TestCore.json(now), TestCore.json(next)).stream()
        .map(OrgPolicies.Loosened::path).toList();
  }

  @Test
  void eachSettingIsComparedByTheOrderOfItsValues() {
    assertThat(loosened("{\"sharing\":{\"enabled\":false}}", "{\"sharing\":{\"enabled\":true}}"))
        .containsExactly("sharing.enabled");
    assertThat(loosened("{\"sharing\":{\"enabled\":true}}", "{\"sharing\":{\"enabled\":false}}")).isEmpty();
    assertThat(loosened("{\"copy\":{\"requireProtection\":true}}", "{\"copy\":{\"requireProtection\":false}}"))
        .containsExactly("copy.requireProtection");
    assertThat(loosened("{\"modes\":{\"copy\":{\"prod\":\"not-allowed\"}}}",
        "{\"modes\":{\"copy\":{\"prod\":\"allowed\"}}}")).containsExactly("modes.copy.prod");
    assertThat(loosened("{\"verification\":{\"code\":{\"dev\":\"new-devices\"}}}",
        "{\"verification\":{\"code\":{\"dev\":\"always\"}}}")).isEmpty();
    assertThat(loosened("{\"verification\":{\"code\":{\"dev\":\"new-devices\"}}}",
        "{\"verification\":{\"code\":{\"dev\":\"never\"}}}")).containsExactly("verification.code.dev");
    assertThat(loosened("{\"reconfirm\":{\"days\":{\"prod\":7}}}", "{\"reconfirm\":{\"days\":{\"prod\":3}}}"))
        .isEmpty();
    assertThat(loosened("{\"reconfirm\":{\"days\":{\"prod\":7}}}", "{\"reconfirm\":{\"days\":{\"prod\":30}}}"))
        .containsExactly("reconfirm.days.prod");
    // Relaying only and going directly only can't be compared: either way round is no stricter.
    assertThat(loosened("{\"transport\":{\"relay\":\"auto\"}}", "{\"transport\":{\"relay\":\"relay-only\"}}"))
        .isEmpty();
    assertThat(loosened("{\"transport\":{\"relay\":\"direct-only\"}}", "{\"transport\":{\"relay\":\"relay-only\"}}"))
        .containsExactly("transport.relay");
  }

  @Test
  void whatCantBeShownToBeAsStrictIsLooser() {
    // The history holds no value yet: only the strictest value is as strict as the Team Service's default.
    assertThat(loosened("{}", "{\"sharing\":{\"enabled\":false},\"share\":{\"maxDays\":{\"prod\":1}}}")).isEmpty();
    assertThat(loosened("{}", "{\"share\":{\"maxDays\":{\"prod\":90}},\"transport\":{\"relay\":\"direct-only\"}}"))
        .containsExactly("share.maxDays.prod", "transport.relay");
    // A setting removed, a value of the wrong kind, a setting this version doesn't know that changes.
    assertThat(loosened("{\"sharing\":{\"enabled\":false}}", "{}")).containsExactly("sharing.enabled");
    assertThat(loosened("{\"sharing\":{\"enabled\":false}}", "{\"sharing\":{\"enabled\":\"false\"}}"))
        .containsExactly("sharing.enabled");
    assertThat(loosened("{\"reconfirm\":{\"days\":{\"prod\":7}}}", "{\"reconfirm\":{\"days\":{\"prod\":0}}}"))
        .containsExactly("reconfirm.days.prod");
    assertThat(loosened("{\"later\":{\"setting\":1}}", "{\"later\":{\"setting\":1}}")).isEmpty();
    assertThat(loosened("{\"later\":{\"setting\":1}}", "{\"later\":{\"setting\":2}}")).containsExactly(
        "later.setting");
    assertThat(loosened("{}", "{\"later\":true}")).containsExactly("later");
  }

  @Test
  void aTeamIsComparedByWhatItsSharesGet() {
    var org = TestCore.json("{\"share\":{\"maxDays\":{\"prod\":30}},\"sharing\":{\"enabled\":true}}");
    // Removing an override gives the team's shares the organization's value: looser than the override.
    assertThat(OrgPolicies.team(org, TestCore.json("{\"share\":{\"maxDays\":{\"prod\":7}}}"), TestCore.json("{}")))
        .extracting(OrgPolicies.Loosened::path).containsExactly("share.maxDays.prod");
    // An override as strict as the organization's value, or stricter, loosens nothing; one looser than it gives the
    // shares nothing, so it doesn't either.
    assertThat(OrgPolicies.team(org, TestCore.json("{}"), TestCore.json("{\"share\":{\"maxDays\":{\"prod\":7}}}")))
        .isEmpty();
    assertThat(OrgPolicies.team(org, TestCore.json("{}"), TestCore.json("{\"share\":{\"maxDays\":{\"prod\":60}}}")))
        .isEmpty();
    assertThat(OrgPolicies.team(org, TestCore.json("{\"share\":{\"maxDays\":{\"prod\":3}}}"),
        TestCore.json("{\"share\":{\"maxDays\":{\"prod\":7}}}"))).extracting(OrgPolicies.Loosened::path)
        .containsExactly("share.maxDays.prod");
  }

  @Test
  void thePromptNamesWhatALooserPolicyLetsHappenAndCountsTheRest() {
    var now = TestCore.json("{\"sharing\":{\"enabled\":false}}");
    // Named in the order of the settings; the rest, a setting this version doesn't know among them, counted.
    var next = TestCore.json("{\"sharing\":{\"enabled\":true,\"external\":{\"dev\":\"allowed\"}},\"modes\":{\"copy\":"
        + "{\"stage\":\"allowed\"}},\"share\":{\"maxDays\":{\"prod\":365}},\"later\":{\"setting\":true}}");
    assertThat(OrgPolicies.words(OrgPolicies.organization(now, next))).isEqualTo("sharing is on; development shares "
        + "may go to people outside the organization; copies of staging endpoints may be shared and 2 more settings");
    assertThat(OrgPolicies.words(OrgPolicies.organization(now, TestCore.json("{\"sharing\":{\"enabled\":false},"
        + "\"lease\":{\"days\":{\"prod\":{\"default\":2}}}}")))).isEqualTo("a copy of a production endpoint runs 2 "
        + "days on a lease by default");
    assertThat(OrgPolicies.words(OrgPolicies.organization(now, TestCore.json("{}")))).isEqualTo("one setting that "
        + "GateRook can't name");
  }
}
