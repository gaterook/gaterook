package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_ACCEPT;
import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_DESIGNATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_INVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_CREATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_UPDATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.POLICY_SET;
import static com.gaterook.teams.protocol.OrgOperation.Op.ROOT_CHANGE;
import static com.gaterook.teams.protocol.OrgOperation.Op.SOURCE_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.SOURCE_REMOVE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_CREATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_REMOVE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.teams.protocol.OrgLog.Rule;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Review of the organization log's tests (docs/teams.md §11): rules that hold on the reviewed revision and that no
 * test exercised. Removing or inverting the check behind each of them left every existing test green; each test
 * here fails when its check is removed. These tests pass.
 */
class OrgLogReviewGapsTest {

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

  private Rule rule(List<String> jws) {
    return w.refused(jws).rule();
  }

  private Rule ruleAt(List<String> jws, Instant at) {
    return w.refused(OrgEntry.next(w.entries.getLast(), at, jws)).rule();
  }

  private boolean appliesAt(List<String> jws, Instant at) {
    try {
      OrgLog.apply(w.state, OrgEntry.next(w.entries.getLast(), at, jws));
      return true;
    } catch (OrgLog.Refused refused) {
      return false;
    }
  }

  private List<String> signed(OrgOperation.Op op, long base, Instant iat, Instant exp, ObjectNode f,
      OrgSigner... signers) {
    ObjectNode payload = OrgOperation.payload(op, w.state.id(), base, iat, exp, f, w.random);
    List<String> out = new ArrayList<>();
    for (OrgSigner s : signers) {
      out.add(OrgOperation.sign(s, payload));
    }
    return out;
  }

