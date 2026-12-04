package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_INVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_UPDATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ROOT_CHANGE;
import static com.gaterook.teams.protocol.OrgOperation.Op.SOURCE_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.SOURCE_REMOVE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.teams.protocol.OrgLog.Rule;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Trusted domains (docs/teams.md §6): any admin binds any domain, since nobody joins by a domain, only by accepting an
 * invitation; a domain says who of the invited counts as the company's own, by their Workspace domain or by the
 * address their identity provider vouches for (a Microsoft account's verified address). Version 2 of the rules.
 */
class OrgLogTrustedDomainsTest {

  private static final String TENANT = "7b430506-1207-46b9-914e-d8f263e7460e";

  private OrgWorld w;
  private OrgWorld.Person alex;
  private OrgWorld.Person priya;
  private OrgSigner recovery;

  @BeforeEach
  void company() {
    w = new OrgWorld();
    alex = w.person("alex", "acme.com");
    priya = w.person("priya", "acme.com");
    recovery = OrgRecovery.signer(OrgRecovery.newCode(w.random));
    w.append(w.genesis(alex, "company", recovery));
    w.admit(alex, priya);
  }

  private void rule(Rule rule, List<String> jws) {
    assertThat(w.refused(jws).rule()).isEqualTo(rule);
  }

  private ObjectNode domain(String domain) {
    ObjectNode f = w.fields();
    f.put("provider", "google");
    f.put("domain", domain);
    return f;
  }

  /** A Microsoft account: its organization is its tenant, and its address one the tenant verified. */
  private OrgWorld.Person microsoft(String name, String address) {
    OrgWorld.Person base = w.person(name, "acme.com");
    return new OrgWorld.Person(name, new OrgOperation.Account("entra", "entra:" + TENANT + ":" + name), address,
        TENANT, base.devices(), base.certificate());
  }

  private int required(List<String> jws) {
    OrgOperation.Signed signed = OrgOperation.parse(jws.getFirst());
    return OrgLog.requiredVersion(w.state, signed.op(), signed.signer());
  }

  /**
   * An account of an emailed code stays external even where a company trusts the public mail domain its address is
   * at, which the core and the Team Service never let it do: the log's own rule says so too.
   */
  @Test
  void anEmailedCodesAccountIsNeverTheCompanysOwnByItsAddress() {
    w.append(w.op(ORG_UPDATE, w.fields().put("allowExternal", true), alex.signer()));
    w.append(w.op(SOURCE_ADD, domain("outlook.com"), alex.signer()));
    String address = "pat@outlook.com";
    OrgWorld.Person base = w.person("pat", "outlook.com");
    OrgWorld.Person pat = new OrgWorld.Person("pat", new OrgOperation.Account(EmailIdentity.PROVIDER,
        EmailIdentity.accountKey(address)), address, null, base.devices(), base.certificate());
    assertThat(w.state.own(EmailIdentity.PROVIDER, null, address)).isFalse();
    assertThat(w.state.own("google", null, "sam@outlook.com")).as("anybody else's address at the domain").isTrue();
    List<String> invited = w.op(MEMBER_INVITE, w.invite(address, true, null, java.time.Duration.ofDays(7)),
        alex.signer());
    w.append(invited);
    assertThat(w.refused(w.op(MEMBER_ADD, w.add(pat, "invite", OrgWorld.opId(invited), false), alex.signer())))
        .as("admitted as the company's own").isNotNull();
    w.append(w.op(MEMBER_ADD, w.add(pat, "invite", OrgWorld.opId(invited), true), alex.signer()));
    assertThat(w.state.members().get(pat.key()).external()).isTrue();
  }

  // --- Binding -------------------------------------------------------------------------------------------------

  @Test
  void anyAdminTrustsAnyDomainAndTheHistorySaysHowEachWasBound() {
    List<String> trusting = w.op(SOURCE_ADD, domain("partner.example"), alex.signer());
    assertThat(required(trusting)).as("version 1 refuses a domain that isn't the admin's own").isEqualTo(2);
    w.append(trusting);
    OrgState.Binding trusted = w.state.binding(new OrgState.Source("google", "partner.example")).orElseThrow();
    assertThat(trusted.how()).isEqualTo("trusted");
    assertThat(trusted.account()).isEqualTo(alex.key());
    assertThat(trusted.address()).isEqualTo(alex.address());
    assertThat(trusted.at()).isEqualTo(w.now);
    assertThat(w.state.binding(new OrgState.Source("google", "acme.com")).orElseThrow().how()).isEqualTo("create");

    // A member who isn't an admin, the recovery key and a computer the log doesn't name bind nothing.
    rule(Rule.SIGNER, w.op(SOURCE_ADD, domain("acme.dev"), priya.signer()));
    rule(Rule.SIGNER, w.op(SOURCE_ADD, domain("acme.dev"), recovery));
    rule(Rule.SIGNER, w.op(SOURCE_ADD, domain("acme.dev"), alex.signer(1)));
    // A tenant is bound only by an admin of it, and an address is no domain.
    ObjectNode tenant = w.fields();
    tenant.put("provider", "entra");
    tenant.put("tenant", TENANT);
    rule(Rule.SIGNER, w.op(SOURCE_ADD, tenant, alex.signer()));
    rule(Rule.PRECONDITION, w.op(SOURCE_ADD, domain("192.168.0.1"), alex.signer()));

    // An admin's own domain is bound as their account's, which version 1 replays too.
    OrgWorld.Person beth = w.person("beth", "acme.io");
    w.append(w.op(ORG_UPDATE, w.fields().put("allowExternal", true), alex.signer()));
    w.admit(alex, beth, true);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(beth.rootEntry(0)), List.of(), 1), alex.signer()));
    List<String> own = w.op(SOURCE_ADD, domain("acme.io"), beth.signer());
    assertThat(required(own)).isEqualTo(1);
    w.append(own);
    assertThat(w.state.binding(new OrgState.Source("google", "acme.io")).orElseThrow().how()).isEqualTo("account");
  }

  // --- Who is the company's own ------------------------------------------------------------------------------------

  @Test
  void aMicrosoftAccountWhoseVerifiedAddressIsAtATrustedDomainIsTheCompanysOwn() {
    w.append(w.op(SOURCE_ADD, domain("partner.example"), alex.signer()));
    OrgWorld.Person bob = microsoft("bob", "bob@partner.example");
    List<String> inv = w.op(MEMBER_INVITE, w.invite(bob.address(), false, null, Duration.ofDays(7)), alex.signer());
    w.append(inv);
    List<String> admitting = w.op(MEMBER_ADD, w.add(bob, "invite", OrgWorld.opId(inv), false), alex.signer());
    assertThat(required(admitting)).as("version 1 wanted him external").isEqualTo(2);
    w.append(admitting);
    assertThat(w.state.members().get(bob.key()).external()).isFalse();
    assertThat(w.state.members().get(bob.key()).organization()).isEqualTo(TENANT);

    // Somebody of the company's Workspace domain is admitted by their domain, which version 1 replays as well.
    OrgWorld.Person sam = w.person("sam", "acme.com");
    List<String> samsInvitation = w.op(MEMBER_INVITE, w.invite(sam.address(), false, null, Duration.ofDays(7)),
        alex.signer());
    w.append(samsInvitation);
    List<String> samIn = w.op(MEMBER_ADD, w.add(sam, "invite", OrgWorld.opId(samsInvitation), false), alex.signer());
    assertThat(required(samIn)).isEqualTo(1);

    // A Microsoft account at another domain is external, which the company must allow.
    OrgWorld.Person dan = microsoft("dan", "dan@elsewhere.example");
    List<String> dansInvitation = w.op(MEMBER_INVITE, w.invite(dan.address(), false, null, Duration.ofDays(7)),
        alex.signer());
    w.append(dansInvitation);
    rule(Rule.PRECONDITION, w.op(MEMBER_ADD, w.add(dan, "invite", OrgWorld.opId(dansInvitation), false),
        alex.signer()));
  }

  @Test
  void anAdmissionThatStillSaysExternalForATrustedAddressKeepsThemTheCompanysOwn() {
    // As version 1 signed it: external, on an external invitation, while the company allowed that.
    w.append(w.op(SOURCE_ADD, domain("partner.example"), alex.signer()));
    w.append(w.op(ORG_UPDATE, w.fields().put("allowExternal", true), alex.signer()));
    OrgWorld.Person bob = microsoft("bob", "bob@partner.example");
    List<String> inv = w.op(MEMBER_INVITE, w.invite(bob.address(), true, null, Duration.ofDays(7)), alex.signer());
    w.append(inv);
    List<String> admitting = w.op(MEMBER_ADD, w.add(bob, "invite", OrgWorld.opId(inv), true), alex.signer());
    assertThat(required(admitting)).isEqualTo(1);
    w.append(admitting);
    assertThat(w.state.members().get(bob.key()).external()).isFalse();
  }

  @Test
  void bindingASourceMakesItsEarlierExternalMembersTheCompanysOwnByDomainOrAddress() {
    OrgWorld.Person beth = w.person("beth", "partner.example");
    OrgWorld.Person bob = microsoft("bob", "bob@partner.example");
    OrgWorld.Person carl = w.person("carl", "other.org");
    w.append(w.op(ORG_UPDATE, w.fields().put("allowExternal", true), alex.signer()));
    w.admit(alex, beth, true);
    w.admit(alex, bob, true);
    w.admit(alex, carl, true);
    assertThat(w.state.members().get(bob.key()).external()).isTrue();

    w.append(w.op(SOURCE_ADD, domain("partner.example"), alex.signer()));
    assertThat(w.state.members().get(beth.key()).external()).as("by her Workspace domain").isFalse();
    assertThat(w.state.members().get(bob.key()).external()).as("by his verified address").isFalse();
    assertThat(w.state.members().get(carl.key()).external()).isTrue();

    // Unbinding leaves them as they are; whoever comes from it now is external again.
    w.append(w.op(SOURCE_REMOVE, domain("partner.example"), alex.signer()));
    assertThat(w.state.members().get(beth.key()).external()).isFalse();
    assertThat(w.state.members().get(bob.key()).external()).isFalse();
    OrgWorld.Person dana = w.person("dana", "partner.example");
    w.admit(alex, dana, true);
    assertThat(w.state.members().get(dana.key()).external()).isTrue();
  }

  @Test
  void aMicrosoftAccountAtTheCreatorsDomainIsTheCompanysOwnByItsVerifiedAddress() {
    // The company binds acme.com, Alex's own, and no tenant: a tenant member is its own by their address alone.
    OrgWorld.Person bob = microsoft("bob", "bob@acme.com");
    List<String> inv = w.op(MEMBER_INVITE, w.invite(bob.address(), false, null, Duration.ofDays(7)), alex.signer());
    w.append(inv);
    // acme.com is the company's domain (the creator's own): Bob's verified address is at it.
    List<String> admitting = w.op(MEMBER_ADD, w.add(bob, "invite", OrgWorld.opId(inv), false), alex.signer());
    assertThat(required(admitting)).isEqualTo(2);
    w.append(admitting);
    assertThat(w.state.own("entra", TENANT, "bob@acme.com")).isTrue();
    assertThat(w.state.byOrganization("entra", TENANT)).isFalse();
    assertThat(w.state.byAddress("bob@acme.com")).isTrue();
    assertThat(w.state.byAddress("bob@elsewhere.example")).isFalse();
  }

  // --- Replay stays deterministic -----------------------------------------------------------------------------------

  @Test
  void replayingTheSameEntriesGivesTheSameStateAndAKeptStateOfOlderRulesDoesntRead() {
    OrgWorld.Person bob = microsoft("bob", "bob@partner.example");
    w.append(w.op(ORG_UPDATE, w.fields().put("allowExternal", true), alex.signer()));
    w.admit(alex, bob, true);
    w.append(w.op(SOURCE_ADD, domain("partner.example"), alex.signer()));

    OrgLog.Result first = OrgLog.replay(w.entries);
    OrgLog.Result second = OrgLog.replay(w.entries);
    assertThat(first.valid()).isTrue();
    assertThat(Jcs.text(first.state().toJson())).isEqualTo(Jcs.text(second.state().toJson()))
        .isEqualTo(Jcs.text(w.state.toJson()));
    OrgState kept = OrgState.fromJson(w.state.toJson());
    assertThat(kept).isEqualTo(w.state);
    assertThat(kept.binding(new OrgState.Source("google", "partner.example")).orElseThrow().how()).isEqualTo("trusted");

    ObjectNode older = w.state.toJson();
    for (var source : (ArrayNode) older.get("sources")) {
      ((ObjectNode) source).remove(List.of("how", "account", "address", "at"));
    }
    assertThatThrownBy(() -> OrgState.fromJson(older)).isInstanceOf(ProtocolException.class);
  }

  @Test
  void aGenesisAndEverythingElseNeedNoNewerRules() {
    assertThat(OrgLog.requiredVersion(null, OrgOperation.parse(w.entries.getFirst().op().getFirst()).op(),
        alex.device().id())).isEqualTo(1);
    assertThat(required(w.op(ORG_UPDATE, w.fields().put("name", "Acme Labs"), alex.signer()))).isEqualTo(1);
    assertThat(required(w.op(SOURCE_REMOVE, domain("acme.com"), alex.signer()))).isEqualTo(1);
  }

  // --- Domain names ------------------------------------------------------------------------------------------------

  @Test
  void aTypedDomainIsNormalizedOrRefused() {
    assertThat(DomainNames.normalize("  Acme.IO.  ")).isEqualTo("acme.io");
    assertThat(DomainNames.normalize("bücher.example")).isEqualTo("xn--bcher-kva.example");
    assertThat(DomainNames.unicode("xn--bcher-kva.example")).isEqualTo("bücher.example");
    assertThat(DomainNames.ofAddress("bob@partner.example")).isEqualTo("partner.example");
    assertThat(DomainNames.isName("10.0.0.1")).isFalse();
    for (String refused : List.of("", "acme", "10.0.0.1", "alex@acme.io", "https://acme.io", "acme..io", "-acme.io",
        "ac me.io", "acme.io/x", "straße.example", "a​cme.io", "x".repeat(64) + ".io", "acme.io:443")) {
      assertThatThrownBy(() -> DomainNames.normalize(refused)).as(refused).isInstanceOf(ProtocolException.class);
    }
  }
}
