package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_ACCEPT;
import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_DESIGNATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_END;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_INVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_REMOVE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_UNINVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_DELETE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_UPDATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.POLICY_SET;
import static com.gaterook.teams.protocol.OrgOperation.Op.ROOT_CHANGE;
import static com.gaterook.teams.protocol.OrgOperation.Op.SOURCE_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.SOURCE_REMOVE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_CREATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_DELETE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_REMOVE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_UPDATE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.teams.protocol.OrgLog.Rule;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/** The replay rules of an organization's log, operation by operation and rule by rule (docs/teams.md §6). */
class OrgLogTest {

  private OrgWorld w;
  private OrgWorld.Person alex;
  private OrgWorld.Person priya;
  private OrgWorld.Person sam;
  private OrgSigner recovery;

  @BeforeEach
  void company() {
    w = new OrgWorld();
    alex = w.person("alex", "acme.com");
    priya = w.person("priya", "acme.com");
    sam = w.person("sam", "acme.com");
    recovery = OrgRecovery.signer(OrgRecovery.newCode(w.random));
    w.append(w.genesis(alex, "company", recovery));
  }

  private void rule(Rule rule, List<String> jws) {
    assertThat(w.refused(jws).rule()).isEqualTo(rule);
  }

  private void makeAdmin(OrgWorld.Person p, int device, int k, OrgSigner... signers) {
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(p.rootEntry(device)), List.of(), k), signers));
  }

  // --- The genesis -----------------------------------------------------------------------------------------------

  @Test
  void theGenesisMakesTheCreatorTheOnlyMemberAndAdmin() {
    OrgState s = w.state;
    assertThat(s.id()).isEqualTo(OrgIds.orgId(OrgOperation.parse(w.entries.getFirst().op().getFirst()).op().bytes()));
    assertThat(s.kind()).isEqualTo("company");
    assertThat(s.members()).containsOnlyKeys(alex.key());
    assertThat(s.admins()).containsExactly(alex.key());
    assertThat(s.k()).isEqualTo(1);
    assertThat(s.recovery()).isPresent();
    assertThat(s.sources()).containsExactly(new OrgState.Source("google", "acme.com"));
    assertThat(s.admissionHosts()).isEqualTo("internal");
    assertThat(s.allowExternal()).isFalse();
    assertThat(s.policyVersion()).isEqualTo(1);
    assertThat(s.companyCode()).isEqualTo(OrgIds.companyCode(w.entries.getFirst().hash())).matches("(\\d{5} ){4}\\d{5}");
    assertThat(s.access(alex.key(), w.now)).contains(OrgState.Access.ADMIN);
    assertThat(s.access(priya.key(), w.now)).isEmpty();
    // The creator was admitted from the device that signed, so the log names it as theirs.
    assertThat(s.members().get(alex.key()).device()).isEqualTo(alex.device().id());
    assertThat(s.devices(alex.key(), s.headAt())).containsOnlyKeys(alex.device().id());
    assertThat(s.attested(alex.device().id(), s.headAt())).map(OrgState.Attested::account).contains(alex.key());
    assertThat(s.attested(alex.devices().get(1).id(), s.headAt())).isEmpty();
  }

  @Test
  void aGenesisIsSignedByItsCreatorsDeviceAndBindsTheCreatorsOwnSource() {
    OrgWorld other = new OrgWorld();
    OrgWorld.Person creator = other.person("lee", "beta.com");
    OrgWorld.Person stranger = other.person("mallory", "evil.com");

    // Signed by a device that isn't in its root set.
    ObjectNode payload = OrgOperation.parse(other.genesis(creator, "company", null).getFirst()).op().payload();
    assertThat(other.refused(List.of(OrgOperation.sign(stranger.signer(), payload))).rule()).isEqualTo(Rule.SIGNER);

    // A company bound to a domain its creator's certificate doesn't name.
    ObjectNode f = OrgOperation.parse(other.genesis(creator, "company", null).getFirst()).op().payload();
    ObjectNode wrongSource = genesisFields(f);
    wrongSource.putArray("sources").add(OrgOperation.source("google", "evil.com"));
    assertThat(other.refused(List.of(sign(other, creator, wrongSource))).rule()).isEqualTo(Rule.PRECONDITION);

    // A group has no sources; a threshold above one is refused at creation.
    ObjectNode groupWithSource = genesisFields(f);
    groupWithSource.put("kind", "group");
    assertThat(other.refused(List.of(sign(other, creator, groupWithSource))).rule()).isEqualTo(Rule.PRECONDITION);
    ObjectNode twoOfOne = genesisFields(f);
    twoOfOne.put("k", 2);
    assertThat(other.refused(List.of(sign(other, creator, twoOfOne))).rule()).isEqualTo(Rule.PRECONDITION);

    // Another person's device in the creator's root set.
    ObjectNode foreignRoot = genesisFields(f);
    foreignRoot.withArray("roots").add(stranger.rootEntry(0));
    assertThat(other.refused(List.of(sign(other, creator, foreignRoot))).rule()).isEqualTo(Rule.PRECONDITION);

    // A log starts with a genesis at position 0, and has one.
    other.append(other.genesis(creator, "group", null));
    assertThat(other.refused(other.genesis(creator, "group", null)).rule()).isEqualTo(Rule.MALFORMED);
  }

  private static ObjectNode genesisFields(ObjectNode payload) {
    ObjectNode f = payload.deepCopy();
    for (String common : new String[] {"v", "type", "nonce", "op", "iat", "exp"}) {
      f.remove(common);
    }
    return f;
  }

  private static String sign(OrgWorld world, OrgWorld.Person p, ObjectNode fields) {
    return OrgOperation.sign(p.signer(),
        OrgOperation.payload(OrgOperation.Op.ORG_CREATE, null, -1, world.now, fields, world.random));
  }

  // --- The root set ------------------------------------------------------------------------------------------

  @Test
  void anAddedAdminDeviceBelongsToAMember() {
    rule(Rule.PRECONDITION, w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0)), List.of(), 1),
        alex.signer()));
    w.admit(alex, priya);
    makeAdmin(priya, 0, 1, alex.signer());
    assertThat(w.state.admins()).containsExactly(alex.key(), priya.key());
    assertThat(w.state.access(priya.key(), w.now)).contains(OrgState.Access.ADMIN);
  }

  @Test
  void aRootChangeNeedsKDistinctRootSignersOfTheCurrentSet() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    makeAdmin(priya, 0, 2, alex.signer());
    assertThat(w.state.k()).isEqualTo(2);

    // One signer is not enough at k = 2, nor the same signer twice, nor a member's device as the second.
    List<ObjectNode> add = List.of(sam.rootEntry(0));
    rule(Rule.SIGNER, w.op(ROOT_CHANGE, w.rootChange(add, List.of(), 2), alex.signer()));
    List<String> once = w.op(ROOT_CHANGE, w.rootChange(add, List.of(), 2), alex.signer());
    rule(Rule.SIGNATURE, List.of(once.getFirst(), once.getFirst()));
    rule(Rule.SIGNER, w.op(ROOT_CHANGE, w.rootChange(add, List.of(), 2), alex.signer(), sam.signer()));
    // A computer of an admin that the log doesn't name signs nothing.
    rule(Rule.SIGNER, w.op(ROOT_CHANGE, w.rootChange(add, List.of(), 2), alex.signer(), alex.signer(1)));

    w.append(w.op(ROOT_CHANGE, w.rootChange(add, List.of(), 2), alex.signer(), priya.signer()));
    assertThat(w.state.admins()).containsExactly(alex.key(), priya.key(), sam.key());

    // Single-admin operations still need one admin, whatever k is.
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), sam.signer()));
  }

  @Test
  void theLastAdminDeviceStaysAndTheThresholdStaysWithinTheSet() {
    String alexDevice = alex.device().id();
    rule(Rule.PRECONDITION, w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(alexDevice), 1), alex.signer()));
    rule(Rule.PRECONDITION, w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(), 3), alex.signer()));
    rule(Rule.PRECONDITION, w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(), 1), alex.signer()));
    // Removing the recovery key leaves one device and k = 1: allowed.
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(recovery.id()), 1), alex.signer()));
    assertThat(w.state.recovery()).isEmpty();
    rule(Rule.PRECONDITION, w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(recovery.id()), 1), alex.signer()));
  }

  @Test
  void anAdminWhoseLastDeviceLeavesTheRootSetIsAClient() {
    w.admit(alex, priya);
    makeAdmin(priya, 0, 1, alex.signer());
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(priya.device().id()), 1), alex.signer()));
    assertThat(w.state.admin(priya.key())).isFalse();
    assertThat(w.state.access(priya.key(), w.now)).contains(OrgState.Access.CLIENT);
    // Removed from the root set, the device signs nothing an admin signs.
    rule(Rule.SIGNER, w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), priya.signer()));
  }

  @Test
  void theRecoveryKeyRestoresAnAdminAndSignsOnlyRootOperations() {
    // Every admin device is lost: the recovery key adds this computer's device.
    DeviceKey newComputer = DeviceKey.generate(w.random);
    ObjectNode entry = OrgOperation.deviceSigner(newComputer.publicKey(), alex.account(), alex.address(),
        alex.organization(), alex.certificate());
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(entry), List.of(alex.device().id()), 1), recovery));
    assertThat(w.state.rootDevices(alex.key())).extracting(OrgState.Signer::id).containsExactly(newComputer.id());
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), OrgSigner.of(newComputer)));

    rule(Rule.SIGNER, w.op(TEAM_CREATE, w.team("tm_platform_02", "Data"), recovery));

    // Replacing the code: the old recovery key leaves and a new one joins in one change; at most one at a time.
    OrgSigner next = OrgRecovery.signer(OrgRecovery.newCode(w.random));
    OrgSigner third = OrgRecovery.signer(OrgRecovery.newCode(w.random));
    rule(Rule.PRECONDITION, w.op(ROOT_CHANGE, w.rootChange(List.of(OrgOperation.recoverySigner(next.publicKey())),
        List.of(), 1), OrgSigner.of(newComputer)));
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(OrgOperation.recoverySigner(next.publicKey())),
        List.of(recovery.id()), 1), OrgSigner.of(newComputer)));
    rule(Rule.SIGNER, w.op(ROOT_CHANGE, w.rootChange(List.of(OrgOperation.recoverySigner(third.publicKey())),
        List.of(next.id()), 1), recovery));
  }

  @Test
  void aRootDeviceThatLeftTheRootSetSignsOnlyWhatTheLogStillNamesItFor() {
    w.admit(alex, priya);
    // Priya was admitted from her first computer and administers from her second.
    makeAdmin(priya, 1, 1, alex.signer());
    assertThat(w.state.devices(priya.key(), w.state.headAt())).containsOnlyKeys(priya.device().id(), priya.devices().get(1).id());
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), priya.signer(1)));
    // The computer she was admitted from is hers, but not an admin's.
    rule(Rule.SIGNER, w.op(TEAM_CREATE, w.team("tm_platform_02", "Data"), priya.signer(0)));

    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(priya.devices().get(1).id()), 1), alex.signer()));
    assertThat(w.state.devices(priya.key(), w.state.headAt())).containsOnlyKeys(priya.device().id());
    assertThat(w.state.attested(priya.devices().get(1).id(), w.state.headAt())).isEmpty();
    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", priya, "member"), alex.signer()));
    rule(Rule.SIGNER, w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", priya, null), priya.signer(1)));
    w.append(w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", priya, null), priya.signer(0)));
  }

  // --- The organization ----------------------------------------------------------------------------------------

  @Test
  void settingsChangeByOneAdmin() {
    ObjectNode update = w.fields();
    update.put("name", "Acme Corp");
    update.put("allowExternal", true);
    update.putObject("admission").put("hosts", "none");
    w.append(w.op(ORG_UPDATE, update, alex.signer()));
    assertThat(w.state.name()).isEqualTo("Acme Corp");
    assertThat(w.state.allowExternal()).isTrue();
    assertThat(w.state.admissionHosts()).isEqualTo("none");

    w.admit(alex, priya);
    ObjectNode rename = w.fields();
    rename.put("name", "Priya's");
    rule(Rule.SIGNER, w.op(ORG_UPDATE, rename, priya.signer()));
  }

  @Test
  void aGroupHasNoExternalMembersToAllowAndNoSources() {
    OrgWorld g = new OrgWorld();
    OrgWorld.Person lee = g.person("lee", "gmail.com");
    g.append(g.genesis(lee, "group", null));
    ObjectNode update = g.fields();
    update.put("allowExternal", true);
    assertThat(g.refused(g.op(ORG_UPDATE, update, lee.signer())).rule()).isEqualTo(Rule.PRECONDITION);
    assertThat(g.refused(g.op(SOURCE_ADD, source("gmail.com"), lee.signer())).rule()).isEqualTo(Rule.PRECONDITION);
  }

  @Test
  void deletingNeedsKRootSignersAndEndsEverything() {
    w.admit(alex, priya);
    makeAdmin(priya, 0, 2, alex.signer());
    rule(Rule.SIGNER, w.op(ORG_DELETE, w.fields(), alex.signer()));
    w.append(w.op(ORG_DELETE, w.fields(), alex.signer(), priya.signer()));
    assertThat(w.state.deleted()).isTrue();
    assertThat(w.state.member(alex.key())).isFalse();
    assertThat(w.state.access(alex.key(), w.now)).isEmpty();
    assertThat(w.state.admin(alex.key())).isFalse();
    rule(Rule.PRECONDITION, w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
  }

  private ObjectNode source(String domain) {
    ObjectNode f = w.fields();
    f.put("provider", "google");
    f.put("domain", domain);
    return f;
  }

  @Test
  void anAdminTrustsAnyDomainBindsOnlyTheirOwnTenantAndTheLastSourceStays() {
    // Since version 2 an admin trusts any domain (docs/teams.md §6); a tenant is bound only by an admin of it.
    ObjectNode tenant = w.fields();
    tenant.put("provider", "entra");
    tenant.put("tenant", "7b430506-1207-46b9-914e-d8f263e7460e");
    rule(Rule.SIGNER, w.op(SOURCE_ADD, tenant, alex.signer()));
    rule(Rule.PRECONDITION, w.op(SOURCE_ADD, source("10.0.0.1"), alex.signer()));
    rule(Rule.PRECONDITION, w.op(SOURCE_ADD, source("acme.com"), alex.signer()));
    rule(Rule.PRECONDITION, w.op(SOURCE_REMOVE, source("acme.com"), alex.signer()));
    w.append(w.op(SOURCE_ADD, source("other.com"), alex.signer()));
    assertThat(w.state.binding(new OrgState.Source("google", "other.com")).orElseThrow().how()).isEqualTo("trusted");
    w.append(w.op(SOURCE_REMOVE, source("other.com"), alex.signer()));

    // Beth's certificate is of another domain: she joins as an external member, which the company must allow, and
    // as an admin binds the domain her own certificate names.
    OrgWorld.Person beth = w.person("beth", "acme.io");
    rule(Rule.PRECONDITION, w.op(MEMBER_INVITE, w.invite(beth.address(), true, null, Duration.ofDays(7)),
        alex.signer()));
    w.append(w.op(ORG_UPDATE, w.fields().put("allowExternal", true), alex.signer()));
    w.admit(alex, beth, true);
    makeAdmin(beth, 0, 1, alex.signer());
    w.append(w.op(SOURCE_ADD, source("acme.io"), beth.signer()));
    assertThat(w.state.sources()).hasSize(2);
    w.append(w.op(SOURCE_REMOVE, source("acme.com"), beth.signer()));
    assertThat(w.state.sources()).containsExactly(new OrgState.Source("google", "acme.io"));
  }

  @Test
  void aPolicyIsSetAtItsNextVersion() {
    ObjectNode f = w.fields();
    f.putObject("policy").put("sharing", false);
    f.put("version", 3);
    rule(Rule.PRECONDITION, w.op(POLICY_SET, f, alex.signer()));
    f.put("version", 2);
    w.append(w.op(POLICY_SET, f, alex.signer()));
    assertThat(w.state.policyVersion()).isEqualTo(2);
    assertThat(w.state.policy().get("sharing").booleanValue()).isFalse();

    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    ObjectNode team = f.deepCopy();
    team.put("team", "tm_platform_01");
    team.put("version", 2);
    w.append(w.op(POLICY_SET, team, alex.signer()));
    assertThat(w.state.teams().get("tm_platform_01").policyVersion()).isEqualTo(2);
    team.put("team", "tm_nowhere_0001");
    team.put("version", 2);
    rule(Rule.PRECONDITION, w.op(POLICY_SET, team, alex.signer()));
  }

  @Test
  void anOrganizationOptsIntoAdministratorHostApprovalInItsSignedPolicy() {
    assertThat(w.state.policy().has("hosting")).isFalse();
    assertThat(w.state.adminsApproveHosts()).isFalse();
    ObjectNode change = w.fields().put("version", 2);
    var policy = change.putObject("policy").putObject("hosting");
    policy.put("approval", "admins");
    w.append(w.op(POLICY_SET, change, alex.signer()));
    assertThat(OrgState.fromJson(w.state.toJson()).adminsApproveHosts()).isTrue();
    change.put("version", 3);
    change.put("team", "tm_platform_01");
    assertThatThrownBy(() -> w.op(POLICY_SET, change, alex.signer())).isInstanceOf(ProtocolException.class);
    change.remove("team");
    policy.put("approval", "unknown");
    assertThatThrownBy(() -> w.op(POLICY_SET, change, alex.signer())).isInstanceOf(ProtocolException.class);
    policy.put("approval", "owner");
    w.append(w.op(POLICY_SET, change, alex.signer()));
    assertThat(w.state.adminsApproveHosts()).isFalse();
  }

  @Test
  void shareHostAssignmentsBindAnEnrolledDeviceAndKeepDemotionsWhenTheCompanyOptsOut() {
    var op = OrgOperation.Op.SHARE_HOST;
    w.admit(alex, priya);
    w.admit(alex, sam);
    String root = "sh_demo_0123456";
    var choice = w.fields().put("share", root).put("owner", alex.device().id())
        .put("anchor", B64.encode(Hashes.sha256("root-offer"))).put("baseRevision", 1).put("revision", 1)
        .put("address", priya.address()).put("device", priya.device().id()).put("role", "host");
    choice.set("account", priya.account().toJson());
    rule(Rule.PRECONDITION, w.op(op, choice, alex.signer()));
    var change = w.fields().put("version", 2);
    var hosting = change.putObject("policy").putObject("hosting");
    hosting.put("approval", "admins");
    w.append(w.op(POLICY_SET, change, alex.signer()));
    rule(Rule.PRECONDITION, w.op(op, choice.deepCopy().put("device", sam.device().id()), alex.signer()));
    w.append(w.op(op, choice, alex.signer()));
    rule(Rule.PRECONDITION, w.op(op, choice, alex.signer()));
    var second = choice.deepCopy().put("revision", 2).put("device", sam.device().id()).put("address", sam.address()).put("role", "client");
    second.set("account", sam.account().toJson());
    rule(Rule.PRECONDITION, w.op(op, second.deepCopy().put("anchor", B64.encode(Hashes.sha256("other"))), alex.signer()));
    w.append(w.op(op, second, alex.signer()));
    assertThat(OrgState.fromJson(w.state.toJson()).shareHosts(root).orElseThrow().members().get(priya.key()).role()).isEqualTo("host");
    change.put("version", 3);
    hosting.put("approval", "owner");
    w.append(w.op(POLICY_SET, change, alex.signer()));
    var remaining = w.state.shareHosts(root).orElseThrow();
    assertThat(remaining.members()).containsOnlyKeys(sam.key());
    assertThat(remaining.members().get(sam.key()).role()).isEqualTo("client");
    assertThat(remaining.revision()).isEqualTo(2);
    rule(Rule.PRECONDITION, w.op(op, choice.deepCopy().put("revision", 3), alex.signer()));
  }

  // --- Members -------------------------------------------------------------------------------------------------

  @Test
  void anAdminCanAmendOnlyAnOpenInvitationsTeamsAtTheCurrentHead() {
    var op = OrgOperation.Op.MEMBER_INVITE_TEAMS;
    var one = "tm_platform01";
    var two = "tm_product001";
    w.admit(alex, sam);
    w.append(w.op(TEAM_CREATE, w.team(one, "Platform"), alex.signer()));
    w.append(w.op(TEAM_CREATE, w.team(two, "Product"), alex.signer()));
    var signed = w.op(MEMBER_INVITE, w.invite(priya.address(), false, one, Duration.ofDays(5)), alex.signer());
    w.append(signed);
    var id = OrgWorld.opId(signed);
    var original = w.state.invitations().get(id);
    assertThat(OrgState.fromJson(w.state.toJson()).invitations().get(id).teams()).containsExactly(one);
    var change = w.fields().put("invite", id);
    change.putArray("teams").add(one).add(two);
    rule(Rule.SIGNER, w.op(op, change, sam.signer()));
    var stale = w.op(op, change, alex.signer());
    var invalid = change.deepCopy();
    invalid.putArray("teams").add(one).add("tm_absent01");
    rule(Rule.PRECONDITION, w.op(op, invalid, alex.signer()));
    invalid.putArray("teams").add(one).add(one);
    assertThatThrownBy(() -> w.op(op, invalid, alex.signer())).isInstanceOf(ProtocolException.class);
    w.append(w.op(op, change, alex.signer()));
    var edited = w.state.invitations().get(id);
    assertThat(edited.teams()).containsExactly(one, two);
    assertThat(edited.until()).isEqualTo(original.until());
    assertThat(edited.by()).isEqualTo(original.by());
    assertThat(OrgState.fromJson(w.state.toJson()).invitations().get(id)).isEqualTo(edited);
    rule(Rule.PRECONDITION, stale);
    w.append(w.op(MEMBER_ADD, w.add(priya, "invite", id, false), alex.signer()));
    assertThat(w.state.teamRole(one, priya.key())).isEqualTo("member");
    assertThat(w.state.teamRole(two, priya.key())).isEqualTo("member");
    rule(Rule.PRECONDITION, w.op(op, change, alex.signer()));
  }

  @Test
  void withdrawnExpiredAndDeletedTeamsCannotBeReactivatedThroughAnInvitation() {
    var one = "tm_platform01";
    var two = "tm_product001";
    w.append(w.op(TEAM_CREATE, w.team(one, "Platform"), alex.signer()));
    w.append(w.op(TEAM_CREATE, w.team(two, "Product"), alex.signer()));
    var fields = w.invite(priya.address(), false, null, Duration.ofHours(3));
    fields.putArray("teams").add(one).add(two);
    var signed = w.op(MEMBER_INVITE, fields, alex.signer());
    w.append(signed);
    var id = OrgWorld.opId(signed);
    w.append(w.op(TEAM_DELETE, w.fields().put("team", one), alex.signer()));
    assertThat(w.state.invitations().get(id).teams()).containsExactly(two);
    var clear = w.fields().put("invite", id);
    clear.putArray("teams");
    var olderInvite = w.op(MEMBER_INVITE, w.invite(priya.address(), false, two, Duration.ofDays(2)), alex.signer());
    w.append(w.op(OrgOperation.Op.MEMBER_INVITE_TEAMS, clear, alex.signer()));
    assertThat(w.state.invitations().get(id).teams()).isEmpty();
    rule(Rule.OVERTAKEN, olderInvite);
    var historical = w.state.toJson();
    ((ObjectNode) historical.get("invitations").get(0)).put("team", one);
    assertThat(OrgState.fromJson(historical).invitations().get(id).teams()).isEmpty();
    w.later(Duration.ofHours(4));
    rule(Rule.PRECONDITION, w.op(OrgOperation.Op.MEMBER_INVITE_TEAMS, clear, alex.signer()));
    var again = w.op(MEMBER_INVITE, w.invite(priya.address(), false, two, Duration.ofDays(1)), alex.signer());
    w.append(again);
    clear.put("invite", OrgWorld.opId(again));
    w.append(w.op(MEMBER_UNINVITE, w.fields().put("invite", OrgWorld.opId(again)), alex.signer()));
    rule(Rule.PRECONDITION, w.op(OrgOperation.Op.MEMBER_INVITE_TEAMS, clear, alex.signer()));
  }

  @Test
  void anInvitationIsCompletedOnceForItsAddressWhileOpen() {
    List<String> inv = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofDays(7)),
        alex.signer());
    w.append(inv);
    String id = OrgWorld.opId(inv);
    assertThat(w.state.invitations()).containsOnlyKeys(id);

    rule(Rule.PRECONDITION, w.op(MEMBER_ADD, w.add(sam, "invite", id, false).put("address", sam.address()),
        alex.signer()));
    List<String> add = w.op(MEMBER_ADD, w.add(priya, "invite", id, false), alex.signer());
    w.append(add);
    assertThat(w.state.member(priya.key())).isTrue();
    assertThat(w.state.invitations()).isEmpty();
    assertThat(w.state.access(priya.key(), w.now)).contains(OrgState.Access.CLIENT);
    // The invitation was used; and the very same operation can't be appended again.
    rule(Rule.REPLAYED, add);
  }

  @Test
  void anAdminWithdrawsAnInvitationWhileItIsOpen() {
    w.admit(alex, sam);
    List<String> inv = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofDays(7)),
        alex.signer());
    w.append(inv);
    String id = OrgWorld.opId(inv);
    ObjectNode withdraw = w.fields().put("invite", id);
    // Only an admin withdraws it, and only an invitation that is open.
    rule(Rule.SIGNER, w.op(MEMBER_UNINVITE, withdraw, sam.signer()));
    rule(Rule.PRECONDITION, w.op(MEMBER_UNINVITE, w.fields().put("invite", "A".repeat(43)),
        alex.signer()));
    w.append(w.op(MEMBER_UNINVITE, withdraw, alex.signer()));
    assertThat(w.state.invitations()).isEmpty();
    // It is gone: it admits nobody, and can't be withdrawn again.
    rule(Rule.PRECONDITION, w.op(MEMBER_ADD, w.add(priya, "invite", id, false), alex.signer()));
    rule(Rule.PRECONDITION, w.op(MEMBER_UNINVITE, withdraw, alex.signer()));

    // One that ended, or that was used, is no longer there to withdraw.
    List<String> brief = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofHours(2)),
        alex.signer());
    w.append(brief);
    w.later(Duration.ofHours(3));
    rule(Rule.PRECONDITION, w.op(MEMBER_UNINVITE, w.fields().put("invite", OrgWorld.opId(brief)), alex.signer()));
    List<String> used = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofDays(7)),
        alex.signer());
    w.append(used);
    w.append(w.op(MEMBER_ADD, w.add(priya, "invite", OrgWorld.opId(used), false), alex.signer()));
    rule(Rule.PRECONDITION, w.op(MEMBER_UNINVITE, w.fields().put("invite", OrgWorld.opId(used)), alex.signer()));
  }

  @Test
  void anInvitationThatEndedAdmitsNobody() {
    List<String> inv = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofHours(2)),
        alex.signer());
    w.append(inv);
    w.later(Duration.ofHours(3));
    rule(Rule.PRECONDITION, w.op(MEMBER_ADD, w.add(priya, "invite", OrgWorld.opId(inv), false), alex.signer()));
    assertThat(w.state.invitations()).as("an ended invitation leaves the state at the next entry").hasSize(1);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    assertThat(w.state.invitations()).isEmpty();
  }

  @Test
  void aCompanyWithoutExternalMembersInvitesAndAdmitsNoExternalPerson() {
    rule(Rule.PRECONDITION, w.op(MEMBER_INVITE, w.invite("lee@beta.com", true, null, Duration.ofDays(7)),
        alex.signer()));
    rule(Rule.PRECONDITION, w.op(MEMBER_ADD, w.add(priya, "request", "jr_0123456789ab", true), alex.signer()));
    // A member's address isn't invited again.
    rule(Rule.PRECONDITION, w.op(MEMBER_INVITE, w.invite(alex.address(), false, null, Duration.ofDays(7)),
        alex.signer()));
  }

  @Test
  void anInvitationToATeamPutsTheMemberInIt() {
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    List<String> inv = w.op(MEMBER_INVITE, w.invite(priya.address(), false, "tm_platform_01", Duration.ofDays(7)),
        alex.signer());
    w.append(inv);
    w.append(w.op(MEMBER_ADD, w.add(priya, "invite", OrgWorld.opId(inv), false), alex.signer()));
    assertThat(w.state.teamRole("tm_platform_01", priya.key())).isEqualTo("member");
  }

  @Test
  void aHostAdmitsInternalPeopleThroughItsShareWhenTheOrganizationLetsIt() {
    w.admit(alex, priya);
    // Priya hosts from her second computer; she was admitted from her first.
    List<String> d = w.op(HOST_DESIGNATE, w.designate(priya, null, 1, Duration.ofDays(30), "serve"),
        alex.signer());
    w.append(d);
    // A designated member who hasn't accepted is no host yet.
    rule(Rule.SIGNER, w.op(MEMBER_ADD, w.add(sam, "offer", "sh_0123456789abcdefghijkl", false), priya.signer(1)));
    w.append(w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(d), priya.devices().get(1).id()), priya.signer(1)));
    assertThat(w.state.access(priya.key(), w.now)).contains(new OrgState.Access(OrgState.Access.Kind.HOST, null));

    // Only through a share, only an internal person, and only from the computer that holds the role.
    rule(Rule.SIGNER, w.op(MEMBER_ADD, w.add(sam, "request", "jr_0123456789ab", false), priya.signer(1)));
    rule(Rule.SIGNER, w.op(MEMBER_ADD, w.add(sam, "offer", "sh_0123456789abcdefghijkl", true), priya.signer(1)));
    rule(Rule.SIGNER, w.op(MEMBER_ADD, w.add(sam, "offer", "sh_0123456789abcdefghijkl", false), priya.signer(0)));
    w.append(w.op(MEMBER_ADD, w.add(sam, "offer", "sh_0123456789abcdefghijkl", false), priya.signer(1)));
    assertThat(w.state.members().get(sam.key()).how()).isEqualTo("offer");
    assertThat(w.state.members().get(sam.key()).device()).isEqualTo(sam.device().id());

    ObjectNode none = w.fields();
    none.putObject("admission").put("hosts", "none");
    w.append(w.op(ORG_UPDATE, none, alex.signer()));
    OrgWorld.Person kim = w.person("kim", "acme.com");
    rule(Rule.SIGNER, w.op(MEMBER_ADD, w.add(kim, "offer", "sh_0123456789abcdefghijkl", false), priya.signer(1)));
  }

  @Test
  void aRemovalNeedsAnAdminOrIsTheMembersOwnAndNeverRemovesAnAdmin() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    rule(Rule.SIGNER, w.op(MEMBER_REMOVE, w.remove(sam, "removed"), priya.signer()));
    rule(Rule.SIGNER, w.op(MEMBER_REMOVE, w.remove(sam, "left"), priya.signer()));
    rule(Rule.PRECONDITION, w.op(MEMBER_REMOVE, w.remove(alex, "removed"), alex.signer()));
    rule(Rule.PRECONDITION, w.op(MEMBER_REMOVE, w.remove(alex, "left"), alex.signer()));

    w.append(w.op(MEMBER_REMOVE, w.remove(sam, "left"), sam.signer()));
    assertThat(w.state.member(sam.key())).isFalse();
    w.append(w.op(MEMBER_REMOVE, w.remove(priya, "removed"), alex.signer()));
    assertThat(w.state.members()).containsOnlyKeys(alex.key());
    rule(Rule.PRECONDITION, w.op(MEMBER_REMOVE, w.remove(priya, "removed"), alex.signer()));
  }

  @Test
  void aRemovalTakesTheMembersTeamsAndHostRoleAndAnOldAdditionDoesntBringThemBack() {
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    List<String> inv = w.op(MEMBER_INVITE, w.invite(priya.address(), false, "tm_platform_01", Duration.ofDays(7)),
        alex.signer());
    w.append(inv);
    List<String> add = w.op(MEMBER_ADD, w.add(priya, "invite", OrgWorld.opId(inv), false), alex.signer());
    w.append(add);
    w.append(w.op(HOST_DESIGNATE, w.designate(priya, "tm_platform_01", 1, Duration.ofDays(30), "serve"),
        alex.signer()));
    w.append(w.op(MEMBER_REMOVE, w.remove(priya, "removed"), alex.signer()));
    assertThat(w.state.teams().get("tm_platform_01").members()).isEmpty();
    assertThat(w.state.hosts()).isEmpty();
    // Nothing of theirs is named any more: neither the computer they were admitted from nor the designated one.
    assertThat(w.state.devices(priya.key(), w.state.headAt())).isEmpty();
    assertThat(w.state.attested(priya.device().id(), w.state.headAt())).isEmpty();
    assertThat(w.state.attested(priya.devices().get(1).id(), w.state.headAt())).isEmpty();
    // The member.add the service kept can't be appended again, whatever its base.
    rule(Rule.REPLAYED, add);
  }

  @Test
  void aRemovalBeforeTheMembersAdditionDoesntApply() {
    rule(Rule.PRECONDITION, w.op(MEMBER_REMOVE, w.remove(priya, "removed"), alex.signer()));
  }

  // --- Teams ---------------------------------------------------------------------------------------------------

  @Test
  void teamsAreManagedByAdminsAndTheirMembersByTeamAdminsToo() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    rule(Rule.PRECONDITION, w.op(TEAM_CREATE, w.team("tm_platform_01", "Again"), alex.signer()));
    rule(Rule.SIGNER, w.op(TEAM_CREATE, w.team("tm_platform_02", "Data"), priya.signer()));

    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", priya, "admin"), alex.signer()));
    // A team admin adds members, never admins, and doesn't rename the team.
    rule(Rule.SIGNER, w.op(TEAM_ADD, w.teamMember("tm_platform_01", sam, "admin"), priya.signer()));
    rule(Rule.SIGNER, w.op(TEAM_UPDATE, w.team("tm_platform_01", "Renamed"), priya.signer()));
    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", sam, "member"), priya.signer()));
    rule(Rule.SIGNER, w.op(TEAM_ADD, w.teamMember("tm_platform_01", sam, "member"), priya.signer()));
    rule(Rule.PRECONDITION, w.op(TEAM_ADD, w.teamMember("tm_platform_01", sam, "member"), alex.signer()));

    // A member leaves a team by themselves; a team admin removes; nobody else does.
    w.append(w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", sam, null), sam.signer()));
    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", sam, "member"), alex.signer()));
    w.append(w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", sam, null), priya.signer()));
    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", sam, "member"), alex.signer()));
    rule(Rule.SIGNER, w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", priya, null), sam.signer()));

    w.append(w.op(TEAM_UPDATE, w.team("tm_platform_01", "Platform team"), alex.signer()));
    assertThat(w.state.teams().get("tm_platform_01").name()).isEqualTo("Platform team");
    w.append(w.op(TEAM_DELETE, w.team("tm_platform_01", null), alex.signer()));
    assertThat(w.state.teams()).isEmpty();
    // A deleted team's id is never used again.
    rule(Rule.PRECONDITION, w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
  }

  @Test
  void aTeamMemberIsAMemberOfTheOrganization() {
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    rule(Rule.PRECONDITION, w.op(TEAM_ADD, w.teamMember("tm_platform_01", priya, "member"), alex.signer()));
  }

  // --- Hosts ---------------------------------------------------------------------------------------------------

  @Test
  void aHostRoleWaitsForTheDesignatedComputerAndHoldsUntilItEnds() {
    w.admit(alex, priya);
    DeviceKey hostComputer = priya.devices().get(1);
    List<String> d = w.op(HOST_DESIGNATE, w.designate(priya, null, 1, Duration.ofDays(30), "relay", "serve"),
        alex.signer());
    w.append(d);
    String designation = OrgWorld.opId(d);
    assertThat(w.state.access(priya.key(), w.now)).contains(OrgState.Access.CLIENT);
    OrgState.HostRole waiting = w.state.hosts().get(priya.key());
    assertThat(waiting.device()).isEqualTo(hostComputer.id());
    assertThat(waiting.certificate()).isEqualTo(priya.certificate());
    assertThat(waiting.holder()).isNull();
    // The designation names the computer, so the log names it as hers from now on.
    assertThat(w.state.attested(hostComputer.id(), w.state.headAt())).map(OrgState.Attested::account).contains(priya.key());

    // Only the computer the designation names accepts it: not another of hers, though the log names that one too.
    rule(Rule.SIGNER, w.op(HOST_ACCEPT, w.accept(designation, hostComputer.id()), priya.signer(0)));
    rule(Rule.SIGNER, w.op(HOST_ACCEPT, w.accept(designation, priya.device().id()), priya.signer(0)));
    // The acceptance names the computer that signs it.
    rule(Rule.PRECONDITION, w.op(HOST_ACCEPT, w.accept(designation, priya.device().id()), priya.signer(1)));
    // Nobody else's computer accepts for her.
    w.admit(alex, sam);
    rule(Rule.SIGNER, w.op(HOST_ACCEPT, w.accept(designation, sam.device().id()), sam.signer()));
    rule(Rule.SIGNER, w.op(HOST_ACCEPT, w.accept(designation, hostComputer.id()), alex.signer()));

    w.append(w.op(HOST_ACCEPT, w.accept(designation, hostComputer.id()), priya.signer(1)));
    OrgState.HostRole role = w.state.hosts().get(priya.key());
    assertThat(role.holder()).isEqualTo(hostComputer.id());
    assertThat(role.serves(w.now)).isTrue();
    assertThat(role.relays(w.now)).isTrue();
    assertThat(w.state.heldBy(hostComputer.id(), w.now)).contains(role);
    assertThat(w.state.heldBy(priya.device().id(), w.now)).isEmpty();
    rule(Rule.PRECONDITION, w.op(HOST_ACCEPT, w.accept(designation, hostComputer.id()), priya.signer(1)));
    assertThat(w.state.hostsFor(priya.key(), "tm_any_team_01", w.now)).isTrue();
    assertThat(w.state.access(priya.key(), w.now.plus(Duration.ofDays(31))))
        .as("a role that ended is a client's").contains(OrgState.Access.CLIENT);

    // The host stops by themselves, from a computer the log names as theirs, or an admin ends it; nobody else.
    rule(Rule.SIGNER, w.op(HOST_END, w.account(priya), sam.signer()));
    w.append(w.op(HOST_END, w.account(priya), priya.signer(1)));
    assertThat(w.state.hosts()).isEmpty();
    assertThat(w.state.attested(hostComputer.id(), w.state.headAt())).as("the designation no longer stands").isEmpty();
    rule(Rule.PRECONDITION, w.op(HOST_END, w.account(priya), alex.signer()));
  }

  @Test
  void aKeyTheLogDoesntNameAcceptsNoDesignation() {
    w.admit(alex, priya);
    List<String> d = w.op(HOST_DESIGNATE, w.designate(priya, null, 0, Duration.ofDays(30), "serve"), alex.signer());
    w.append(d);
    // Whoever holds the log, the Team Service included, can't accept with a key of its own: not under its own id,
    // and not under the id of the computer the designation names.
    DeviceKey service = DeviceKey.generate(w.random);
    ObjectNode payload = OrgOperation.payload(HOST_ACCEPT, w.state.id(), w.state.seq(), w.now,
        w.accept(OrgWorld.opId(d), priya.device().id()), w.random);
    rule(Rule.SIGNER, List.of(OrgOperation.sign(OrgSigner.of(service), payload)));
    rule(Rule.SIGNATURE, List.of(Jws.sign(priya.device().id(), service::sign, OrgOperation.TYP, Jcs.bytes(payload))));
    assertThat(w.state.hosts().get(priya.key()).accepted()).isFalse();
    w.append(List.of(OrgOperation.sign(priya.signer(), payload)));
    assertThat(w.state.hosts().get(priya.key()).accepted()).isTrue();
  }

  @Test
  void aTeamsHostRoleEndsWithTheTeamOrTheMembersPlaceInIt() {
    w.admit(alex, priya);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    rule(Rule.PRECONDITION, w.op(HOST_DESIGNATE, w.designate(priya, "tm_platform_01", 0, Duration.ofDays(30),
        "serve"), alex.signer()));
    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", priya, "member"), alex.signer()));
    List<String> d = w.op(HOST_DESIGNATE, w.designate(priya, "tm_platform_01", 0, Duration.ofDays(30),
        "serve"), alex.signer());
    w.append(d);
    w.append(w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(d), priya.device().id()), priya.signer()));
    assertThat(w.state.hostsFor(priya.key(), "tm_platform_01", w.now)).isTrue();
    assertThat(w.state.hostsFor(priya.key(), null, w.now)).isFalse();
    assertThat(w.state.hostsFor(priya.key(), "tm_other_team", w.now)).isFalse();

    w.append(w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", priya, null), priya.signer()));
    assertThat(w.state.hosts()).isEmpty();

    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", priya, "member"), alex.signer()));
    List<String> again = w.op(HOST_DESIGNATE, w.designate(priya, "tm_platform_01", 0, Duration.ofDays(30),
        "serve"), alex.signer());
    w.append(again);
    w.append(w.op(TEAM_DELETE, w.team("tm_platform_01", null), alex.signer()));
    assertThat(w.state.hosts()).isEmpty();
  }

  @Test
  void aNewDesignationReplacesTheEarlierOneAndAnAcceptanceOfTheOldOneFails() {
    w.admit(alex, priya);
    List<String> first = w.op(HOST_DESIGNATE, w.designate(priya, null, 1, Duration.ofDays(30), "serve"),
        alex.signer());
    w.append(first);
    w.append(w.op(HOST_DESIGNATE, w.designate(priya, null, 0, Duration.ofDays(60), "relay"), alex.signer()));
    // The computer of the earlier designation is no longer named, and the earlier designation is gone.
    rule(Rule.SIGNER, w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(first), priya.devices().get(1).id()),
        priya.signer(1)));
    rule(Rule.PRECONDITION, w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(first), priya.device().id()),
        priya.signer(0)));
  }

  @Test
  void aDesignationThatEndedIsntAccepted() {
    w.admit(alex, priya);
    List<String> d = w.op(HOST_DESIGNATE, w.designate(priya, null, 0, Duration.ofHours(1), "serve"),
        alex.signer());
    w.append(d);
    w.later(Duration.ofHours(2));
    rule(Rule.PRECONDITION, w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(d), priya.device().id()), priya.signer()));
  }

  // --- Attested devices ------------------------------------------------------------------------------------------

  @Test
  void aMembersOwnOperationNeedsAComputerTheLogNamesAsTheirs() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", priya, "member"), alex.signer()));
    assertThat(w.state.devices(priya.key(), w.state.headAt())).containsOnlyKeys(priya.device().id());

    // Her other computer signs nothing for her: leaving a team, ending a role, leaving the organization.
    rule(Rule.SIGNER, w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", priya, null), priya.signer(1)));
    rule(Rule.SIGNER, w.op(HOST_END, w.account(priya), priya.signer(1)));
    rule(Rule.SIGNER, w.op(MEMBER_REMOVE, w.remove(priya, "left"), priya.signer(1)));
    // Nor does a computer the log names as somebody else's.
    rule(Rule.SIGNER, w.op(MEMBER_REMOVE, w.remove(priya, "left"), sam.signer()));

    // A designation names her second computer: while it stands, that computer signs for her too.
    w.append(w.op(HOST_DESIGNATE, w.designate(priya, null, 1, Duration.ofDays(30), "serve"), alex.signer()));
    assertThat(w.state.devices(priya.key(), w.state.headAt())).containsOnlyKeys(priya.device().id(), priya.devices().get(1).id());
    w.append(w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", priya, null), priya.signer(1)));
    w.append(w.op(HOST_END, w.account(priya), priya.signer(0)));
    rule(Rule.SIGNER, w.op(MEMBER_REMOVE, w.remove(priya, "left"), priya.signer(1)));
    w.append(w.op(MEMBER_REMOVE, w.remove(priya, "left"), priya.signer(0)));
    assertThat(w.state.member(priya.key())).isFalse();
  }

  @Test
  void aTeamAdminSignsFromAComputerTheLogNamesAsTheirs() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", priya, "admin"), alex.signer()));
    rule(Rule.SIGNER, w.op(TEAM_ADD, w.teamMember("tm_platform_01", sam, "member"), priya.signer(1)));
    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", sam, "member"), priya.signer(0)));
    rule(Rule.SIGNER, w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", sam, null), priya.signer(1)));
    w.append(w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", sam, null), priya.signer(0)));
  }

  @Test
  void aComputerIsNamedForOneAccountAtATime() {
    w.admit(alex, priya);
    w.append(w.op(HOST_DESIGNATE, w.designate(priya, null, 1, Duration.ofDays(30), "serve"), alex.signer()));
    List<String> inv = w.op(MEMBER_INVITE, w.invite(sam.address(), false, null, Duration.ofDays(7)), alex.signer());
    w.append(inv);

    // Sam can't be admitted from a computer the log names as Priya's, whichever way it names it.
    for (int device = 0; device < 2; device++) {
      ObjectNode add = w.add(sam, "invite", OrgWorld.opId(inv), false);
      add.set("device", priya.deviceEntry(device));
      rule(Rule.PRECONDITION, w.op(MEMBER_ADD, add, alex.signer()));
    }
    ObjectNode fromAnAdmins = w.add(sam, "invite", OrgWorld.opId(inv), false);
    fromAnAdmins.set("device", alex.deviceEntry(0));
    rule(Rule.PRECONDITION, w.op(MEMBER_ADD, fromAnAdmins, alex.signer()));
    w.append(w.op(MEMBER_ADD, w.add(sam, "invite", OrgWorld.opId(inv), false), alex.signer()));

    // Nor designated as a host on one, nor made an admin with one.
    ObjectNode designate = w.designate(sam, null, 0, Duration.ofDays(30), "serve");
    designate.set("device", priya.deviceEntry(0));
    rule(Rule.PRECONDITION, w.op(HOST_DESIGNATE, designate, alex.signer()));
    ObjectNode root = OrgOperation.deviceSigner(priya.devices().get(1).publicKey(), sam.account(), sam.address(),
        sam.organization(), sam.certificate());
    rule(Rule.PRECONDITION, w.op(ROOT_CHANGE, w.rootChange(List.of(root), List.of(), 1), alex.signer()));

    // Once the log stops naming it for Priya, the computer can be named for Sam.
    w.append(w.op(HOST_END, w.account(priya), alex.signer()));
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(root), List.of(), 1), alex.signer()));
    assertThat(w.state.attested(priya.devices().get(1).id(), w.state.headAt())).map(OrgState.Attested::account).contains(sam.key());
  }

  @Test
  void aDeviceNamesItsKeyByItsThumbprint() {
    w.admit(alex, priya);
    ObjectNode mismatched = w.designate(priya, null, 1, Duration.ofDays(30), "serve");
    ((ObjectNode) mismatched.get("device")).put("id", priya.device().id());
    org.assertj.core.api.Assertions.assertThatThrownBy(() -> w.op(HOST_DESIGNATE, mismatched, alex.signer()))
        .isInstanceOf(ProtocolException.class);
    ObjectNode none = w.designate(priya, null, 1, Duration.ofDays(30), "serve");
    none.remove("device");
    org.assertj.core.api.Assertions.assertThatThrownBy(() -> w.op(HOST_DESIGNATE, none, alex.signer()))
        .isInstanceOf(ProtocolException.class);
    ObjectNode bare = w.add(sam, "request", "jr_0123456789ab", false);
    bare.put("device", sam.device().id());
    org.assertj.core.api.Assertions.assertThatThrownBy(() -> w.op(MEMBER_ADD, bare, alex.signer()))
        .isInstanceOf(ProtocolException.class);
  }

  // --- Entries and signatures --------------------------------------------------------------------------------

  @Test
  void anEntryFollowsTheHeadAndItsTimeDoesntGoBack() {
    List<String> op = w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer());
    OrgEntry good = w.next(op);
    assertThat(w.refused(new OrgEntry(good.seq() + 1, good.prev(), good.at(), op)).rule()).isEqualTo(Rule.CHAIN);
    assertThat(w.refused(new OrgEntry(good.seq(), B64.encode(new byte[32]), good.at(), op)).rule())
        .isEqualTo(Rule.CHAIN);
    assertThat(w.refused(new OrgEntry(good.seq(), good.prev(), w.state.headAt().minusSeconds(1), op)).rule())
        .isEqualTo(Rule.CHAIN);
    w.append(op);
  }

  @Test
  void aSignatureThatDoesntVerifyOrTwoOperationsInOneEntryAreRefused() {
    List<String> op = w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer());
    String[] parts = op.getFirst().split("\\.");
    String forged = parts[0] + "." + parts[1] + "." + B64.encode(new byte[64]);
    rule(Rule.SIGNATURE, List.of(forged));
    w.admit(alex, priya);
    makeAdmin(priya, 0, 1, alex.signer());
    List<String> other = w.op(TEAM_CREATE, w.team("tm_platform_02", "Data"), priya.signer());
    rule(Rule.SIGNATURE, List.of(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()).getFirst(),
        other.getFirst()));
    rule(Rule.MALFORMED, List.of("not.a.jws"));
  }

  @Test
  void anOperationIsAppendedWhileValidAndAnEntrySeenLongAfterRaisesAnAlarm() {
    List<String> op = w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer());
    Instant signed = w.now;
    w.later(Duration.ofDays(1).plusSeconds(1));
    rule(Rule.EXPIRED, op);

    // Appended more than five minutes before it was signed: the service's clock and the signer's disagree.
    w.now = signed.plus(Duration.ofHours(1));
    List<String> future = w.op(TEAM_CREATE, w.team("tm_platform_02", "Data"), alex.signer());
    w.now = signed.plus(Duration.ofMinutes(30));
    rule(Rule.EXPIRED, future);
    w.now = signed.plus(Duration.ofMinutes(56));
    assertThat(OrgLog.apply(w.state, w.next(future)).state().teams()).containsKey("tm_platform_02");

    // An entry whose time is within its operation's validity applies whenever it is replayed. A synced GateRook
    // that first sees it more than ten minutes after the operation expired raises an alarm, and nothing else.
    w.now = signed;
    OrgLog.Step step = OrgLog.apply(w.state, w.next(op));
    assertThat(step.state().teams()).containsKey("tm_platform_01");
    Instant expired = signed.plus(Duration.ofDays(1));
    assertThat(OrgLog.late(step.applied(), signed.plus(Duration.ofHours(1)))).isFalse();
    assertThat(OrgLog.late(step.applied(), expired.plus(Duration.ofMinutes(10)))).isFalse();
    assertThat(OrgLog.late(step.applied(), expired.plus(Duration.ofMinutes(11)))).isTrue();
  }

  @Test
  void anOperationOfAnotherOrganizationOrWithABaseAheadIsRefused() {
    OrgWorld other = new OrgWorld();
    OrgWorld.Person lee = other.person("lee", "beta.com");
    other.append(other.genesis(lee, "group", null));
    ObjectNode f = w.team("tm_platform_01", "Platform");
    ObjectNode payload = OrgOperation.payload(TEAM_CREATE, other.state.id(), 0, w.now, f, w.random);
    rule(Rule.ORG, List.of(OrgOperation.sign(alex.signer(), payload)));
    ObjectNode ahead = OrgOperation.payload(TEAM_CREATE, w.state.id(), 5, w.now, f, w.random);
    rule(Rule.STALE, List.of(OrgOperation.sign(alex.signer(), ahead)));
  }

  // --- Replays -------------------------------------------------------------------------------------------------

  @Test
  void aReplayGivesTheStateEveryAppendGaveAndStopsAtTheFirstBrokenEntry() {
    w.admit(alex, priya);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    OrgLog.Result full = OrgLog.replay(w.entries);
    assertThat(full.valid()).isTrue();
    assertThat(full.state()).isEqualTo(w.state);
    assertThat(full.applied()).hasSize(w.entries.size());
    assertThat(full.applied().getFirst().signers()).containsExactly(alex.device().id());
    assertThat(full.applied().getFirst().by()).containsExactly(new OrgLog.SignedBy(alex.device().id(), alex.key()));

    OrgLog.Result head = OrgLog.replay(w.entries.subList(0, 2));
    OrgLog.Result rest = OrgLog.extend(head.state(), w.entries.subList(2, w.entries.size()));
    assertThat(rest.state()).isEqualTo(w.state);

    // Another entry at position 2 applies on its own, but the next one no longer follows it.
    List<OrgEntry> broken = new ArrayList<>(w.entries);
    OrgEntry third = broken.get(2);
    ObjectNode other = OrgOperation.payload(TEAM_CREATE, w.state.id(), 1, third.at(), w.team("tm_platform_09",
        "Other"), w.random);
    broken.set(2, new OrgEntry(third.seq(), third.prev(), third.at(),
        List.of(OrgOperation.sign(alex.signer(), other))));
    OrgLog.Result stopped = OrgLog.replay(broken);
    assertThat(stopped.valid()).isFalse();
    assertThat(stopped.refusal().seq()).isEqualTo(3);
    assertThat(stopped.refusal().rule()).isEqualTo(Rule.CHAIN);
    assertThat(stopped.state().seq()).isEqualTo(2);
    assertThat(stopped.state().teams()).containsOnlyKeys("tm_platform_09");
    OrgLog.Result chain = OrgLog.replay(List.of(w.entries.get(0), w.entries.get(2)));
    assertThat(chain.valid()).isFalse();
    assertThat(chain.refusal().rule()).isEqualTo(Rule.CHAIN);
    assertThat(chain.state().seq()).isEqualTo(0);
  }

  @Test
  void twoHistoriesOfOnePositionAreAForkThatCheckpointsProve() {
    OrgWorld.Person kim = w.person("kim", "acme.com");
    List<String> a = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofDays(7)), alex.signer());
    List<String> b = w.op(MEMBER_INVITE, w.invite(kim.address(), false, null, Duration.ofDays(7)), alex.signer());
    OrgEntry ea = w.next(a);
    OrgEntry eb = w.next(b);
    assertThat(OrgLog.apply(w.state, ea).state().seq()).isEqualTo(1);
    assertThat(OrgLog.apply(w.state, eb).state().seq()).isEqualTo(1);
    DeviceKey service = DeviceKey.generate(w.random);
    var pins = OrgCheckpoint.parseKeySet(OrgCheckpoint.keySet(List.of(service.publicKey())));
    var ca = OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), w.state.id(), 1, ea.hash(), w.now), pins);
    var cb = OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), w.state.id(), 1, eb.hash(), w.now), pins);
    assertThat(OrgCheckpoint.fork(ca, cb)).isTrue();
    assertThat(ca.states(w.state.id(), ea)).isTrue();
    assertThat(ca.states(w.state.id(), eb)).isFalse();
  }
}
