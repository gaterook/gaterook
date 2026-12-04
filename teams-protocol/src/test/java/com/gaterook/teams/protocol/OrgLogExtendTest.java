package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_INVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_UNINVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_UPDATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ROOT_CHANGE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_CREATE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * A run of entries is applied to one mutable state ({@link OrgLog#extend}): what it gives is what applying them one by
 * one gives, also when an entry in the middle is refused after it changed part of that state; and a state kept as
 * JSON reads back as itself. Beside them, the narrowings that an operation signed before them doesn't undo.
 */
class OrgLogExtendTest {

  private OrgWorld w;
  private OrgWorld.Person alex;
  private OrgWorld.Person priya;

  @BeforeEach
  void company() {
    w = new OrgWorld();
    alex = w.person("alex", "acme.com");
    priya = w.person("priya", "acme.com");
    w.append(w.genesis(alex, "company", null));
  }

  @Test
  void aRefusalInTheMiddleOfARunLeavesTheStateOfTheEntriesBeforeIt() {
    OrgState start = w.state;
    List<OrgEntry> run = new ArrayList<>();
    run.add(w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer())).applied().entry());
    run.add(w.append(w.op(TEAM_CREATE, w.team("tm_data_team_02", "Data"), alex.signer())).applied().entry());
    OrgState through = w.state;
    // Taking the last admin computer out of the root set is refused only after the removal was counted as a taking:
    // the refused entry changed the run's state before it failed.
    OrgEntry refused = w.next(w.op(ROOT_CHANGE, w.rootChange(List.of(), List.of(alex.device().id()), 1),
        alex.signer()));
    assertThatThrownBy(() -> OrgLog.apply(through, refused)).isInstanceOf(OrgLog.Refused.class);
    run.add(refused);

    OrgLog.Result result = OrgLog.extend(start, run);
    assertThat(result.valid()).isFalse();
    assertThat(result.refusal().seq()).isEqualTo(refused.seq());
    assertThat(result.applied()).hasSize(2);
    assertThat(result.state()).isEqualTo(through);
    assertThat(result.state().takenAt(alex.key())).isEqualTo(-1);
    // The state a run started from is never changed by it.
    assertThat(start.teams()).isEmpty();
  }

  @Test
  void aKeptStateReadsBackAsItselfAndALogExtendsFromItTheSameWay() {
    w.admit(alex, priya);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    List<String> invitation = w.op(MEMBER_INVITE, w.invite("carol@acme.com", false, "tm_platform_01",
        Duration.ofDays(7)), alex.signer());
    w.append(invitation);
    ObjectNode off = w.fields();
    off.put("allowExternal", true);
    w.append(w.op(ORG_UPDATE, off, alex.signer()));
    ObjectNode uninvite = w.fields();
    uninvite.put("invite", OrgWorld.opId(invitation));
    w.append(w.op(MEMBER_UNINVITE, uninvite, alex.signer()));
    OrgState kept = w.state;
    int at = w.entries.size();
    w.append(w.op(TEAM_CREATE, w.team("tm_data_team_02", "Data"), alex.signer()));
    w.append(w.op(MEMBER_INVITE, w.invite("dave@acme.com", false, null, Duration.ofDays(7)), alex.signer()));

    OrgState read = OrgState.fromJson(TeamsJson.MAPPER.readTree(Jcs.text(kept.toJson())));
    assertThat(read).isEqualTo(kept);
    assertThat(Jcs.text(read.toJson())).isEqualTo(Jcs.text(kept.toJson()));
    assertThat(read.addressClosedAt("carol@acme.com")).isEqualTo(kept.seq());
    assertThat(OrgLog.extend(read, w.entries.subList(at, w.entries.size())).state()).isEqualTo(w.state);
    assertThatThrownBy(() -> OrgState.fromJson(TeamsJson.object().put("id", "og")))
        .isInstanceOf(ProtocolException.class);
  }

  @Test
  void anInvitationSignedBeforeItsWithdrawalOrBeforeExternalMembersWereTurnedOffDoesntApplyAfterwards() {
    // Alex's computer signs an invitation twice at one head (the first answer was lost); the first is withdrawn.
    List<String> first = w.op(MEMBER_INVITE, w.invite("carol@acme.com", false, null, Duration.ofDays(7)),
        alex.signer());
    List<String> retried = w.op(MEMBER_INVITE, w.invite("carol@acme.com", false, null, Duration.ofDays(7)),
        alex.signer());
    w.append(first);
    ObjectNode uninvite = w.fields();
    uninvite.put("invite", OrgWorld.opId(first));
    w.append(w.op(MEMBER_UNINVITE, uninvite, alex.signer()));
    OrgState withdrawn = w.state;
    assertThatThrownBy(() -> OrgLog.apply(withdrawn, w.next(retried))).isInstanceOf(OrgLog.Refused.class)
        .satisfies(e -> assertThat(((OrgLog.Refused) e).rule()).isEqualTo(OrgLog.Rule.OVERTAKEN));

    // External members turned on, then off: a second "on" signed before the "off" doesn't turn them on again.
    ObjectNode on = w.fields();
    on.put("allowExternal", true);
    List<String> firstOn = w.op(ORG_UPDATE, on, alex.signer());
    ObjectNode onAgain = w.fields();
    onAgain.put("allowExternal", true);
    onAgain.put("name", "Acme Inc");
    List<String> secondOn = w.op(ORG_UPDATE, onAgain, alex.signer());
    w.append(firstOn);
    ObjectNode offField = w.fields();
    offField.put("allowExternal", false);
    w.append(w.op(ORG_UPDATE, offField, alex.signer()));
    OrgState off = w.state;
    assertThat(off.settingNarrowedAt(OrgLog.EXTERNAL)).isEqualTo(off.seq());
    assertThatThrownBy(() -> OrgLog.apply(off, w.next(secondOn))).isInstanceOf(OrgLog.Refused.class)
        .satisfies(e -> assertThat(((OrgLog.Refused) e).rule()).isEqualTo(OrgLog.Rule.OVERTAKEN));
    // Signed after it, it applies.
    ObjectNode onLater = w.fields();
    onLater.put("allowExternal", true);
    w.append(w.op(ORG_UPDATE, onLater, alex.signer()));
    assertThat(w.state.allowExternal()).isTrue();

    // Hosts admitting colleagues turned off: turning it on again with an operation signed before that is refused.
    ObjectNode internal = w.fields();
    internal.putObject("admission").put("hosts", "internal");
    List<String> early = w.op(ORG_UPDATE, internal, alex.signer());
    ObjectNode none = w.fields();
    none.putObject("admission").put("hosts", "none");
    w.append(w.op(ORG_UPDATE, none, alex.signer()));
    OrgState narrowed = w.state;
    assertThatThrownBy(() -> OrgLog.apply(narrowed, w.next(early))).isInstanceOf(OrgLog.Refused.class)
        .satisfies(e -> assertThat(((OrgLog.Refused) e).rule()).isEqualTo(OrgLog.Rule.OVERTAKEN));
  }
}
