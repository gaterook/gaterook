package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgState;
import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * Whether an invitation names its address external (docs/teams.md §6): what the team service admits, which counts an
 * address the company's own at its domains and at the domains its sources' people signed in with, and lets a company
 * of Entra tenants alone invite people from outside once it admits external members.
 */
class InvitesAsExternalTest {

  private static final String TENANT = "7b430506-1207-46b9-914e-d8f263e7460e";
  private static final OrgState.Source ACME_TENANT = new OrgState.Source("entra", TENANT);
  private static final OrgState.Source ACME_DOMAIN = new OrgState.Source("google", "acme.test");

  private static OrgState.Member member(String provider, String address, String organization, boolean external) {
    String name = address.substring(0, address.indexOf('@'));
    return new OrgState.Member(new OrgOperation.Account(provider, provider + ":" + name), address, external,
        organization, "dv_" + name, null, "certificate", "invite", "op_" + name, Instant.EPOCH);
  }

  @Test
  void aCompanyOfTenantsAloneInvitesOutsideAddressesAsExternalWhileItAdmitsExternalMembers() {
    var alice = member("entra", "alice@acme.onmicrosoft.com", TENANT, false);
    List<OrgState.Source> sources = List.of(ACME_TENANT);

    assertThat(Organizations.invitesAsExternal(sources, List.of(alice), true, "vd@msrv.dev"))
        .as("the team service admits an outside address only as external").isTrue();
    assertThat(Organizations.invitesAsExternal(sources, List.of(alice), true, "bob@acme.onmicrosoft.com"))
        .as("the domain Alice signed in with from the tenant").isFalse();
    assertThat(Organizations.invitesAsExternal(sources, List.of(alice), true, "BOB@ACME.ONMICROSOFT.COM")).isFalse();
    assertThat(Organizations.invitesAsExternal(sources, List.of(alice), false, "vd@msrv.dev"))
        .as("no external invitation while external members are off: the team service decides").isFalse();
    assertThat(Organizations.invitesAsExternal(sources, List.of(), true, "bob@acme.onmicrosoft.com"))
        .as("nobody of the tenant shows its domain yet").isTrue();
  }

  @Test
  void onlyMembersOfTheCompanysOwnSourcesShowItsDomains() {
    List<OrgState.Source> sources = List.of(ACME_TENANT);
    var partner = member("entra", "carol@partner.example", "another-tenant", true);
    var coded = member("email", "dave@gmail.com", null, true);

    assertThat(Organizations.invitesAsExternal(sources, List.of(partner, coded), true, "erin@partner.example"))
        .as("an external member's domain isn't the company's").isTrue();
    assertThat(Organizations.invitesAsExternal(sources, List.of(partner, coded), true, "fay@gmail.com")).isTrue();
    assertThat(Organizations.invitesAsExternal(sources,
        List.of(member("google", "gus@acme.onmicrosoft.com", TENANT, false)), true, "hal@acme.onmicrosoft.com"))
        .as("the same organization value of another provider").isTrue();
  }

  @Test
  void aCompanyWithDomainsInvitesEveryOtherAddressAsExternal() {
    List<OrgState.Source> sources = List.of(ACME_DOMAIN, ACME_TENANT);
    var alice = member("entra", "alice@acme.onmicrosoft.com", TENANT, false);
    var bob = member("google", "bob@acme.io", "acme.test", false);

    for (boolean allowExternal : new boolean[] {false, true}) {
      assertThat(Organizations.invitesAsExternal(sources, List.of(alice, bob), allowExternal, "carol@acme.test"))
          .isFalse();
      assertThat(Organizations.invitesAsExternal(sources, List.of(alice, bob), allowExternal, "carol@ACME.test"))
          .isFalse();
      assertThat(Organizations.invitesAsExternal(sources, List.of(alice, bob), allowExternal,
          "carol@acme.onmicrosoft.com")).as("a domain of the tenant's people").isFalse();
      assertThat(Organizations.invitesAsExternal(sources, List.of(alice, bob), allowExternal, "carol@acme.io"))
          .as("another domain of the Workspace's people").isFalse();
      assertThat(Organizations.invitesAsExternal(sources, List.of(alice, bob), allowExternal, "vd@msrv.dev"))
          .isTrue();
    }
  }
}
