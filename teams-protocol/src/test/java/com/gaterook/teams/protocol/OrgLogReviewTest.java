package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_ACCEPT;
import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_DESIGNATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_INVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_REMOVE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_CREATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_UPDATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.POLICY_SET;
import static com.gaterook.teams.protocol.OrgOperation.Op.ROOT_CHANGE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_CREATE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.assertThatCode;

import com.gaterook.teams.protocol.OrgLog.Rule;
import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Review of the replay rules of an organization's log (docs/teams.md §11): one test for each defect found, written as
 * the rule that should hold. Every test here fails on the reviewed revision; its name says the rule, and its
 * assertion message what happens instead.
 */
class OrgLogReviewTest {

  private OrgWorld w;
  private OrgWorld.Person alex;
  private OrgWorld.Person priya;
  private OrgWorld.Person sam;

  @BeforeEach
  void company() {
    w = new OrgWorld();
    alex = w.person("alex", "acme.com");
    priya = w.person("priya", "acme.com");
    sam = w.person("sam", "acme.com");
    w.append(w.genesis(alex, "company", null));
  }

  /** Whether the entry the service would append now applies, and the rule it breaks when it doesn't. */
  private static String outcome(OrgWorld world, List<String> jws) {
    try {
      OrgLog.apply(world.state, world.next(jws));
      return "applied";
    } catch (OrgLog.Refused refused) {
      return refused.rule().wire();
    }
  }

  private String outcome(List<String> jws) {
    return outcome(w, jws);
  }

  // --- Attested devices ------------------------------------------------------------------------------------------

  /**
   * A designation attests its computer while it stands, and it ends at its {@code until}. A computer named only by a
   * designation that ended, and that it never accepted, signs nothing for the member afterwards.
   */
  @Test
  void aDesignationThatEndedNoLongerNamesItsComputer() {
    w.admit(alex, priya);
    w.append(w.op(HOST_DESIGNATE, w.designate(priya, null, 1, Duration.ofHours(1), "serve"), alex.signer()));
    w.later(Duration.ofDays(3));
    assertThat(w.state.hosts().get(priya.key()).until()).isBefore(w.now);

    assertThat(outcome(w.op(MEMBER_REMOVE, w.remove(priya, "left"), priya.signer(1))))
        .as("the member leaves, signed by the computer of a designation that ended three days before")
        .isEqualTo(Rule.SIGNER.wire());
  }

  /** The same for a team admin: the computer of a designation that ended adds nobody to the team. */
  @Test
  void aDesignationThatEndedLetsItsComputerActAsNoTeamAdmin() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    w.append(w.op(TEAM_ADD, w.teamMember("tm_platform_01", priya, "admin"), alex.signer()));
    w.append(w.op(HOST_DESIGNATE, w.designate(priya, null, 1, Duration.ofHours(1), "relay"), alex.signer()));
    w.later(Duration.ofDays(30));

