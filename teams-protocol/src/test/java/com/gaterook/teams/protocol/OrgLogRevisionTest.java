package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_ACCEPT;
import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_DESIGNATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_END;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_DEVICE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_INVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_REMOVE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_DELETE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_UPDATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ROOT_CHANGE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_CREATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_DELETE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_REMOVE;
import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.teams.protocol.OrgLog.Rule;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * The rules the log got after its reviews (docs/teams.md §11): a member's computer is replaced by an admin
 * ({@code member.device}); nothing signed before a removal undoes it; whether a member is external is what their
 * certificate's organization says against the company's sources; an operation whose end passed is forgotten; and two
 * checkpoints prove withheld entries when the later one names the earlier position.
 */
class OrgLogRevisionTest {

  private static final String TEAM = "tm_platform_01";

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

  private Rule rule(List<String> jws) {
    return w.refused(jws).rule();
  }

  // --- member.device -------------------------------------------------------------------------------------------------

  @Test
  void anAdminPutsAnotherComputerInThePlaceOfTheOneAMemberWasAdmittedFrom() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    String old = priya.device().id();
    String now = priya.devices().get(1).id();
    assertThat(w.state.devices(priya.key(), w.now)).containsOnlyKeys(old);

    // Only an admin does, for a member, with a computer the log names for nobody else, and another than the one
    // they have.
    assertThat(rule(w.op(MEMBER_DEVICE, w.computer(priya, 1), priya.signer()))).isEqualTo(Rule.SIGNER);
    assertThat(rule(w.op(MEMBER_DEVICE, w.computer(priya, 1), priya.signer(1)))).isEqualTo(Rule.SIGNER);
    OrgWorld.Person stranger = w.person("zed", "acme.com");
    assertThat(rule(w.op(MEMBER_DEVICE, w.computer(stranger, 1), alex.signer()))).isEqualTo(Rule.PRECONDITION);
    assertThat(rule(w.op(MEMBER_DEVICE, w.computer(priya, 0), alex.signer()))).isEqualTo(Rule.PRECONDITION);
    ObjectNode sams = w.computer(priya, 1);
    sams.set("device", sam.deviceEntry(0));
    assertThat(rule(w.op(MEMBER_DEVICE, sams, alex.signer()))).isEqualTo(Rule.PRECONDITION);

