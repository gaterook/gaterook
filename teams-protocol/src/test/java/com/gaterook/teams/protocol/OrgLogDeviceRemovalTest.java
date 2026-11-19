package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.DEVICE_REMOVE;
import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_ACCEPT;
import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_DESIGNATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.HOST_END;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_DEVICE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_INVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_REMOVE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ROOT_CHANGE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.teams.protocol.OrgLog.Rule;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * {@code device.remove} (docs/teams.md §11): a computer that was removed from its account stops signing for its
 * member in the organization. An admin or the member's own attested computer takes it out; an admin's computer leaves
 * by a {@code root.change} instead; a host role on it ends; and the log attests it for nobody again.
 */
class OrgLogDeviceRemovalTest {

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
    w.admit(alex, priya);
    w.admit(alex, sam);
  }

  private Rule rule(List<String> jws) {
    return w.refused(jws).rule();
  }

  /** The fields of a {@code device.remove} of {@code p}'s computer number {@code device}. */
  private ObjectNode removal(OrgWorld.Person p, int device) {
    ObjectNode f = w.account(p);
    f.put("device", p.devices().get(device).id());
    return f;
  }

  @Test
  void aRemovedComputerSignsNothingForTheMemberUntilAnAdminPutsAnotherInItsPlace() {
    String lost = priya.device().id();
    w.append(w.op(DEVICE_REMOVE, removal(priya, 0), alex.signer()));

    assertThat(w.state.removed(lost)).isTrue();
    assertThat(w.state.removedDevices()).containsExactly(lost);
    assertThat(w.state.attested(lost, w.now)).as("the log attests it for nobody").isEmpty();
    assertThat(w.state.devices(priya.key(), w.now)).as("no computer signs for her now").isEmpty();
    assertThat(w.state.member(priya.key())).as("she is still a member").isTrue();
    assertThat(w.state.members().get(priya.key()).device()).as("her record names the computer she joined from")
        .isEqualTo(lost);
    assertThat(w.state.takenAt(priya.key())).isEqualTo(w.state.seq());
    assertThat(rule(w.op(MEMBER_REMOVE, w.remove(priya, "left"), priya.signer()))).as("leaving from it")
        .isEqualTo(Rule.SIGNER);

    // An admin puts her other computer in its place; from then on it signs for her.
    w.append(w.op(MEMBER_DEVICE, w.computer(priya, 1), alex.signer()));
    assertThat(w.state.devices(priya.key(), w.now)).containsOnlyKeys(priya.devices().get(1).id());
    w.append(w.op(MEMBER_REMOVE, w.remove(priya, "left"), priya.signer(1)));
    assertThat(w.state.member(priya.key())).isFalse();
  }

  @Test
  void anAdminOrTheMembersOwnComputerTakesItOut() {
    // Sam hosts on his second computer and was admitted from the first: each of them is his by the log.
    List<String> d = w.op(HOST_DESIGNATE, w.designate(sam, null, 1, Duration.ofDays(30), "serve"), alex.signer());
    w.append(d);
    w.append(w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(d), sam.devices().get(1).id()), sam.signer(1)));

    assertThat(rule(w.op(DEVICE_REMOVE, removal(sam, 0), priya.signer()))).as("another member")
        .isEqualTo(Rule.SIGNER);
    assertThat(rule(w.op(DEVICE_REMOVE, removal(priya, 0), priya.signer(1)))).as("her computer the log doesn't name")
        .isEqualTo(Rule.SIGNER);
    assertThat(rule(w.op(DEVICE_REMOVE, removal(sam, 0), alex.signer(), sam.signer(1)))).as("two signers")
        .isEqualTo(Rule.SIGNER);

    // His host computer takes his first one out: the member's own act.
    w.append(w.op(DEVICE_REMOVE, removal(sam, 0), sam.signer(1)));
    assertThat(w.state.devices(sam.key(), w.now)).containsOnlyKeys(sam.devices().get(1).id());
    assertThat(w.state.serving(sam.key(), w.now)).as("the role is on the computer that stays").isPresent();

    // The recovery key signs root operations only.
    OrgWorld v = new OrgWorld();
    OrgWorld.Person owner = v.person("olga", "acme.com");
    OrgWorld.Person member = v.person("max", "acme.com");
    OrgSigner recovery = OrgRecovery.signer(OrgRecovery.newCode(v.random));
    v.append(v.genesis(owner, "company", recovery));
    v.admit(owner, member);
    ObjectNode f = v.account(member);
    f.put("device", member.device().id());
    assertThat(v.refused(v.op(DEVICE_REMOVE, f, recovery)).rule()).isEqualTo(Rule.SIGNER);
    v.append(v.op(DEVICE_REMOVE, f, owner.signer()));
    assertThat(v.state.removed(member.device().id())).isTrue();
  }

  @Test
  void itTakesOutOnlyAComputerTheLogNamesForTheMemberAndNoAdminComputer() {
    OrgWorld.Person zed = w.person("zed", "acme.com");
    assertThat(rule(w.op(DEVICE_REMOVE, removal(zed, 0), alex.signer()))).as("not a member")
        .isEqualTo(Rule.PRECONDITION);
    assertThat(rule(w.op(DEVICE_REMOVE, removal(priya, 1), alex.signer()))).as("a computer the log doesn't name")
        .isEqualTo(Rule.PRECONDITION);
    ObjectNode sams = removal(priya, 0);
    sams.put("device", sam.device().id());
    assertThat(rule(w.op(DEVICE_REMOVE, sams, alex.signer()))).as("another member's computer")
        .isEqualTo(Rule.PRECONDITION);
    assertThat(rule(w.op(DEVICE_REMOVE, removal(alex, 0), alex.signer()))).as("an admin computer leaves by root.change")
        .isEqualTo(Rule.PRECONDITION);

    // Priya made an admin with the computer she joined from: that one is a root signer now, and stays one.
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0)), List.of(), 1), alex.signer()));
    assertThat(rule(w.op(DEVICE_REMOVE, removal(priya, 0), alex.signer()))).isEqualTo(Rule.PRECONDITION);
    // Out of the root set it is still the computer she was admitted from, and goes like any other.
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(priya.device().id()), 1), alex.signer()));
    w.append(w.op(DEVICE_REMOVE, removal(priya, 0), alex.signer()));
    assertThat(rule(w.op(DEVICE_REMOVE, removal(priya, 0), alex.signer()))).as("twice")
        .isEqualTo(Rule.PRECONDITION);
  }

  @Test
  void aHostRoleOnTheRemovedComputerEndsWithIt() {
    List<String> d = w.op(HOST_DESIGNATE, w.designate(sam, null, 1, Duration.ofDays(30), "relay", "serve"),
        alex.signer());
    w.append(d);
    w.append(w.op(HOST_ACCEPT, w.accept(OrgWorld.opId(d), sam.devices().get(1).id()), sam.signer(1)));
    assertThat(w.state.access(sam.key(), w.now)).map(OrgState.Access::kind).hasValue(OrgState.Access.Kind.HOST);

    w.append(w.op(DEVICE_REMOVE, removal(sam, 1), alex.signer()));
    assertThat(w.state.hosts()).doesNotContainKey(sam.key());
    assertThat(w.state.heldBy(sam.devices().get(1).id(), w.now)).isEmpty();
    assertThat(w.state.access(sam.key(), w.now)).hasValue(OrgState.Access.CLIENT);
    assertThat(w.state.devices(sam.key(), w.now)).as("the computer he joined from stays his")
        .containsOnlyKeys(sam.device().id());
    assertThat(rule(w.op(HOST_END, w.account(sam), alex.signer()))).as("no role left to end")
        .isEqualTo(Rule.PRECONDITION);

    // A designation that waits for its computer ends with it too.
    List<String> waiting = w.op(HOST_DESIGNATE, w.designate(priya, null, 0, Duration.ofDays(30), "serve"),
        alex.signer());
    w.append(waiting);
    w.append(w.op(DEVICE_REMOVE, removal(priya, 0), alex.signer()));
    assertThat(w.state.hosts()).doesNotContainKey(priya.key());
  }

  @Test
  void theLogAttestsARemovedComputerForNobodyAgain() {
    String lost = priya.device().id();
    long before = w.state.seq();
    List<String> designatedBefore = w.opAt(before, HOST_DESIGNATE,
        w.designate(priya, null, 0, Duration.ofDays(30), "serve"), alex.signer());
    w.append(w.op(DEVICE_REMOVE, removal(priya, 0), alex.signer()));

    assertThat(rule(designatedBefore)).as("signed for it before it was removed").isEqualTo(Rule.OVERTAKEN);
    assertThat(rule(w.op(HOST_DESIGNATE, w.designate(priya, null, 0, Duration.ofDays(30), "serve"), alex.signer())))
        .as("designated again").isEqualTo(Rule.PRECONDITION);
    assertThat(rule(w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0)), List.of(), 1), alex.signer())))
        .as("made an admin computer").isEqualTo(Rule.PRECONDITION);

    // Removed from the organization and invited back, she comes in from another computer only.
    w.append(w.op(MEMBER_REMOVE, w.remove(priya, "removed"), alex.signer()));
    List<String> inv = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofDays(7)),
        alex.signer());
    w.append(inv);
    assertThat(rule(w.op(MEMBER_ADD, w.add(priya, 0, "invite", OrgWorld.opId(inv), false), alex.signer())))
        .isEqualTo(Rule.PRECONDITION);
    w.append(w.op(MEMBER_ADD, w.add(priya, 1, "invite", OrgWorld.opId(inv), false), alex.signer()));
    assertThat(w.state.devices(priya.key(), w.now)).containsOnlyKeys(priya.devices().get(1).id());
    assertThat(w.state.removed(lost)).isTrue();

    // Nor for anybody else: one key is one signer, and this one is gone.
    DeviceKey third = DeviceKey.generate(w.random);
    ObjectNode other = w.computer(sam, 0);
    other.set("device", OrgOperation.device(third.publicKey()));
    w.append(w.op(MEMBER_DEVICE, other, alex.signer()));
    ObjectNode stolen = w.computer(sam, 0);
    stolen.set("device", priya.deviceEntry(0));
    assertThat(rule(w.op(MEMBER_DEVICE, stolen, alex.signer()))).isEqualTo(Rule.PRECONDITION);
  }

  @Test
  void aStateWithoutRemovalsReadsAsBeforeAndOneWithThemRoundTrips() {
    assertThat(w.state.toJson().has("removedDevices")).as("written only once a computer was taken out").isFalse();
    OrgState kept = w.state;
    w.append(w.op(DEVICE_REMOVE, removal(priya, 0), alex.signer()));
    assertThat(w.state.toJson().get("removedDevices")).hasSize(1);

    OrgState read = OrgState.fromJson(w.state.toJson());
    assertThat(read).isEqualTo(w.state);
    assertThat(read.removed(priya.device().id())).isTrue();
    // A log extended from the state read back gives what replaying it from its genesis gives.
    w.append(w.op(MEMBER_DEVICE, w.computer(priya, 1), alex.signer()));
    List<OrgEntry> last = w.entries.subList(w.entries.size() - 1, w.entries.size());
    assertThat(OrgLog.extend(read, last).state()).isEqualTo(w.state);
    assertThat(OrgLog.replay(w.entries).state()).isEqualTo(w.state);
    assertThat(OrgState.fromJson(kept.toJson())).isEqualTo(kept);

    ObjectNode broken = w.state.toJson();
    broken.putArray("removedDevices").add("not-a-device");
    assertThatThrownBy(() -> OrgState.fromJson(broken)).isInstanceOf(ProtocolException.class);
  }

  @Test
  void theOperationNamesTheComputerByItsIdAlone() {
    ObjectNode f = removal(priya, 0);
    OrgOperation.Parsed parsed = OrgOperation.parsePayload(Jcs.bytes(OrgOperation.payload(DEVICE_REMOVE,
        w.state.id(), w.state.seq(), w.now, f, w.random)));
    assertThat(parsed.text("device")).isEqualTo(priya.device().id());

    ObjectNode asObject = w.account(priya);
    asObject.set("device", priya.deviceEntry(0));
    assertThatThrownBy(() -> OrgOperation.payload(DEVICE_REMOVE, w.state.id(), w.state.seq(), w.now, asObject,
        w.random)).isInstanceOf(ProtocolException.class);
    ObjectNode noDevice = w.account(priya);
    noDevice.put("device", "short");
    assertThatThrownBy(() -> OrgOperation.payload(DEVICE_REMOVE, w.state.id(), w.state.seq(), w.now, noDevice,
        w.random)).isInstanceOf(ProtocolException.class);
    ObjectNode extra = removal(priya, 0);
    extra.put("reason", "lost");
    assertThatThrownBy(() -> OrgOperation.payload(DEVICE_REMOVE, w.state.id(), w.state.seq(), w.now, extra,
        w.random)).isInstanceOf(ProtocolException.class);
  }
}