    assertThat(outcome(w.op(TEAM_ADD, w.teamMember("tm_platform_01", sam, "member"), priya.signer(1))))
        .as("a team admin's addition, signed by the computer of a designation that ended a month before")
        .isEqualTo(Rule.SIGNER.wire());
  }

  // --- The root set ----------------------------------------------------------------------------------------------

  /**
   * A root operation needs {@code k} distinct signers, and one key is one signer whatever id it comes under: no root
   * set holds a key as a device's and as the recovery key, so one key never satisfies a threshold of two by itself.
   */
  @Test
  void oneKeyNeverSatisfiesAThresholdOfTwo() {
    OrgWorld o = new OrgWorld();
    OrgWorld.Person creator = o.person("alex", "acme.com");
    OrgWorld.Person second = o.person("priya", "acme.com");
    // A genesis that names one key twice isn't an operation.
    ObjectNode f = o.fields();
    f.put("kind", "company");
    f.put("name", "Acme");
    ArrayNode roots = f.putArray("roots");
    roots.add(creator.rootEntry(0));
    roots.add(OrgOperation.recoverySigner(creator.device().publicKey()));
    f.put("k", 1);
    f.putArray("sources").add(OrgOperation.source("google", "acme.com"));
    f.putObject("policy");
    assertThatThrownBy(() -> OrgOperation.payload(ORG_CREATE, null, -1, o.now, f, o.random))
        .isInstanceOf(ProtocolException.class).hasMessageContaining("appears twice");

    // Nor does a root.change put a key of the root set, or of an attested computer, in it once more as the recovery
    // key, or name the recovery key as somebody's computer.
    o.append(o.genesis(creator, "company", null));
    o.admit(creator, second);
    assertThat(outcome(o, o.op(ROOT_CHANGE, o.rootChange(List.of(OrgOperation.recoverySigner(
        creator.device().publicKey())), List.of(), 1), creator.signer())))
        .as("an admin device's key as the recovery key").isEqualTo(Rule.PRECONDITION.wire());
    assertThat(outcome(o, o.op(ROOT_CHANGE, o.rootChange(List.of(OrgOperation.recoverySigner(
        second.device().publicKey())), List.of(), 1), creator.signer())))
        .as("a member's computer's key as the recovery key").isEqualTo(Rule.PRECONDITION.wire());
    OrgSigner recovery = OrgRecovery.signer(OrgRecovery.newCode(o.random));
    o.append(o.op(ROOT_CHANGE, o.rootChange(List.of(OrgOperation.recoverySigner(recovery.publicKey())), List.of(),
        1), creator.signer()));
    OrgWorld.Person third = o.person("sam", "acme.com");
    ObjectNode add = o.add(third, "request", "jr_0123456789ab", false);
    add.set("device", OrgOperation.device(recovery.publicKey()));
    assertThat(outcome(o, o.op(MEMBER_ADD, add, creator.signer())))
        .as("the recovery key as the computer somebody is admitted from").isEqualTo(Rule.PRECONDITION.wire());

    // With two signers needed, the recovery key and a device are two; either of them twice is one.
    o.append(o.op(ROOT_CHANGE, o.rootChange(List.of(), List.of(), 2), creator.signer()));
    assertThat(o.state.k()).isEqualTo(2);
    ObjectNode payload = OrgOperation.payload(ROOT_CHANGE, o.state.id(), o.state.seq(), o.now,
        o.rootChange(List.of(), List.of(), 1), o.random);
    String once = OrgOperation.sign(creator.signer(), payload);
    assertThat(outcome(o, List.of(once, once))).as("one signature twice").isNotEqualTo("applied");
    assertThat(outcome(o, List.of(once))).as("one signer where two are needed").isEqualTo(Rule.SIGNER.wire());
    assertThat(outcome(o, List.of(once, OrgOperation.sign(recovery, payload)))).isEqualTo("applied");
  }

  // --- Admission -------------------------------------------------------------------------------------------------

  /** A group admits invited addresses only (docs/teams.md §6): none of its hosts admits anyone through a share. */
  @Test
  void aGroupsHostAdmitsNobodyThroughAShare() {
    OrgWorld g = new OrgWorld();
    OrgWorld.Person lee = g.person("lee", "gmail.com");
    OrgWorld.Person kim = g.person("kim", "gmail.com");
    OrgWorld.Person zed = g.person("zed", "elsewhere.example");
    g.append(g.genesis(lee, "group", null));
    g.admit(lee, kim);
    List<String> d = g.op(HOST_DESIGNATE, g.designate(kim, null, 0, Duration.ofDays(30), "serve"), lee.signer());
    g.append(d);
    g.append(g.op(HOST_ACCEPT, g.accept(OrgWorld.opId(d), kim.device().id()), kim.signer()));

    assertThat(outcome(g, g.op(MEMBER_ADD, g.add(zed, "offer", "sh_0123456789abcdefghijkl", false), kim.signer())))
        .as("a group's host admits a person nobody invited").isNotEqualTo("applied");
  }

  /**
   * A host admits internal people only. The company is bound to acme.com and admits no external members; a host
   * that calls an address of another domain internal admits nobody with it.
   */
  @Test
  void aHostAdmitsNoAddressOutsideTheCompanysSourcesByCallingItInternal() {
    w.admit(alex, priya);
    List<String> d = w.op(HOST_DESIGNATE, w.designate(priya, null, 0, Duration.ofDays(30), "serve"), alex.signer());
    w.append(d);
    w.append(w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(d), priya.device().id()), priya.signer()));
    assertThat(w.state.allowExternal()).isFalse();
    assertThat(w.state.sources()).containsExactly(new OrgState.Source("google", "acme.com"));

    OrgWorld.Person outsider = w.person("mallory", "elsewhere.example");
    assertThat(outcome(w.op(MEMBER_ADD, w.add(outsider, "offer", "sh_0123456789abcdefghijkl", false),
        priya.signer()))).as("a host admits mallory@elsewhere.example as an internal member")
        .isNotEqualTo("applied");
  }

  // --- Invitations -----------------------------------------------------------------------------------------------

  /** An invitation is answered when its address becomes a member's, whichever way the member was admitted. */
  @Test
  void anInvitationIsOverOnceItsAddressIsAMembers() {
    List<String> inv = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofDays(7)),
        alex.signer());
    w.append(inv);
    w.append(w.op(MEMBER_ADD, w.add(priya, "request", "jr_0123456789ab", false), alex.signer()));
    assertThat(w.state.member(priya.key())).isTrue();

    assertThat(w.state.invitations()).as("the open invitations, after the invited address was admitted another way")
        .isEmpty();
  }

  /** A member an admin removed doesn't come back through an invitation made before the removal. */
  @Test
  void aRemovedMemberDoesntComeBackThroughAnInvitationFromBeforeTheRemoval() {
    List<String> inv = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofDays(7)),
        alex.signer());
    w.append(inv);
    w.append(w.op(MEMBER_ADD, w.add(priya, "request", "jr_0123456789ab", false), alex.signer()));
    w.append(w.op(MEMBER_REMOVE, w.remove(priya, "removed"), alex.signer()));

    assertThat(outcome(w.op(MEMBER_ADD, w.add(priya, "invite", OrgWorld.opId(inv), false), alex.signer())))
        .as("completing the invitation of before the removal").isEqualTo(Rule.PRECONDITION.wire());
  }

  // --- Operation ids ---------------------------------------------------------------------------------------------

  /**
   * "Applied at most once" protects an operation against being replayed. It must not let one signer stop another's
   * operation: an operation's id is the hash of its payload, so an admin whom two others are removing can't make an
   * operation of her own under their proposal's id, and the removal still applies.
   */
  @Test
  void anOperationIsNotStoppedByAnotherThatTookItsId() {
    OrgWorld.Person carol = w.person("carol", "acme.com");
    w.admit(alex, priya);
    w.admit(alex, carol);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0), carol.rootEntry(0)), List.of(), 2),
        alex.signer()));
    ObjectNode removal = OrgOperation.payload(ROOT_CHANGE, w.state.id(), w.state.seq(), w.now,
        w.rootChange(List.of(), List.of(carol.device().id()), 2), w.random);
    String first = OrgOperation.sign(alex.signer(), removal);
    String id = OrgOperation.parse(first).op().id();
    assertThat(id).isEqualTo(B64.encode(Hashes.sha256(Jcs.bytes(removal))));
    assertThat(removal.has("id")).as("nobody chooses an operation's id").isFalse();

    // Carol sees the proposal while it waits for its second signature. A rename of hers has an id of its own,
    // whatever she copies from the proposal, and a payload that names an id isn't an operation.
    ObjectNode rename = OrgOperation.payload(ORG_UPDATE, w.state.id(), w.state.seq(), w.now,
        w.fields().put("name", "Acme"), w.random);
    rename.put("nonce", removal.get("nonce").stringValue());
    List<String> renamed = List.of(OrgOperation.sign(carol.signer(), rename));
    assertThat(OrgOperation.parse(renamed.getFirst()).op().id()).isNotEqualTo(id);
    ObjectNode named = rename.deepCopy();
    named.put("id", id);
    assertThatThrownBy(() -> OrgOperation.sign(carol.signer(), named)).isInstanceOf(ProtocolException.class);
    w.append(renamed);

    String second = OrgOperation.sign(priya.signer(), removal);
    assertThat(outcome(List.of(first, second)))
        .as("the removal of an admin, after she applied another operation with the removal's nonce")
        .isEqualTo("applied");
  }

  // --- Any order of valid operations ---------------------------------------------------------------------------

  /**
   * The service orders entries, so every order of valid operations must be safe. Two admins approve the same join
   * request; one addition applies and the other is refused for now. When the member is removed later, the addition
   * that was signed before the removal, and that the service kept, doesn't bring them back.
   */
  @Test
  void anAdditionSignedBeforeARemovalDoesntUndoIt() {
    OrgWorld.Person beth = w.person("beth", "acme.com");
    w.admit(alex, beth);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(beth.rootEntry(0)), List.of(), 1), alex.signer()));
    List<String> byAlex = w.op(MEMBER_ADD, w.add(priya, "request", "jr_0123456789ab", false), alex.signer());
    List<String> byBeth = w.op(MEMBER_ADD, w.add(priya, "request", "jr_0123456789ab", false), beth.signer());
    w.append(byAlex);
    assertThat(outcome(byBeth)).isEqualTo(Rule.PRECONDITION.wire());

    w.later(Duration.ofHours(2));
    w.append(w.op(MEMBER_REMOVE, w.remove(priya, "removed"), alex.signer()));
    assertThat(w.state.member(priya.key())).isFalse();

    assertThat(outcome(byBeth)).as("the addition signed two hours before the removal, appended after it")
        .isNotEqualTo("applied");
  }

  /**
   * The same for the root set, where an operation may wait seven days: a root.change that adds a device, signed
   * before that device was taken out of the root set, doesn't put it back.
   */
  @Test
  void aRootChangeSignedBeforeADeviceLeftTheRootSetDoesntPutItBack() {
    OrgWorld.Person beth = w.person("beth", "acme.com");
    w.admit(alex, beth);
    w.admit(alex, priya);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(beth.rootEntry(0)), List.of(), 1), alex.signer()));
    List<String> byAlex = w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0)), List.of(), 1), alex.signer());
    List<String> byBeth = w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0)), List.of(), 1), beth.signer());
    w.append(byAlex);
    // The root set changed since Beth signed: her change of it is signed again, or not at all.
    assertThat(outcome(byBeth)).isEqualTo(Rule.OVERTAKEN.wire());

    // Priya's computer is stolen three days later, and an admin takes it out of the root set.
    w.later(Duration.ofDays(3));
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(priya.device().id()), 1), alex.signer()));
    assertThat(w.state.admin(priya.key())).isFalse();

    assertThat(outcome(byBeth)).as("the change that adds the device, signed three days before it was removed")
        .isEqualTo(Rule.OVERTAKEN.wire());
    // Signed again against the history that holds the removal, it is the admins' new decision, and applies.
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0)), List.of(), 1), beth.signer()));
    assertThat(w.state.admin(priya.key())).isTrue();
  }

  // --- The state -------------------------------------------------------------------------------------------------

  /**
   * Every state a valid log reaches can be written as canonical JSON, compared and hashed. A team's policy sits two
   * levels deeper in the state than in the operation that set it, so the deepest policy an operation may carry must
   * still fit: a policy is at most eight levels deep, and a deeper one isn't an operation.
   */
  @Test
  void aStateWithTheDeepestPolicyAnOperationCarriesCanBeWrittenAndCompared() {
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    w.append(w.op(POLICY_SET, policy(OrgText.MAX_POLICY_DEPTH, 2), alex.signer()));
    assertThat(w.state.teams().get("tm_platform_01").policyVersion()).isEqualTo(2);
    assertThatCode(() -> Jcs.bytes(w.state.toJson())).as("writing the state after a valid policy.set")
        .doesNotThrowAnyException();
    assertThat(w.state).as("comparing it with its replay").isEqualTo(OrgLog.replay(w.entries).state());
    assertThat(w.state.hashCode()).isEqualTo(OrgLog.replay(w.entries).state().hashCode());

    assertThatThrownBy(() -> w.op(POLICY_SET, policy(OrgText.MAX_POLICY_DEPTH + 1, 3), alex.signer()))
        .isInstanceOf(ProtocolException.class).hasMessageContaining("nested too deeply");
    assertThatThrownBy(() -> w.op(POLICY_SET, policy(30, 3), alex.signer())).isInstanceOf(ProtocolException.class);
  }

  /** A team's policy.set whose policy is {@code depth} levels deep, the policy object itself counted. */
  private ObjectNode policy(int depth, int version) {
    ObjectNode f = w.fields();
    f.put("team", "tm_platform_01");
    ObjectNode level = f.putObject("policy");
    for (int d = 1; d < depth; d++) {
      level = level.putObject("a");
    }
    level.put("x", 1);
    f.put("version", version);
    return f;
  }
}
