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
    var admins = TestCore.json("{\"hosting\":{\"approval\":\"admins\"}}");
    var absent = TestCore.json("{}");
    assertThat(OrgPolicies.complete(absent).path("hosting").path("approval").asString()).isEqualTo("owner");
    assertThat(OrgPolicies.organization(admins, absent)).isEmpty();
    assertThat(OrgPolicies.words(OrgPolicies.organization(absent, admins)))
        .contains("administrator", "credentials", "owner is offline");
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
  void anEmptyPolicyIsTheDefaults() {
    var defaults = OrgPolicies.complete(TestCore.json("{}"));
    assertThat(defaults.path("share").path("maxDays").path("prod").intValue()).isEqualTo(90);
    assertThat(defaults.path("modes").path("copy").path("prod").stringValue()).isEqualTo("not-allowed");
    // People outside the organization may use every environment by default, production too (the owner's decision of
    // 2026-11-21); an admin locks it in the policy.
    for (String env : new String[] {"dev", "stage", "prod"}) {
      assertThat(defaults.path("sharing").path("external").path(env).stringValue()).isEqualTo("allowed");
    }
    assertThat(defaults.path("lease").path("days").path("prod").path("default").intValue()).isEqualTo(1);
    assertThat(defaults.path("remote").path("limits").path("bytesPerHour").longValue()).isEqualTo(64L * 1024 * 1024);
    // Every setting this version knows, and nothing else.
    assertThat(defaults.toString()).doesNotContain("version");
    var stated = OrgPolicies.complete(TestCore.json("{\"share\":{\"maxDays\":{\"prod\":30}},"
        + "\"later\":{\"setting\":1}}"));
    assertThat(stated.path("share").path("maxDays").path("prod").intValue()).isEqualTo(30);
    assertThat(stated.path("share").path("maxDays").path("dev").intValue()).isEqualTo(365);
    assertThat(stated.path("later").path("setting").intValue()).isEqualTo(1);
    // The history holds no value yet: what is in force is the default, so a value is compared with it.
    assertThat(loosened("{}", defaults.toString())).isEmpty();
    assertThat(loosened("{}", "{\"sharing\":{\"enabled\":false},\"share\":{\"maxDays\":{\"prod\":1}}}")).isEmpty();
    assertThat(loosened("{}", "{\"share\":{\"maxDays\":{\"prod\":90}},\"transport\":{\"relay\":\"direct-only\"}}"))
        .isEmpty();
    assertThat(loosened("{}", "{\"share\":{\"maxDays\":{\"prod\":120}},\"modes\":{\"copy\":{\"prod\":\"allowed\"}}}"))
        .containsExactly("modes.copy.prod", "share.maxDays.prod");
    // A whole policy with one setting stricter, or one looser, than the defaults the history stands for.
    var stricter = OrgPolicies.complete(TestCore.json("{\"reconfirm\":{\"days\":{\"prod\":3}}}"));
    assertThat(loosened("{}", stricter.toString())).isEmpty();
    var copies = OrgPolicies.complete(TestCore.json("{\"proxies\":{\"serve\":{\"prod\":\"allowed\"}}}"));
    assertThat(loosened("{}", copies.toString())).containsExactly("proxies.serve.prod");
  }

  @Test
  void whatCantBeShownToBeAsStrictIsLooser() {
    // A setting the new policy leaves out is at its default again; a value of the wrong kind, a setting this version
    // doesn't know that changes.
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
    var now = TestCore.json("{\"sharing\":{\"enabled\":false,\"external\":{\"dev\":\"not-allowed\"}},\"modes\":"
        + "{\"copy\":{\"stage\":\"not-allowed\"}}}");
    // Named in the order of the settings; the rest, a setting this version doesn't know among them, counted.
    var next = TestCore.json("{\"sharing\":{\"enabled\":true,\"external\":{\"dev\":\"allowed\"}},\"modes\":{\"copy\":"
        + "{\"stage\":\"allowed\"}},\"share\":{\"maxDays\":{\"prod\":365}},\"later\":{\"setting\":true}}");
    assertThat(OrgPolicies.words(OrgPolicies.organization(now, next))).isEqualTo("sharing is on; development shares "
        + "may go to people outside the organization; copies of staging endpoints may be shared and 2 more settings");
    assertThat(OrgPolicies.words(OrgPolicies.organization(now, TestCore.json("{\"sharing\":{\"enabled\":false,"
        + "\"external\":{\"dev\":\"not-allowed\"}},\"modes\":{\"copy\":{\"stage\":\"not-allowed\"}},\"lease\":{\"days\":"
        + "{\"prod\":{\"default\":2}}}}")))).isEqualTo("a copy of a production endpoint runs 2 days on a lease by "
        + "default");
    // Left out, the settings are at their defaults again, and said so.
    assertThat(OrgPolicies.words(OrgPolicies.organization(now, TestCore.json("{}")))).isEqualTo("sharing is on; "
        + "development shares may go to people outside the organization; copies of staging endpoints may be shared");
    assertThat(OrgPolicies.words(OrgPolicies.organization(TestCore.json("{}"), TestCore.json("{\"later\":1}"))))
        .isEqualTo("one setting that GateRook can't name");
  }
}
