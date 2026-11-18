package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_ACCEPT;
import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_DESIGNATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_END;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_INVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_REMOVE;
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

import com.gaterook.teams.protocol.OrgLog.Rule;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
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
    for (String common : new String[] {"v", "type", "id", "op", "iat", "exp"}) {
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

    // One signer is not enough at k = 2, nor the same signer twice, nor a non-root signer as the second.
    List<ObjectNode> add = List.of(sam.rootEntry(0));
    rule(Rule.SIGNER, w.op(ROOT_CHANGE, w.rootChange(add, List.of(), 2), alex.signer()));
    List<String> once = w.op(ROOT_CHANGE, w.rootChange(add, List.of(), 2), alex.signer());
    rule(Rule.SIGNATURE, List.of(once.getFirst(), once.getFirst()));
    w.know(sam, true).know(alex, true);
    rule(Rule.SIGNER, w.op(ROOT_CHANGE, w.rootChange(add, List.of(), 2), alex.signer(), sam.signer()));
    // A device of an admin that isn't in the root set signs nothing as a root signer.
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
    w.know(priya, true);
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
  void aRevokedDeviceStopsCountingAsASigner() {
    // Revoked within this very second: whoever appended knew the order, so a replay still counts the entry.
    w.directory.put(alex.device().id(), new OrgLog.Device(alex.device().id(), alex.device().publicKey(),
        alex.key(), Set.of(), true, w.now.plusMillis(400)));
    assertThat(OrgLog.apply(w.state, w.next(w.op(TEAM_CREATE, w.team("tm_platform_00", "Early"), alex.signer())),
        w.ctx()).state().teams()).containsKey("tm_platform_00");
    // Revoked a second ago: it signs nothing any more.
    w.directory.put(alex.device().id(), new OrgLog.Device(alex.device().id(), alex.device().publicKey(),
        alex.key(), Set.of(), true, w.now.minusSeconds(1)));
    rule(Rule.SIGNER, w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    // The recovery key still removes it.
    DeviceKey replacement = DeviceKey.generate(w.random);
    ObjectNode entry = OrgOperation.deviceSigner(replacement.publicKey(), alex.account(), alex.address(),
        alex.organization(), alex.certificate());
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(entry), List.of(alex.device().id()), 1), recovery));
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
    w.know(priya, true);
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
  void anAdminBindsOnlyTheDomainOfTheirOwnCertificateAndTheLastSourceStays() {
    rule(Rule.SIGNER, w.op(SOURCE_ADD, source("other.com"), alex.signer()));
    rule(Rule.PRECONDITION, w.op(SOURCE_ADD, source("acme.com"), alex.signer()));
    rule(Rule.PRECONDITION, w.op(SOURCE_REMOVE, source("acme.com"), alex.signer()));

    OrgWorld.Person beth = w.person("beth", "acme.io");
    w.admit(alex, beth);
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

  // --- Members -------------------------------------------------------------------------------------------------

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
    w.know(priya, true);
    List<String> d = w.op(HOST_DESIGNATE, w.designate(priya, null, null, Duration.ofDays(30), "serve"),
        alex.signer());
    w.append(d);
    // A designated member who hasn't accepted is no host yet.
    rule(Rule.SIGNER, w.op(MEMBER_ADD, w.add(sam, "offer", "sh_0123456789abcdefghijkl", false), priya.signer()));
    w.append(w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(d), priya.device().id()), priya.signer()));
    assertThat(w.state.access(priya.key(), w.now)).contains(new OrgState.Access(OrgState.Access.Kind.HOST, null));

    // Only through a share, only an internal person, and only from the device that holds the role.
    rule(Rule.SIGNER, w.op(MEMBER_ADD, w.add(sam, "request", "jr_0123456789ab", false), priya.signer()));
    rule(Rule.SIGNER, w.op(MEMBER_ADD, w.add(sam, "offer", "sh_0123456789abcdefghijkl", true), priya.signer()));
    rule(Rule.SIGNER, w.op(MEMBER_ADD, w.add(sam, "offer", "sh_0123456789abcdefghijkl", false), priya.signer(1)));
    w.append(w.op(MEMBER_ADD, w.add(sam, "offer", "sh_0123456789abcdefghijkl", false), priya.signer()));
    assertThat(w.state.members().get(sam.key()).how()).isEqualTo("offer");

    ObjectNode none = w.fields();
    none.putObject("admission").put("hosts", "none");
    w.append(w.op(ORG_UPDATE, none, alex.signer()));
    OrgWorld.Person kim = w.person("kim", "acme.com");
    rule(Rule.SIGNER, w.op(MEMBER_ADD, w.add(kim, "offer", "sh_0123456789abcdefghijkl", false), priya.signer()));
  }

  @Test
  void aRemovalNeedsAnAdminOrIsTheMembersOwnAndNeverRemovesAnAdmin() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    w.know(priya, true).know(sam, true);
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
    w.append(w.op(HOST_DESIGNATE, w.designate(priya, "tm_platform_01", null, Duration.ofDays(30), "serve"),
        alex.signer()));
    w.append(w.op(MEMBER_REMOVE, w.remove(priya, "removed"), alex.signer()));
    assertThat(w.state.teams().get("tm_platform_01").members()).isEmpty();
    assertThat(w.state.hosts()).isEmpty();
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
    w.know(priya, true).know(sam, true);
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
  void aHostRoleWaitsForTheDesignatedDeviceAndHoldsUntilItEnds() {
    w.admit(alex, priya);
    w.know(priya, true);
    List<String> d = w.op(HOST_DESIGNATE,
        w.designate(priya, null, priya.devices().get(1).id(), Duration.ofDays(30), "relay", "serve"), alex.signer());
    w.append(d);
    String designation = OrgWorld.opId(d);
    assertThat(w.state.access(priya.key(), w.now)).contains(OrgState.Access.CLIENT);

    // The accepting device signs, and it is the one the designation names.
    rule(Rule.SIGNER, w.op(HOST_ACCEPT, w.accept(designation, priya.devices().get(1).id()), priya.signer(0)));
    rule(Rule.PRECONDITION, w.op(HOST_ACCEPT, w.accept(designation, priya.device().id()), priya.signer(0)));
    // Nobody else's device accepts for them.
    w.admit(alex, sam);
    w.know(sam, true);
    rule(Rule.SIGNER, w.op(HOST_ACCEPT, w.accept(designation, sam.device().id()), sam.signer()));

    w.append(w.op(HOST_ACCEPT, w.accept(designation, priya.devices().get(1).id()), priya.signer(1)));
    OrgState.HostRole role = w.state.hosts().get(priya.key());
    assertThat(role.holder()).isEqualTo(priya.devices().get(1).id());
    assertThat(role.serves(w.now)).isTrue();
    assertThat(role.relays(w.now)).isTrue();
    assertThat(w.state.heldBy(priya.devices().get(1).id(), w.now)).contains(role);
    rule(Rule.PRECONDITION, w.op(HOST_ACCEPT, w.accept(designation, priya.devices().get(1).id()),
        priya.signer(1)));
    assertThat(w.state.hostsFor(priya.key(), "tm_any_team_01", w.now)).isTrue();
    assertThat(w.state.access(priya.key(), w.now.plus(Duration.ofDays(31))))
        .as("a role that ended is a client's").contains(OrgState.Access.CLIENT);

    // The host stops by themselves, or an admin ends it; nobody else.
    rule(Rule.SIGNER, w.op(HOST_END, w.account(priya), sam.signer()));
    w.append(w.op(HOST_END, w.account(priya), priya.signer()));
    assertThat(w.state.hosts()).isEmpty();
    rule(Rule.PRECONDITION, w.op(HOST_END, w.account(priya), alex.signer()));
  }

  @Test
  void aTeamsHostRoleEndsWithTheTeamOrTheMembersPlaceInIt() {
    w.admit(alex, priya);
    w.know(priya, true);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    rule(Rule.PRECONDITION, w.op(HOST_DESIGNATE, w.designate(priya, "tm_platform_01", null, Duration.ofDays(30),
        "serve"), alex.signer()));
    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", priya, "member"), alex.signer()));
    List<String> d = w.op(HOST_DESIGNATE, w.designate(priya, "tm_platform_01", null, Duration.ofDays(30),
        "serve"), alex.signer());
    w.append(d);
    w.append(w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(d), priya.device().id()), priya.signer()));
    assertThat(w.state.hostsFor(priya.key(), "tm_platform_01", w.now)).isTrue();
    assertThat(w.state.hostsFor(priya.key(), null, w.now)).isFalse();
    assertThat(w.state.hostsFor(priya.key(), "tm_other_team", w.now)).isFalse();

    w.append(w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", priya, null), priya.signer()));
    assertThat(w.state.hosts()).isEmpty();

    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", priya, "member"), alex.signer()));
    List<String> again = w.op(HOST_DESIGNATE, w.designate(priya, "tm_platform_01", null, Duration.ofDays(30),
        "serve"), alex.signer());
    w.append(again);
    w.append(w.op(TEAM_DELETE, w.team("tm_platform_01", null), alex.signer()));
    assertThat(w.state.hosts()).isEmpty();
  }

  @Test
  void aNewDesignationReplacesTheEarlierOneAndAnAcceptanceOfTheOldOneFails() {
    w.admit(alex, priya);
    w.know(priya, true);
    List<String> first = w.op(HOST_DESIGNATE, w.designate(priya, null, null, Duration.ofDays(30), "serve"),
        alex.signer());
    w.append(first);
    w.append(w.op(HOST_DESIGNATE, w.designate(priya, null, null, Duration.ofDays(60), "relay"), alex.signer()));
    rule(Rule.PRECONDITION, w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(first), priya.device().id()),
        priya.signer()));
  }

  @Test
  void aDesignationThatEndedIsntAccepted() {
    w.admit(alex, priya);
    w.know(priya, true);
    List<String> d = w.op(HOST_DESIGNATE, w.designate(priya, null, null, Duration.ofHours(1), "serve"),
        alex.signer());
    w.append(d);
    w.later(Duration.ofHours(2));
    rule(Rule.PRECONDITION, w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(d), priya.device().id()), priya.signer()));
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
  void anOperationIsAppendedWhileValidAndNeverSeenLongAfter() {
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
    assertThat(OrgLog.apply(w.state, w.next(future), w.ctx()).state().teams()).containsKey("tm_platform_02");

    w.now = signed;
    OrgEntry entry = w.next(op);
    OrgLog.Context late = new OrgLog.Context(w.directory::get, -1, signed.plus(Duration.ofDays(1)).plus(
        Duration.ofMinutes(11)));
    try {
      OrgLog.apply(w.state, entry, late);
      throw new AssertionError("applied");
    } catch (OrgLog.Refused r) {
      assertThat(r.rule()).isEqualTo(Rule.EXPIRED);
    }
    OrgLog.Context inTime = new OrgLog.Context(w.directory::get, -1, signed.plus(Duration.ofHours(1)));
    assertThat(OrgLog.apply(w.state, entry, inTime).state().teams()).containsKey("tm_platform_01");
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

  @Test
  void aMembersOwnOperationFromADeviceThisVerifierCantBindIsAcceptedOnlyUnderACheckpoint() {
    w.admit(alex, priya);
    // Priya's second device: its certificate can no longer be verified, and no entry attests it.
    DeviceKey second = priya.devices().get(1);
    w.directory.put(second.id(), new OrgLog.Device(second.id(), second.publicKey(), priya.key(),
        Set.of("other-certificate-hash-0000000000000000000"), false, null));
    List<String> leave = w.op(MEMBER_REMOVE, w.remove(priya, "left"), OrgSigner.of(second));
    rule(Rule.UNVERIFIABLE, leave);
    w.covered = w.entries.size();
    w.append(leave);
    assertThat(w.state.member(priya.key())).isFalse();
  }

  @Test
  void aDeviceTheLogAttestsIsBoundWithoutAFreshCertificate() {
    w.admit(alex, priya);
    // The certificate member.add attested is this device's, though its provider's keys are gone.
    w.directory.put(priya.device().id(), new OrgLog.Device(priya.device().id(), priya.device().publicKey(),
        priya.key(), Set.of(priya.certificate()), false, null));
    w.append(w.op(MEMBER_REMOVE, w.remove(priya, "left"), priya.signer()));
  }

  @Test
  void anOperationThatIsntAMembersOwnNeedsABindingThatVerifies() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", priya, "admin"), alex.signer()));
    DeviceKey second = priya.devices().get(1);
    w.directory.put(second.id(), new OrgLog.Device(second.id(), second.publicKey(), priya.key(),
        Set.of("other-certificate-hash-0000000000000000000"), false, null));
    w.covered = Long.MAX_VALUE;
    rule(Rule.UNVERIFIABLE, w.op(TEAM_ADD, w.teamMember("tm_platform_01", sam, "member"), OrgSigner.of(second)));
    // A device that belongs to someone else is refused outright.
    w.directory.put(second.id(), new OrgLog.Device(second.id(), second.publicKey(), sam.key(), Set.of(), true,
        null));
    rule(Rule.SIGNER, w.op(TEAM_ADD, w.teamMember("tm_platform_01", sam, "member"), OrgSigner.of(second)));
  }

  @Test
  void aDeviceThisVerifierDoesntKnowCantBeVerified() {
    w.admit(alex, priya);
    rule(Rule.UNVERIFIABLE, w.op(MEMBER_REMOVE, w.remove(priya, "left"), priya.signer()));
  }

  // --- Replays -------------------------------------------------------------------------------------------------

  @Test
  void aReplayGivesTheStateEveryAppendGaveAndStopsAtTheFirstBrokenEntry() {
    w.admit(alex, priya);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    OrgLog.Result full = OrgLog.replay(w.entries, w.ctx());
    assertThat(full.valid()).isTrue();
    assertThat(full.state()).isEqualTo(w.state);
    assertThat(full.applied()).hasSize(w.entries.size());
    assertThat(full.applied().getFirst().signers()).containsExactly(alex.device().id());

    OrgLog.Result head = OrgLog.replay(w.entries.subList(0, 2), w.ctx());
    OrgLog.Result rest = OrgLog.extend(head.state(), w.entries.subList(2, w.entries.size()), w.ctx());
    assertThat(rest.state()).isEqualTo(w.state);

    // Another entry at position 2 applies on its own, but the next one no longer follows it.
    List<OrgEntry> broken = new ArrayList<>(w.entries);
    OrgEntry third = broken.get(2);
    ObjectNode other = OrgOperation.payload(TEAM_CREATE, w.state.id(), 1, third.at(), w.team("tm_platform_09",
        "Other"), w.random);
    broken.set(2, new OrgEntry(third.seq(), third.prev(), third.at(),
        List.of(OrgOperation.sign(alex.signer(), other))));
    OrgLog.Result stopped = OrgLog.replay(broken, w.ctx());
    assertThat(stopped.valid()).isFalse();
    assertThat(stopped.refusal().seq()).isEqualTo(3);
    assertThat(stopped.refusal().rule()).isEqualTo(Rule.CHAIN);
    assertThat(stopped.state().seq()).isEqualTo(2);
    assertThat(stopped.state().teams()).containsOnlyKeys("tm_platform_09");
    OrgLog.Result chain = OrgLog.replay(List.of(w.entries.get(0), w.entries.get(2)), w.ctx());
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
    assertThat(OrgLog.apply(w.state, ea, w.ctx()).state().seq()).isEqualTo(1);
    assertThat(OrgLog.apply(w.state, eb, w.ctx()).state().seq()).isEqualTo(1);
    DeviceKey service = DeviceKey.generate(w.random);
    var pins = OrgCheckpoint.parseKeySet(OrgCheckpoint.keySet(List.of(service.publicKey())));
    var ca = OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), w.state.id(), 1, ea.hash(), w.now), pins);
    var cb = OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), w.state.id(), 1, eb.hash(), w.now), pins);
    assertThat(OrgCheckpoint.fork(ca, cb)).isTrue();
    assertThat(ca.states(w.state.id(), ea)).isTrue();
    assertThat(ca.states(w.state.id(), eb)).isFalse();
  }
}