  private void host(OrgWorld.Person p, Duration lasts, String... roles) {
    List<String> d = w.op(HOST_DESIGNATE, w.designate(p, null, 0, lasts, roles), alex.signer());
    w.append(d);
    w.append(w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(d), p.device().id()), p.signer()));
  }

  // --- The chain and the time ------------------------------------------------------------------------------------

  @Test
  void aLogStartsAtPositionZeroWithAGenesis() {
    OrgWorld other = new OrgWorld();
    OrgWorld.Person lee = other.person("lee", "beta.com");
    List<String> genesis = other.genesis(lee, "company", null);
    OrgEntry later = new OrgEntry(3, B64.encode(new byte[32]), other.now, genesis);
    assertThat(other.refused(later).rule()).isEqualTo(Rule.CHAIN);
    assertThat(OrgLog.replay(List.of(later)).state()).isNull();
    // An operation that isn't a genesis starts no log, whoever signed it.
    List<String> rename = signedFor(other, lee);
    assertThat(other.refused(new OrgEntry(0, null, other.now, rename)).rule()).isIn(Rule.MALFORMED, Rule.SIGNER);
  }

  private static List<String> signedFor(OrgWorld other, OrgWorld.Person lee) {
    ObjectNode f = TeamsJson.object();
    f.put("name", "Beta");
    ObjectNode payload = OrgOperation.payload(ORG_UPDATE, "og5uoqhljfyqiyt5sjysjallr", 0, other.now, f,
        other.random);
    return List.of(OrgOperation.sign(lee.signer(), payload));
  }

  @Test
  void anOperationIsAppendedFromFiveMinutesBeforeItsIatToItsExpToTheSecond() {
    Instant iat = w.now.plus(Duration.ofHours(1));
    Instant exp = iat.plus(Duration.ofHours(6));
    List<String> op = signed(TEAM_CREATE, w.state.seq(), iat, exp, w.team("tm_platform_01", "Platform"),
        alex.signer());
    assertThat(ruleAt(op, iat.minusSeconds(301))).isEqualTo(Rule.EXPIRED);
    assertThat(appliesAt(op, iat.minusSeconds(300))).isTrue();
    assertThat(appliesAt(op, exp)).isTrue();
    assertThat(ruleAt(op, exp.plusSeconds(1))).isEqualTo(Rule.EXPIRED);
  }

  @Test
  void aBaseIsAtMostTheHeadTheEntryFollows() {
    ObjectNode f = w.team("tm_platform_01", "Platform");
    Instant exp = w.now.plus(Duration.ofDays(1));
    // The entry will be at position head + 1: a base of head is the most a signer can have verified.
    assertThat(rule(signed(TEAM_CREATE, w.state.seq() + 1, w.now, exp, f, alex.signer()))).isEqualTo(Rule.STALE);
    w.append(signed(TEAM_CREATE, w.state.seq(), w.now, exp, f, alex.signer()));
  }

  @Test
  void aRootOperationMayWaitSevenDaysAndEveryOtherOneDay() {
    Instant iat = w.now;
    ObjectNode change = w.rootChange(List.of(), List.of(recovery.id()), 1);
    List<String> week = signed(ROOT_CHANGE, w.state.seq(), iat, iat.plus(Duration.ofDays(7)), change, alex.signer());
    assertThat(appliesAt(week, iat.plus(Duration.ofDays(7)))).isTrue();
    assertThatThrownBy(() -> signed(ROOT_CHANGE, w.state.seq(), iat, iat.plus(Duration.ofDays(7)).plusSeconds(1),
        change, alex.signer())).isInstanceOf(ProtocolException.class).hasMessageContaining("validity");
    assertThatThrownBy(() -> signed(TEAM_CREATE, w.state.seq(), iat, iat.plus(Duration.ofDays(1)).plusSeconds(1),
        w.team("tm_platform_01", "Platform"), alex.signer())).hasMessageContaining("validity");
    assertThatThrownBy(() -> signed(TEAM_CREATE, w.state.seq(), iat, iat, w.team("tm_platform_01", "Platform"),
        alex.signer())).hasMessageContaining("validity");
    assertThatThrownBy(() -> signed(TEAM_CREATE, w.state.seq(), iat, iat.minusSeconds(60),
        w.team("tm_platform_01", "Platform"), alex.signer())).hasMessageContaining("validity");
  }

  // --- Who may sign ----------------------------------------------------------------------------------------------

  @Test
  void anOperationOfOneSignerCarriesOneSignature() {
    w.admit(alex, priya);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0)), List.of(), 1), alex.signer()));
    // Two admins, two valid signatures over one payload: still not what a single-admin operation is.
    assertThat(rule(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer(), priya.signer())))
        .isEqualTo(Rule.SIGNER);
    assertThat(rule(w.op(MEMBER_INVITE, w.invite(sam.address(), false, null, Duration.ofDays(1)), alex.signer(),
        recovery))).isEqualTo(Rule.SIGNER);
  }

  @Test
  void aGenesisIsNotSignedByItsRecoveryKey() {
    OrgWorld other = new OrgWorld();
    OrgWorld.Person lee = other.person("lee", "beta.com");
    OrgSigner code = OrgRecovery.signer(OrgRecovery.newCode(other.random));
    ObjectNode payload = OrgOperation.parse(other.genesis(lee, "company", code).getFirst()).op().payload();
    assertThat(other.refused(List.of(OrgOperation.sign(code, payload))).rule()).isIn(Rule.SIGNER, Rule.PRECONDITION);
  }

  @Test
  void aHostIsAMemberWhoseAcceptedRoleServesAndARelayIsNoHost() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    host(priya, Duration.ofDays(30), "relay");
    OrgState.HostRole relay = w.state.hosts().get(priya.key());
    assertThat(relay.holds(w.now)).isTrue();
    assertThat(relay.relays(w.now)).isTrue();
    assertThat(relay.serves(w.now)).isFalse();
    assertThat(w.state.access(priya.key(), w.now)).contains(OrgState.Access.CLIENT);
    assertThat(w.state.hostsFor(priya.key(), null, w.now)).isFalse();
    OrgWorld.Person kim = w.person("kim", "acme.com");
    assertThat(rule(w.op(MEMBER_ADD, w.add(kim, "offer", "sh_0123456789abcdefghijkl", false), priya.signer())))
        .as("a relay admits nobody").isEqualTo(Rule.SIGNER);

    host(sam, Duration.ofDays(30), "serve");
    OrgState.HostRole serve = w.state.hosts().get(sam.key());
    assertThat(serve.serves(w.now)).isTrue();
    assertThat(serve.relays(w.now)).isFalse();
    assertThat(w.state.access(sam.key(), w.now)).contains(new OrgState.Access(OrgState.Access.Kind.HOST, null));
  }

  @Test
  void aHostRoleEndsAtItsUntilToTheSecondAndAdmitsNobodyAfterwards() {
    w.admit(alex, priya);
    host(priya, Duration.ofHours(6), "serve");
    OrgState.HostRole role = w.state.hosts().get(priya.key());
    Instant until = role.until();
    assertThat(role.holds(until.minusSeconds(1))).isTrue();
    assertThat(role.holds(until)).as("at the very second the role ends").isFalse();
    assertThat(w.state.access(priya.key(), until.minusSeconds(1)).orElseThrow().kind())
        .isEqualTo(OrgState.Access.Kind.HOST);
    assertThat(w.state.access(priya.key(), until)).contains(OrgState.Access.CLIENT);
    assertThat(w.state.heldBy(priya.device().id(), until)).isEmpty();

    ObjectNode add = w.add(sam, "offer", "sh_0123456789abcdefghijkl", false);
    Instant iat = until.minusSeconds(120);
    List<String> admission = signed(MEMBER_ADD, w.state.seq(), iat, iat.plus(Duration.ofHours(1)), add,
        priya.signer());
    assertThat(appliesAt(admission, until.minusSeconds(1))).isTrue();
    assertThat(ruleAt(admission, until)).as("appended at the second the role ends").isEqualTo(Rule.SIGNER);
    assertThat(ruleAt(admission, until.plusSeconds(600))).isEqualTo(Rule.SIGNER);
  }

  @Test
  void aDesignationIsAcceptedBeforeItsUntilToTheSecond() {
    w.admit(alex, priya);
    List<String> d = w.op(HOST_DESIGNATE, w.designate(priya, null, 0, Duration.ofHours(6), "serve"), alex.signer());
    w.append(d);
    Instant until = w.state.hosts().get(priya.key()).until();
    Instant iat = until.minusSeconds(120);
    List<String> accept = signed(HOST_ACCEPT, w.state.seq(), iat, iat.plus(Duration.ofHours(1)),
        w.accept(OrgWorld.opId(d), priya.device().id()), priya.signer());
    assertThat(ruleAt(accept, until)).isEqualTo(Rule.PRECONDITION);
    assertThat(appliesAt(accept, until.minusSeconds(1))).isTrue();
  }

  @Test
  void aDesignationOrAnInvitationThatEndedBeforeItWasAppendedDoesntApply() {
    w.admit(alex, priya);
    Instant iat = w.now;
    Instant exp = iat.plus(Duration.ofDays(1));
    List<String> designation = signed(HOST_DESIGNATE, w.state.seq(), iat, exp,
        w.designate(priya, null, 0, Duration.ofHours(1), "serve"), alex.signer());
    List<String> invitation = signed(MEMBER_INVITE, w.state.seq(), iat, exp,
        w.invite(sam.address(), false, null, Duration.ofHours(1)), alex.signer());
    Instant end = iat.plus(Duration.ofHours(1));
    assertThat(ruleAt(designation, end)).isEqualTo(Rule.PRECONDITION);
    assertThat(ruleAt(invitation, end)).isEqualTo(Rule.PRECONDITION);
    assertThat(appliesAt(designation, end.minusSeconds(1))).isTrue();
    assertThat(appliesAt(invitation, end.minusSeconds(1))).isTrue();
  }

  @Test
  void anInvitationIsCompletedOrWithdrawnBeforeItsUntilToTheSecond() {
    List<String> inv = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofHours(6)),
        alex.signer());
    w.append(inv);
    Instant until = w.state.invitations().get(OrgWorld.opId(inv)).until();
    Instant iat = until.minusSeconds(120);
    Instant exp = iat.plus(Duration.ofHours(1));
    List<String> add = signed(MEMBER_ADD, w.state.seq(), iat, exp, w.add(priya, "invite", OrgWorld.opId(inv), false),
        alex.signer());
    List<String> withdraw = signed(OrgOperation.Op.MEMBER_UNINVITE, w.state.seq(), iat, exp,
        w.fields().put("invite", OrgWorld.opId(inv)), alex.signer());
    assertThat(ruleAt(add, until)).isEqualTo(Rule.PRECONDITION);
    assertThat(ruleAt(withdraw, until)).isEqualTo(Rule.PRECONDITION);
    assertThat(appliesAt(add, until.minusSeconds(1))).isTrue();
    assertThat(appliesAt(withdraw, until.minusSeconds(1))).isTrue();
  }

  @Test
  void anOperationIsAtMostSixteenKibibytesAsAJwsForItsWriterAndItsReader() {
    // A payload that is small enough by itself and makes a JWS beyond the bound is neither written nor read.
    ObjectNode f = w.fields();
    f.putObject("policy").put("text", "x".repeat(13_000));
    f.put("version", 2);
    ObjectNode payload = OrgOperation.payload(POLICY_SET, w.state.id(), w.state.seq(), w.now, f, w.random);
    assertThatThrownBy(() -> OrgOperation.sign(alex.signer(), payload)).isInstanceOf(IllegalArgumentException.class);
    String jws = Jws.sign(alex.device(), OrgOperation.TYP, Jcs.bytes(payload));
    assertThat(jws.length()).isGreaterThan(OrgOperation.MAX_CHARS);
    assertThatThrownBy(() -> OrgOperation.parse(jws)).isInstanceOf(ProtocolException.class)
        .hasMessageContaining("too large");
    assertThat(rule(List.of(jws))).isEqualTo(Rule.MALFORMED);
    assertThat(OrgRecovery.isCode("AAAQE AYEAU DAOCA JBIFQ YDIOB 4")).isTrue();
    assertThat(OrgRecovery.isCode("AAAQE AYEAU DAOCA JBIFQ YDIOB 4" + " ".repeat(64))).isFalse();
  }

  // --- Preconditions -----------------------------------------------------------------------------------------------

  @Test
  void aMemberIsNotAddedAgainByAnAdminOrByAHost() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    host(priya, Duration.ofDays(30), "serve");
    // Sam is a member, admitted from his first computer. Nobody adds him again with another computer.
    ObjectNode again = w.add(sam, 1, "request", "jr_0123456789ab", false);
    assertThat(rule(w.op(MEMBER_ADD, again, alex.signer()))).isEqualTo(Rule.PRECONDITION);
    ObjectNode byHost = w.add(sam, 1, "offer", "sh_0123456789abcdefghijkl", false);
    assertThat(rule(w.op(MEMBER_ADD, byHost, priya.signer()))).isEqualTo(Rule.PRECONDITION);
    // Nor an admin: a host that named a computer of its own for the admin's account would sign as the admin.
    ObjectNode admin = w.add(alex, 1, "offer", "sh_0123456789abcdefghijkl", false);
    assertThat(rule(w.op(MEMBER_ADD, admin, priya.signer()))).isEqualTo(Rule.PRECONDITION);
    assertThat(w.state.members().get(sam.key()).device()).isEqualTo(sam.device().id());
    assertThat(w.state.attested(sam.devices().get(1).id(), w.state.headAt())).isEmpty();
  }

  @Test
  void peopleAskToJoinACompanyNotAGroup() {
    OrgWorld g = new OrgWorld();
    OrgWorld.Person lee = g.person("lee", "gmail.com");
    OrgWorld.Person kim = g.person("kim", "gmail.com");
    g.append(g.genesis(lee, "group", null));
    assertThat(g.refused(g.op(MEMBER_ADD, g.add(kim, "request", "jr_0123456789ab", false), lee.signer())).rule())
        .isEqualTo(Rule.PRECONDITION);
  }

  @Test
  void anInvitationNamesAnExistingTeamAndANewOneForTheAddressReplacesTheEarlier() {
    assertThat(rule(w.op(MEMBER_INVITE, w.invite(priya.address(), false, "tm_nowhere_0001", Duration.ofDays(7)),
        alex.signer()))).isEqualTo(Rule.PRECONDITION);
    List<String> first = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofDays(7)),
        alex.signer());
    w.append(first);
    List<String> second = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofDays(3)),
        alex.signer());
    w.append(second);
    assertThat(w.state.invitations()).containsOnlyKeys(OrgWorld.opId(second));
    assertThat(rule(w.op(MEMBER_ADD, w.add(priya, "invite", OrgWorld.opId(first), false), alex.signer())))
        .isEqualTo(Rule.PRECONDITION);
  }

  @Test
  void aSourceThatIsRemovedWasBoundAndACompanyBindsSixteenAtMost() {
    ObjectNode other = w.fields();
    other.put("provider", "google");
    other.put("domain", "acme.io");
    List<OrgWorld.Person> admins = new ArrayList<>();
    w.append(w.op(ORG_UPDATE, w.fields().put("allowExternal", true), alex.signer()));
    for (int i = 0; i < OrgOperation.MAX_SOURCES; i++) {
      OrgWorld.Person p = w.person("admin" + i, "domain" + i + ".example");
      w.admit(alex, p, true);
      w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(p.rootEntry(0)), List.of(), 1), alex.signer()));
      admins.add(p);
    }
    for (int i = 0; i < OrgOperation.MAX_SOURCES - 1; i++) {
      ObjectNode f = w.fields();
      f.put("provider", "google");
      f.put("domain", "domain" + i + ".example");
      w.append(w.op(SOURCE_ADD, f, admins.get(i).signer()));
    }
    assertThat(w.state.sources()).hasSize(OrgOperation.MAX_SOURCES);
    // Two or more are bound, so "one source remains" isn't what refuses a source that was never bound.
    assertThat(rule(w.op(SOURCE_REMOVE, other, alex.signer()))).isEqualTo(Rule.PRECONDITION);
    ObjectNode last = w.fields();
    last.put("provider", "google");
    last.put("domain", "domain" + (OrgOperation.MAX_SOURCES - 1) + ".example");
    assertThat(rule(w.op(SOURCE_ADD, last, admins.getLast().signer()))).isEqualTo(Rule.PRECONDITION);
  }

  @Test
  void aTeamsPolicyIsSetAtItsNextVersionAndAVersionIsAnInt() {
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    ObjectNode f = w.fields();
    f.put("team", "tm_platform_01");
    f.putObject("policy").put("sharing", false);
    f.put("version", 3);
    assertThat(rule(w.op(POLICY_SET, f, alex.signer()))).isEqualTo(Rule.PRECONDITION);
    ObjectNode wrapped = f.deepCopy();
    wrapped.put("version", (1L << 32) + 2);
    assertThatThrownBy(() -> w.op(POLICY_SET, wrapped, alex.signer())).isInstanceOf(ProtocolException.class);
    ObjectNode first = f.deepCopy();
    first.put("version", 1);
    assertThatThrownBy(() -> w.op(POLICY_SET, first, alex.signer())).isInstanceOf(ProtocolException.class);
  }

  @Test
  void someoneWhoIsNotInATeamIsNotRemovedFromIt() {
    w.admit(alex, priya);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    assertThat(rule(w.op(TEAM_REMOVE, w.teamMember("tm_platform_01", priya, null), alex.signer())))
        .isEqualTo(Rule.PRECONDITION);
  }

  // --- The root set ------------------------------------------------------------------------------------------------

  @Test
  void aGenesisNamesOneRecoveryKeyAtMost() {
    OrgWorld other = new OrgWorld();
    OrgWorld.Person lee = other.person("lee", "beta.com");
    ObjectNode f = other.fields();
    f.put("kind", "group");
    f.put("name", "Beta");
    ArrayNode roots = f.putArray("roots");
    roots.add(lee.rootEntry(0));
    roots.add(OrgOperation.recoverySigner(OrgRecovery.signer(OrgRecovery.newCode(other.random)).publicKey()));
    roots.add(OrgOperation.recoverySigner(OrgRecovery.signer(OrgRecovery.newCode(other.random)).publicKey()));
    f.put("k", 1);
    f.putArray("sources");
    f.putObject("policy");
    ObjectNode payload = OrgOperation.payload(ORG_CREATE, null, -1, other.now, f, other.random);
    assertThat(other.refused(List.of(OrgOperation.sign(lee.signer(), payload))).rule()).isEqualTo(Rule.PRECONDITION);
  }

  @Test
  void aSignerInTheRootSetIsNotAddedAgainWithOtherWords() {
    // The same device, with another address and organization: its entry stays as its signers verified it.
    ObjectNode other = OrgOperation.deviceSigner(alex.device().publicKey(), alex.account(), "ceo@other.example",
        "other.example", alex.certificate());
    assertThat(rule(w.op(ROOT_CHANGE, w.rootChange(List.of(other), List.of(), 1), alex.signer())))
        .isEqualTo(Rule.PRECONDITION);
    assertThat(w.state.roots().get(alex.device().id()).address()).isEqualTo(alex.address());
  }

  @Test
  void theThresholdCountsTheRecoveryKeyAmongTheSigners() {
    // One device and the recovery key are two signers: k may be 2, and not 3.
    assertThat(rule(w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(), 3), alex.signer())))
        .isEqualTo(Rule.PRECONDITION);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(), 2), alex.signer()));
    assertThat(w.state.k()).isEqualTo(2);
    assertThat(rule(w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(), 1), alex.signer()))).isEqualTo(Rule.SIGNER);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(), 1), alex.signer(), recovery));
  }

  @Test
  void aRootSetHoldsThirtyTwoSignersAtMost() {
    List<OrgWorld.Person> people = new ArrayList<>();
    for (int i = 0; i < 16; i++) {
      OrgWorld.Person p = w.person("admin" + i, "acme.com");
      w.admit(alex, p);
      people.add(p);
    }
    // Alex's device and the recovery key are two; thirty more fill the set.
    for (int i = 0; i < 15; i++) {
      w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(people.get(i).rootEntry(0), people.get(i).rootEntry(1)),
          List.of(), 1), alex.signer()));
    }
    assertThat(w.state.roots()).hasSize(OrgOperation.MAX_SIGNERS);
    assertThat(rule(w.op(ROOT_CHANGE, w.rootChange(List.of(people.get(15).rootEntry(0)), List.of(), 1),
        alex.signer()))).isEqualTo(Rule.PRECONDITION);
  }

  // --- Forms -------------------------------------------------------------------------------------------------------

  private static ObjectNode genesisPayload(OrgWorld other, OrgWorld.Person lee) {
    return OrgOperation.parse(other.genesis(lee, "company", null).getFirst()).op().payload();
  }

  private static void malformed(ObjectNode payload) {
    assertThatThrownBy(() -> OrgOperation.parsePayload(Jcs.bytes(payload))).isInstanceOf(ProtocolException.class);
  }

  @Test
  void aRootSetEntryIsNamedByItsKeysThumbprintAndARecoveryEntryByItsKeysToo() {
    OrgWorld other = new OrgWorld();
    OrgWorld.Person lee = other.person("lee", "beta.com");
    OrgWorld.Person mallory = other.person("mallory", "beta.com");

    // A device entry under the id of another key: one key would sign under two ids.
    ObjectNode foreignId = genesisPayload(other, lee);
    ((ObjectNode) foreignId.get("roots").get(0)).put("id", mallory.device().id());
    malformed(foreignId);

    // A recovery entry whose id isn't its key's.
    ObjectNode recoveryId = genesisPayload(other, lee);
    ObjectNode entry = OrgOperation.recoverySigner(lee.devices().get(1).publicKey());
    entry.put("id", OrgRecovery.signerId(mallory.device().publicKey()));
    ((ArrayNode) recoveryId.get("roots")).add(entry);
    malformed(recoveryId);

    // Members that an entry doesn't have, a signer twice, and an organization of the wrong form.
    ObjectNode extra = genesisPayload(other, lee);
    ((ObjectNode) extra.get("roots").get(0)).put("role", "owner");
    malformed(extra);
    ObjectNode extraRecovery = genesisPayload(other, lee);
    ((ArrayNode) extraRecovery.get("roots")).add(OrgOperation.recoverySigner(lee.devices().get(1).publicKey())
        .put("address", "lee@beta.com"));
    malformed(extraRecovery);
    ObjectNode twice = genesisPayload(other, lee);
    ((ArrayNode) twice.get("roots")).add(twice.get("roots").get(0).deepCopy());
    malformed(twice);
    ObjectNode tenant = genesisPayload(other, lee);
    ((ObjectNode) tenant.get("roots").get(0)).put("organization", "Not A Domain");
    malformed(tenant);
    ObjectNode none = genesisPayload(other, lee);
    ((ArrayNode) none.get("roots")).removeAll();
    malformed(none);
  }

  @Test
  void theCommonMembersOfAnOperationHaveTheirForms() {
    ObjectNode payload = OrgOperation.parse(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer())
        .getFirst()).op().payload();
    OrgOperation.parsePayload(Jcs.bytes(payload));
    malformed(payload.deepCopy().put("v", 2));
    malformed(payload.deepCopy().put("type", "org-ops"));
    malformed(payload.deepCopy().put("org", "og_5uoqhljfyqiyt5sjysjall"));
    malformed(payload.deepCopy().put("base", -1));
    malformed(payload.deepCopy().put("id", "AAAAAAAAAAAAAAAAAAAAAB"));
    malformed(payload.deepCopy().put("name", " Platform"));
    malformed(payload.deepCopy().put("iat", 0));
  }

  @Test
  void theFieldsOfOperationsHaveTheirForms() {
    w.admit(alex, priya);
    assertThatThrownBy(() -> w.op(ORG_UPDATE, w.fields(), alex.signer())).isInstanceOf(ProtocolException.class);
    ObjectNode everyone = w.fields();
    everyone.putObject("admission").put("hosts", "everyone");
    assertThatThrownBy(() -> w.op(ORG_UPDATE, everyone, alex.signer())).isInstanceOf(ProtocolException.class);
    ObjectNode more = w.fields();
    more.putObject("admission").put("hosts", "none").put("teams", "all");
    assertThatThrownBy(() -> w.op(ORG_UPDATE, more, alex.signer())).isInstanceOf(ProtocolException.class);

    ObjectNode both = w.fields();
    both.put("provider", "google");
    both.put("domain", "acme.io");
    both.put("tenant", "11111111-2222-3333-4444-555555555555");
    assertThatThrownBy(() -> w.op(SOURCE_ADD, both, alex.signer())).isInstanceOf(ProtocolException.class);
    ObjectNode provider = w.fields();
    provider.put("provider", "Google");
    provider.put("domain", "acme.io");
    assertThatThrownBy(() -> w.op(SOURCE_ADD, provider, alex.signer())).isInstanceOf(ProtocolException.class);

    assertThatThrownBy(() -> w.op(OrgOperation.Op.MEMBER_REMOVE, w.remove(priya, "kicked"), alex.signer()))
        .isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> w.op(OrgOperation.Op.TEAM_ADD, w.teamMember("tm_platform_01", priya, "owner"),
        alex.signer())).isInstanceOf(ProtocolException.class);
    ObjectNode account = w.account(priya);
    ((ObjectNode) account.get("account")).put("address", priya.address());
    assertThatThrownBy(() -> w.op(OrgOperation.Op.HOST_END, account, alex.signer()))
        .isInstanceOf(ProtocolException.class);

    ObjectNode device = w.designate(priya, null, 0, Duration.ofDays(1), "serve");
    ((ObjectNode) device.get("device")).put("name", "Priya's laptop");
    assertThatThrownBy(() -> w.op(HOST_DESIGNATE, device, alex.signer())).isInstanceOf(ProtocolException.class);
    ObjectNode certificate = w.designate(priya, null, 0, Duration.ofDays(1), "serve");
    certificate.put("certificate", B64.encode(new byte[31]));
    assertThatThrownBy(() -> w.op(HOST_DESIGNATE, certificate, alex.signer())).isInstanceOf(ProtocolException.class);
    ObjectNode three = w.designate(priya, null, 0, Duration.ofDays(1), "relay", "serve", "serve");
    assertThatThrownBy(() -> w.op(HOST_DESIGNATE, three, alex.signer())).isInstanceOf(ProtocolException.class);
    ObjectNode past = w.designate(priya, null, 0, Duration.ofDays(1), "serve");
    past.put("until", w.now.getEpochSecond());
    assertThatThrownBy(() -> w.op(HOST_DESIGNATE, past, alex.signer())).isInstanceOf(ProtocolException.class);

    assertThatThrownBy(() -> w.op(HOST_ACCEPT, w.accept("AAAAAAAAAAAAAAAAAAAAAA", "not-a-device-id"),
        priya.signer())).isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> w.op(HOST_ACCEPT, w.accept("not-an-operation-id", priya.device().id()),
        priya.signer())).isInstanceOf(ProtocolException.class);

    assertThatThrownBy(() -> w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of("not a signer"), 1), alex.signer()))
        .isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(), 0), alex.signer()))
        .isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(), 33), alex.signer()))
        .isInstanceOf(ProtocolException.class);
    ObjectNode numbers = w.rootChange(List.of(), List.of(), 1);
    ((ArrayNode) numbers.get("remove")).add(7);
    assertThatThrownBy(() -> w.op(ROOT_CHANGE, numbers, alex.signer())).isInstanceOf(ProtocolException.class);

    ObjectNode huge = w.fields();
    huge.putObject("policy").put("text", "x".repeat(OrgOperation.MAX_CHARS));
    huge.put("version", 2);
    assertThatThrownBy(() -> w.op(POLICY_SET, huge, alex.signer())).isInstanceOf(RuntimeException.class);
  }

  @Test
  void anOrganizationIsACompanyOrAGroup() {
    OrgWorld other = new OrgWorld();
    OrgWorld.Person lee = other.person("lee", "beta.com");
    malformed(genesisPayload(other, lee).put("kind", "club"));
  }

  // --- The JWS profile, entries and checkpoints --------------------------------------------------------------------

  private static String jws(DeviceKey key, ObjectNode header, byte[] payload) {
    String input = B64.encode(Jcs.bytes(header)) + "." + B64.encode(payload);
    return input + "." + B64.encode(key.sign(input.getBytes(StandardCharsets.US_ASCII)));
  }

  @Test
  void anOperationsHeaderIsExactlyEs256ItsSignerAndItsType() {
    byte[] payload = OrgOperation.parse(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer())
        .getFirst()).op().bytes();
    ObjectNode header = TeamsJson.object();
    header.put("alg", "ES256");
    header.put("kid", alex.device().id());
    header.put("typ", OrgOperation.TYP);
    w.append(List.of(jws(alex.device(), header, payload)));

    byte[] next = OrgOperation.parse(w.op(TEAM_CREATE, w.team("tm_platform_02", "Data"), alex.signer())
        .getFirst()).op().bytes();
    assertThat(rule(List.of(jws(alex.device(), header.deepCopy().put("alg", "ES384"), next))))
        .isEqualTo(Rule.MALFORMED);
    assertThat(rule(List.of(jws(alex.device(), header.deepCopy().put("alg", "none"), next))))
        .isEqualTo(Rule.MALFORMED);
    ObjectNode withKey = header.deepCopy();
    withKey.set("jwk", alex.device().publicJwk());
    assertThat(rule(List.of(jws(alex.device(), withKey, next)))).isEqualTo(Rule.MALFORMED);
    assertThat(rule(List.of(jws(alex.device(), header.deepCopy().put("typ", "JWT"), next))))
        .isEqualTo(Rule.MALFORMED);
    assertThat(rule(List.of(jws(alex.device(), header.deepCopy().put("crit", "typ"), next))))
        .isEqualTo(Rule.MALFORMED);
  }

  @Test
  void anEntryIsReadInItsOneSpelling() {
    OrgEntry entry = w.next(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    assertThat(OrgEntry.fromJson(entry.toJson())).isEqualTo(entry);
    // Midnight has one spelling, and so has the last second of a day.
    for (String at : List.of("2026-11-18T24:00:00Z", "2026-11-18T23:59:60Z", "2026-11-18t14:02:00z",
        "2026-11-18 14:02:00Z", "2026-11-18T14:02Z", "20261118T140200Z")) {
      assertThatThrownBy(() -> OrgEntry.fromJson(entry.toJson().put("at", at))).as(at)
          .isInstanceOf(ProtocolException.class);
    }
    assertThatThrownBy(() -> OrgEntry.fromJson(entry.toJson().put("prev", "not-a-hash")))
        .isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> OrgEntry.fromJson(entry.toJson().put("seq", -1))).isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> OrgEntry.fromJson(entry.toJson().put("hash", entry.hash())))
        .isInstanceOf(ProtocolException.class);
    ObjectNode number = entry.toJson();
    number.putArray("op").add(7);
    assertThatThrownBy(() -> OrgEntry.fromJson(number)).isInstanceOf(ProtocolException.class);

    assertThatThrownBy(() -> new OrgEntry(0, entry.prev(), entry.at(), entry.op()))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> new OrgEntry(1, null, entry.at(), entry.op()))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> new OrgEntry(1, entry.prev(), entry.at().plusMillis(1), entry.op()))
        .isInstanceOf(IllegalArgumentException.class);
    List<String> many = new ArrayList<>();
    for (int i = 0; i <= OrgEntry.MAX_SIGNATURES; i++) {
      many.add("a.b.c");
    }
    assertThatThrownBy(() -> new OrgEntry(1, entry.prev(), entry.at(), many))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void aCheckpointIsReadStrictlyAndAForkIsOfOneOrganization() {
    DeviceKey service = DeviceKey.generate(w.random);
    var pins = OrgCheckpoint.parseKeySet(OrgCheckpoint.keySet(List.of(service.publicKey())));
    String org = w.state.id();
    String other = "og5uoqhljfyqiyt5sjysjallr";
    Instant at = w.now;
    var mine = OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), org, 0, w.state.head(), at), pins);
    var theirs = OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), other, 0,
        B64.encode(new byte[32]), at), pins);
    assertThat(OrgCheckpoint.fork(mine, theirs)).as("two organizations at one position are no fork").isFalse();
    assertThat(mine.covers(w.state)).isTrue();
    assertThat(mine.states(org, w.entries.getFirst())).isTrue();
    var foreign = OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), other, 0, w.state.head(), at),
        pins);
    assertThat(foreign.covers(w.state)).as("a checkpoint of another organization with this head's hash").isFalse();
    assertThat(foreign.states(org, w.entries.getFirst())).isFalse();

    ObjectNode p = TeamsJson.object();
    p.put("v", 1);
    p.put("type", "org-checkpoint");
    p.put("org", org);
    p.put("seq", 0);
    p.put("hash", w.state.head());
    p.put("at", OrgEntry.formatTime(at));
    assertThat(OrgCheckpoint.verify(Jws.sign(service, OrgCheckpoint.TYP, Jcs.bytes(p)), pins).seq()).isZero();
    for (ObjectNode bad : List.of(p.deepCopy().put("v", 2), p.deepCopy().put("type", "org-head"),
        p.deepCopy().put("org", "og_5uoqhljfyqiyt5sjysjall"), p.deepCopy().put("seq", -1),
        p.deepCopy().put("hash", "short"), p.deepCopy().put("note", "x"))) {
      assertThatThrownBy(() -> OrgCheckpoint.verify(Jws.sign(service, OrgCheckpoint.TYP, Jcs.bytes(bad)), pins))
          .as(Jcs.text(bad)).isInstanceOf(ProtocolException.class);
    }
    byte[] spaced = ("{ " + Jcs.text(p).substring(1)).getBytes(StandardCharsets.UTF_8);
    assertThatThrownBy(() -> OrgCheckpoint.verify(Jws.sign(service, OrgCheckpoint.TYP, spaced), pins))
        .isInstanceOf(ProtocolException.class);
  }
}