    w.append(w.op(MEMBER_DEVICE, w.computer(priya, 1), alex.signer()));
    OrgState.Member member = w.state.members().get(priya.key());
    assertThat(member.device()).isEqualTo(now);
    assertThat(EcKeys.thumbprint(member.key())).isEqualTo(now);
    assertThat(member.how()).as("how and when she joined stays").isEqualTo("invite");
    assertThat(w.state.devices(priya.key(), w.now)).containsOnlyKeys(now);
    assertThat(w.state.attested(old, w.now)).as("the computer before is hers no longer").isEmpty();
    // The lost computer signs nothing for her; the new one does.
    assertThat(rule(w.op(MEMBER_REMOVE, w.remove(priya, "left"), priya.signer()))).isEqualTo(Rule.SIGNER);
    w.append(w.op(MEMBER_REMOVE, w.remove(priya, "left"), priya.signer(1)));
    assertThat(w.state.member(priya.key())).isFalse();
  }

  @Test
  void aReplacedComputerStaysAttestedOnlyWhileItIsAnAdminsOrHoldsTheHostRole() {
    w.admit(alex, priya);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0)), List.of(), 1), alex.signer()));
    w.append(w.op(MEMBER_DEVICE, w.computer(priya, 1), alex.signer()));
    assertThat(w.state.devices(priya.key(), w.now)).as("her admin computer is still in the root set")
        .containsOnlyKeys(priya.devices().get(1).id(), priya.device().id());
    // Out of the root set, the computer she was admitted from first is attested no longer: it was replaced.
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(priya.device().id()), 1), alex.signer()));
    assertThat(w.state.devices(priya.key(), w.now)).containsOnlyKeys(priya.devices().get(1).id());
    assertThat(w.state.attested(priya.device().id(), w.now)).isEmpty();

    // A host's computer: the role's computer stays attested until the designation's end, whatever replaced the
    // admission computer.
    w.admit(alex, sam);
    List<String> d = w.op(HOST_DESIGNATE, w.designate(sam, null, 0, Duration.ofDays(2), "serve"), alex.signer());
    w.append(d);
    w.append(w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(d), sam.device().id()), sam.signer()));
    w.append(w.op(MEMBER_DEVICE, w.computer(sam, 1), alex.signer()));
    assertThat(w.state.devices(sam.key(), w.now)).containsOnlyKeys(sam.devices().get(1).id(), sam.device().id());
    assertThat(w.state.devices(sam.key(), w.now.plus(Duration.ofDays(3)))).as("after the designation's end")
        .containsOnlyKeys(sam.devices().get(1).id());
    w.later(Duration.ofDays(3));
    assertThat(rule(w.op(HOST_END, w.account(sam), sam.signer()))).as("signed by the role's computer after its end")
        .isEqualTo(Rule.SIGNER);
    w.append(w.op(TEAM_CREATE, w.team(TEAM, "Platform"), alex.signer()));
    assertThat(w.state.hosts()).as("a designation past its end goes with the next entry").isEmpty();
  }

  // --- Nothing signed before a removal undoes it ----------------------------------------------------------------------

  @Test
  void whatWasSignedBeforeSomethingWasTakenFromAnAccountGivesItNothingAfterwards() {
    w.admit(alex, priya);
    w.append(w.op(TEAM_CREATE, w.team(TEAM, "Platform"), alex.signer()));
    long before = w.state.seq();

    // A place in a team: added, removed, and the addition that was signed before the removal is appended again.
    List<String> kept = w.op(TEAM_ADD, w.teamMember(TEAM, priya, "member"), alex.signer());
    w.append(w.op(TEAM_ADD, w.teamMember(TEAM, priya, "member"), alex.signer()));
    w.append(w.op(TEAM_REMOVE, w.teamMember(TEAM, priya, null), alex.signer()));
    assertThat(w.state.takenAt(priya.key())).isEqualTo(w.state.seq());
    assertThat(rule(kept)).isEqualTo(Rule.OVERTAKEN);
    // Other accounts are untouched by it, and so is what only takes.
    w.admit(alex, sam);
    w.append(w.opAt(before, TEAM_ADD, w.teamMember(TEAM, sam, "member"), alex.signer()));
    // Signed after the removal, it is the admin's new decision.
    w.append(w.op(TEAM_ADD, w.teamMember(TEAM, priya, "member"), alex.signer()));
    assertThat(w.state.teamRole(TEAM, priya.key())).isEqualTo("member");

    // A host designation: ended, and the designation signed before its end doesn't come back.
    List<String> first = w.op(HOST_DESIGNATE, w.designate(priya, null, 0, Duration.ofDays(30), "serve"),
        alex.signer());
    List<String> again = w.op(HOST_DESIGNATE, w.designate(priya, null, 0, Duration.ofDays(30), "serve"),
        alex.signer());
    w.append(first);
    w.append(w.op(HOST_END, w.account(priya), alex.signer()));
    assertThat(rule(again)).isEqualTo(Rule.OVERTAKEN);
    // A designation that replaces another ends it: the one signed before doesn't replace the newer one in turn.
    List<String> older = w.op(HOST_DESIGNATE, w.designate(priya, null, 0, Duration.ofDays(30), "relay"),
        alex.signer());
    w.append(w.op(HOST_DESIGNATE, w.designate(priya, null, 0, Duration.ofDays(30), "serve"), alex.signer()));
    w.append(w.op(HOST_DESIGNATE, w.designate(priya, null, 1, Duration.ofDays(30), "serve"), alex.signer()));
    assertThat(rule(older)).isEqualTo(Rule.OVERTAKEN);
    assertThat(w.state.hosts().get(priya.key()).device()).isEqualTo(priya.devices().get(1).id());

    // A replaced computer: the replacement signed earlier doesn't put the lost one back.
    List<String> lost = w.op(MEMBER_DEVICE, w.computer(sam, 1), alex.signer());
    w.append(w.op(MEMBER_DEVICE, w.computer(sam, 1), alex.signer()));
    w.append(w.op(MEMBER_DEVICE, w.computer(sam, 0), alex.signer()));
    assertThat(rule(lost)).isEqualTo(Rule.OVERTAKEN);
    assertThat(w.state.members().get(sam.key()).device()).isEqualTo(sam.device().id());

    // A deleted team takes its members' places and its hosts' roles with it.
    w.append(w.op(TEAM_DELETE, w.team(TEAM, null), alex.signer()));
    assertThat(w.state.takenAt(priya.key())).isEqualTo(w.state.seq());
    assertThat(w.state.takenAt(sam.key())).isEqualTo(w.state.seq());
    assertThat(w.state.takenAt(alex.key())).as("nothing was ever taken from the creator").isEqualTo(-1);
  }

  @Test
  void aRootOperationThatWaitedThroughAnotherChangeOfTheRootSetIsSignedAgain() {
    w.admit(alex, priya);
    w.admit(alex, sam);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0)), List.of(), 2), alex.signer()));
    assertThat(w.state.rootChangedAt()).isEqualTo(w.state.seq());

    // Two proposals wait for their second signature. The first is completed; the second, signed against the root
    // set before it, no longer applies, whatever it says: also a deletion.
    ObjectNode addSam = OrgOperation.payload(ROOT_CHANGE, w.state.id(), w.state.seq(), w.now,
        w.rootChange(List.of(sam.rootEntry(0)), List.of(), 2), w.random);
    ObjectNode delete = OrgOperation.payload(ORG_DELETE, w.state.id(), w.state.seq(), w.now, w.fields(), w.random);
    ObjectNode lower = OrgOperation.payload(ROOT_CHANGE, w.state.id(), w.state.seq(), w.now,
        w.rootChange(List.of(), List.of(), 1), w.random);
    w.append(List.of(OrgOperation.sign(alex.signer(), addSam), OrgOperation.sign(priya.signer(), addSam)));
    assertThat(rule(List.of(OrgOperation.sign(alex.signer(), delete), OrgOperation.sign(priya.signer(), delete))))
        .isEqualTo(Rule.OVERTAKEN);
    assertThat(rule(List.of(OrgOperation.sign(alex.signer(), lower), OrgOperation.sign(priya.signer(), lower))))
        .isEqualTo(Rule.OVERTAKEN);
    // What isn't a root operation doesn't wait on the root set.
    w.append(w.opAt(w.state.seq() - 1, ORG_UPDATE, w.fields().put("name", "Acme Corp"), alex.signer()));
    // Signed again against the new root set, the deletion applies.
    w.append(w.op(ORG_DELETE, w.fields(), alex.signer(), sam.signer()));
    assertThat(w.state.deleted()).isTrue();
  }

  // --- Internal and external ---------------------------------------------------------------------------------------------

  @Test
  void whetherAMemberIsExternalIsWhatTheirCertificateSaysAgainstTheCompanysSources() {
    OrgWorld.Person eve = w.person("eve", "elsewhere.example");
    // Somebody of the company's own domain is no external member, whoever says so.
    assertThat(rule(w.op(MEMBER_ADD, w.add(priya, "request", "jr_0123456789ab", true), alex.signer())))
        .isEqualTo(Rule.PRECONDITION);
    // Somebody of another domain is one, and needs the company to allow that: an admin can't call her internal.
    assertThat(rule(w.op(MEMBER_ADD, w.add(eve, "request", "jr_0123456789ac", false), alex.signer())))
        .isEqualTo(Rule.PRECONDITION);
    assertThat(rule(w.op(MEMBER_ADD, w.add(eve, "request", "jr_0123456789ac", true), alex.signer())))
        .as("the company doesn't allow external members").isEqualTo(Rule.PRECONDITION);
    // A certificate that names no organization at all is nobody's own, unless the address its provider vouches for
    // is at one of the company's domains (version 2, docs/teams.md §6).
    ObjectNode none = w.add(eve, "request", "jr_0123456789ac", false);
    none.remove("organization");
    assertThat(rule(w.op(MEMBER_ADD, none, alex.signer()))).isEqualTo(Rule.PRECONDITION);

    w.append(w.op(ORG_UPDATE, w.fields().put("allowExternal", true), alex.signer()));
    // An invitation for a colleague doesn't admit somebody whose certificate is of another organization.
    List<String> internal = w.op(MEMBER_INVITE, w.invite(eve.address(), false, null, Duration.ofDays(7)),
        alex.signer());
    w.append(internal);
    assertThat(rule(w.op(MEMBER_ADD, w.add(eve, "invite", OrgWorld.opId(internal), true), alex.signer())))
        .isEqualTo(Rule.PRECONDITION);
    w.admit(alex, eve, true);
    OrgState.Member member = w.state.members().get(eve.key());
    assertThat(member.external()).isTrue();
    assertThat(member.organization()).isEqualTo("elsewhere.example");
    assertThat(w.state.members().get(alex.key()).organization()).isEqualTo("acme.com");

    // A group has no sources, and so nobody external: the flag is false there.
    OrgWorld g = new OrgWorld();
    OrgWorld.Person lee = g.person("lee", "gmail.com");
    OrgWorld.Person kim = g.person("kim", "elsewhere.example");
    g.append(g.genesis(lee, "group", null));
    assertThat(g.refused(g.op(MEMBER_INVITE, g.invite(kim.address(), true, null, Duration.ofDays(7)), lee.signer()))
        .rule()).isEqualTo(Rule.PRECONDITION);
    g.admit(lee, kim);
    assertThat(g.state.members().get(kim.key()).external()).isFalse();
  }

  // --- Operation ids and checkpoints -------------------------------------------------------------------------------------

  @Test
  void anOperationIsForgottenOnceItsEndPassedAndCanNeverApplyAgain() {
    List<String> rename = w.op(ORG_UPDATE, w.fields().put("name", "Acme Corp"), alex.signer());
    String id = OrgWorld.opId(rename);
    assertThat(id).hasSize(43);
    w.append(rename);
    assertThat(w.state.applied(id)).isTrue();
    assertThat(rule(rename)).isEqualTo(Rule.REPLAYED);

    // A day and a minute later its end has passed. The next entry forgets it, and it still can't be appended.
    w.later(OrgOperation.TTL.plusMinutes(1));
    assertThat(rule(rename)).as("still remembered: the head hasn't moved past its end").isEqualTo(Rule.REPLAYED);
    List<String> next = w.op(ORG_UPDATE, w.fields().put("name", "Acme"), alex.signer());
    w.append(next);
    assertThat(w.state.applied(id)).as("forgotten").isFalse();
    assertThat(w.state.applied(OrgWorld.opId(next))).isTrue();
    assertThat(rule(rename)).isEqualTo(Rule.EXPIRED);
    // What a replay keeps is the same from the genesis and from any state on the way.
    assertThat(OrgLog.replay(w.entries).state()).isEqualTo(w.state);
    assertThat(OrgLog.extend(OrgLog.replay(w.entries.subList(0, 2)).state(), w.entries.subList(2, 3)).state())
        .isEqualTo(w.state);
  }

  @Test
  void twoCheckpointsProveWithheldEntriesWhenTheLaterOneNamesTheEarlierPosition() {
    DeviceKey service = DeviceKey.generate(w.random);
    java.util.Map<String, java.security.interfaces.ECPublicKey> keys = java.util.Map.of(service.id(),
        service.publicKey());
    String org = w.state.id();
    String head = w.state.head();
    Instant noon = Instant.parse("2026-11-18T12:00:00Z");
    OrgCheckpoint.Checkpoint five = OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), org, 5, head,
        noon), keys);
    OrgCheckpoint.Checkpoint threeLater = OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), org, 3,
        head, noon.plusSeconds(60)), keys);
    OrgCheckpoint.Checkpoint threeEarlier = OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), org, 3,
        head, noon.minusSeconds(60)), keys);
    OrgCheckpoint.Checkpoint fiveAgain = OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), org, 5,
        head, noon.plusSeconds(3600)), keys);
    assertThat(OrgCheckpoint.withheld(five, threeLater)).isTrue();
    assertThat(OrgCheckpoint.withheld(threeLater, five)).isTrue();
    assertThat(OrgCheckpoint.withheld(five, threeEarlier)).as("the log grew from 3 to 5: nothing withheld").isFalse();
    assertThat(OrgCheckpoint.withheld(five, fiveAgain)).as("the same head stated again later").isFalse();
    assertThat(OrgCheckpoint.fork(five, fiveAgain)).isFalse();
    String other = "og" + "b".repeat(23);
    assertThat(OrgCheckpoint.withheld(five, OrgCheckpoint.verify(OrgCheckpoint.sign(OrgSigner.of(service), other, 3,
        head, noon.plusSeconds(60)), keys))).as("another organization's checkpoint proves nothing here").isFalse();
  }
}
