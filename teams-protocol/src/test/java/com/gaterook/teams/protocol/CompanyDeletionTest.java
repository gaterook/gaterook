package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.COMPANY_DELETE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_DELETE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ROOT_CHANGE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class CompanyDeletionTest {
  private final OrgWorld world = new OrgWorld();
  private final OrgWorld.Person creator = world.person("creator", "example.test");
  private final OrgWorld.Person admin = world.person("admin", "example.test");
  private final OrgSigner recovery = OrgRecovery.signer(OrgRecovery.newCode(world.random));

  private void start(String kind, int k) {
    world.append(world.genesis(creator, kind, recovery));
    world.admit(creator, admin);
    world.append(world.op(ROOT_CHANGE, world.rootChange(List.of(admin.rootEntry(0)), List.of(), k), creator.signer()));
  }

  @Test
  void enoughOtherRootsCanRequestDeletionButOnlyTheCreatorCanCompleteIt() {
    start("company", 2);
    var proposed = world.op(COMPANY_DELETE, world.fields(), admin.signer(), recovery);
    OrgLog.checkDeleteProposal(world.state, world.next(proposed));
    assertThat(world.refused(proposed).rule()).isEqualTo(OrgLog.Rule.SIGNER);
    assertThat(world.state.hasRootQuorum(COMPANY_DELETE, List.of(admin.device().id(), recovery.id()))).isFalse();
    assertThat(world.refused(world.op(COMPANY_DELETE, world.fields(), creator.signer())).rule()).isEqualTo(OrgLog.Rule.SIGNER);
    var complete = new ArrayList<>(proposed);
    complete.add(OrgOperation.sign(creator.signer(), OrgOperation.parse(proposed.getFirst()).op().payload()));
    assertThat(world.append(complete).state().deleted()).isTrue();
    assertThat(world.state.creator()).isEqualTo(creator.key());
    assertThat(OrgLog.replay(world.entries).state()).isEqualTo(world.state);
  }

  @Test
  void onlyCurrentlyAuthorizedCreatorDevicesCanEndorseTheExactProposal() {
    start("company", 1);
    var early = world.op(COMPANY_DELETE, world.fields(), creator.signer());
    world.append(world.op(ROOT_CHANGE, world.rootChange(List.of(creator.rootEntry(1)), List.of(creator.device().id()), 1),
        admin.signer()));
    assertThat(world.state.creatorDevice(creator.signer(1).id())).isTrue();
    assertThat(world.state.creatorDevice(creator.device().id())).isFalse();
    assertThat(world.state.creatorDevice(recovery.id())).isFalse();
    assertThatThrownBy(() -> OrgLog.checkDeleteProposal(world.state, world.next(early))).isInstanceOf(OrgLog.Refused.class);

    var stale = world.opAt(world.state.seq() - 1, COMPANY_DELETE, world.fields(), admin.signer());
    assertThatThrownBy(() -> OrgLog.checkDeleteProposal(world.state, world.next(stale)))
        .isInstanceOfSatisfying(OrgLog.Refused.class, r -> assertThat(r.rule()).isEqualTo(OrgLog.Rule.OVERTAKEN));
    var request = world.op(COMPANY_DELETE, world.fields(), admin.signer()).getFirst();
    var other = world.op(COMPANY_DELETE, world.fields(), creator.signer(1)).getFirst();
    assertThatThrownBy(() -> OrgLog.checkDeleteProposal(world.state, world.next(List.of(request, other))))
        .isInstanceOfSatisfying(OrgLog.Refused.class, r -> assertThat(r.rule()).isEqualTo(OrgLog.Rule.SIGNATURE));
    assertThatThrownBy(() -> OrgLog.checkDeleteProposal(world.state, world.next(List.of(request, request))))
        .isInstanceOf(OrgLog.Refused.class);
    var end = world.op(COMPANY_DELETE, world.fields(), creator.signer(1));
    world.later(Duration.ofDays(366));
    assertThatThrownBy(() -> OrgLog.checkDeleteProposal(world.state, world.next(end)))
        .isInstanceOfSatisfying(OrgLog.Refused.class, r -> assertThat(r.rule()).isEqualTo(OrgLog.Rule.EXPIRED));
    assertThat(world.append(world.op(COMPANY_DELETE, world.fields(), creator.signer(1))).state().deleted()).isTrue();
  }

  @Test
  void oldCompanyDeletionsWithoutTheCreatorNeedAnIndependentlySavedTombstone() {
    start("company", 1);
    var terminal = world.next(world.op(ORG_DELETE, world.fields(), admin.signer()));
    var history = new ArrayList<>(world.entries);
    history.add(terminal);
    assertThat(OrgLog.replay(history).refusal().rule()).isEqualTo(OrgLog.Rule.SIGNER);
    assertThat(OrgLog.replayPreviouslyDeleted(history, world.state.head()).valid()).isFalse();
    assertThat(OrgLog.replayPreviouslyDeleted(world.entries, world.state.head()).valid()).isFalse();
    assertThat(OrgLog.replayPreviouslyDeleted(history, terminal.hash()).state().deleted()).isTrue();
    var other = world.next(world.op(COMPANY_DELETE, world.fields(), admin.signer()));
    history.set(history.size() - 1, other);
    assertThat(OrgLog.replayPreviouslyDeleted(history, terminal.hash()).valid()).isFalse();
    assertThat(OrgLog.replayPreviouslyDeleted(history, other.hash()).valid()).isFalse();

    var saved = world.state.toJson();
    saved.remove("creator");
    assertThat(OrgState.fromJson(saved).creator()).isEqualTo(creator.key());
    assertThat(OrgState.fromJson(world.state.toJson()).creatorDevice(creator.device().id())).isTrue();
  }

  @Test
  void sparseRootHistoryRecognizesAnAuthenticatedCompanyDeletionOnly() {
    start("company", 1);
    var roots = new ArrayList<OrgEntry>();
    roots.add(world.entries.getFirst());
    roots.add(world.entries.getLast());
    roots.add(world.next(world.op(COMPANY_DELETE, world.fields(), admin.signer())));
    assertThatThrownBy(() -> OrgRoots.replay(roots)).isInstanceOfSatisfying(ProtocolException.class,
        e -> assertThat(e.code()).isEqualTo("signer-not-allowed"));
    roots.set(2, world.next(world.opAt(world.state.seq() - 1, COMPANY_DELETE, world.fields(), creator.signer())));
    assertThatThrownBy(() -> OrgRoots.replay(roots)).isInstanceOfSatisfying(ProtocolException.class,
        e -> assertThat(e.code()).isEqualTo("overtaken"));
    roots.set(2, world.next(world.op(COMPANY_DELETE, world.fields(), creator.signer())));
    assertThatThrownBy(() -> OrgRoots.replay(roots)).isInstanceOfSatisfying(ProtocolException.class,
        e -> assertThat(e.code()).isEqualTo("deleted"));
  }

  @Test
  void groupDeletionKeepsItsExistingRootThreshold() {
    start("group", 1);
    assertThat(world.refused(world.op(COMPANY_DELETE, world.fields(), creator.signer())).rule())
        .isEqualTo(OrgLog.Rule.PRECONDITION);
    assertThat(world.append(world.op(ORG_DELETE, world.fields(), admin.signer())).state().deleted()).isTrue();
  }
}
