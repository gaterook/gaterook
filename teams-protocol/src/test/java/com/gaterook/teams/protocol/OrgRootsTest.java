package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.ROOT_CHANGE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_CREATE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

/** The root set from an organization's root entries alone: what somebody who was invited can check. */
class OrgRootsTest {

  private static List<OrgEntry> roots(OrgWorld w) {
    List<OrgEntry> out = new ArrayList<>();
    for (OrgEntry e : w.entries) {
      OrgOperation.Op op = OrgOperation.parse(e.op().getFirst()).op().op();
      if (op == OrgOperation.Op.ORG_CREATE || op == ROOT_CHANGE) {
        out.add(e);
      }
    }
    return out;
  }

  @Test
  void theRootEntriesGiveTheRootSetTheWholeLogGives() {
    OrgWorld w = new OrgWorld();
    OrgWorld.Person alex = w.person("alex", "acme.com");
    OrgWorld.Person priya = w.person("priya", "acme.com");
    OrgWorld.Person sam = w.person("sam", "acme.com");
    OrgSigner recovery = OrgRecovery.signer(OrgRecovery.newCode(w.random));
    w.append(w.genesis(alex, "company", recovery));
    w.admit(alex, priya);
    w.append(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer()));
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0)), List.of(), 2), alex.signer()));
    w.admit(alex, sam);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(sam.rootEntry(0)), List.of(recovery.id()), 2), alex.signer(),
        priya.signer()));

    OrgRoots.RootSet set = OrgRoots.replay(roots(w));
    assertThat(set.org()).isEqualTo(w.state.id());
    assertThat(set.genesis()).isEqualTo(w.entries.getFirst().hash());
    assertThat(set.companyCode()).isEqualTo(w.state.companyCode());
    assertThat(set.kind()).isEqualTo("company");
    assertThat(set.k()).isEqualTo(2);
    assertThat(set.signers().keySet()).containsExactlyElementsOf(w.state.roots().keySet());
    assertThat(set.signers().get(priya.device().id()).address()).isEqualTo(priya.address());
    assertThat(set.seq()).isEqualTo(w.state.seq());
    // The genesis alone gives the first root set.
    assertThat(OrgRoots.replay(roots(w).subList(0, 1)).signers()).containsOnlyKeys(alex.device().id(),
        recovery.id());
  }

  @Test
  void onlyTheRootSetBeforeChangesTheRootSet() {
    OrgWorld w = new OrgWorld();
    OrgWorld.Person alex = w.person("alex", "acme.com");
    OrgWorld.Person priya = w.person("priya", "acme.com");
    OrgWorld.Person mallory = w.person("mallory", "acme.com");
    w.append(w.genesis(alex, "company", null));
    w.admit(alex, priya);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(priya.rootEntry(0)), List.of(), 2), alex.signer()));
    List<OrgEntry> honest = roots(w);

    // The service adds a change that makes Mallory an admin, signed by Mallory's own key, or by one admin where two
    // are needed: neither is a change of the root set before it.
    List<String> byMallory = w.op(ROOT_CHANGE, w.rootChange(List.of(mallory.rootEntry(0)), List.of(), 1),
        mallory.signer());
    List<OrgEntry> forged = new ArrayList<>(honest);
    forged.add(w.next(byMallory));
    assertThatThrownBy(() -> OrgRoots.replay(forged)).isInstanceOf(ProtocolException.class)
        .hasMessageContaining("outside the root set");
    List<String> byOne = w.op(ROOT_CHANGE, w.rootChange(List.of(mallory.rootEntry(0)), List.of(), 1),
        alex.signer());
    List<OrgEntry> short1 = new ArrayList<>(honest);
    short1.add(w.next(byOne));
    assertThatThrownBy(() -> OrgRoots.replay(short1)).hasMessageContaining("needs 2");
    // The same signer twice is one signer, and another organization's genesis is another organization.
    List<OrgEntry> twice = new ArrayList<>(honest);
    twice.add(w.next(List.of(byOne.getFirst(), byOne.getFirst())));
    assertThatThrownBy(() -> OrgRoots.replay(twice)).isInstanceOf(ProtocolException.class);
    // Entries out of order, a change replayed, and something that is no root.change.
    List<OrgEntry> reversed = new ArrayList<>(List.of(honest.get(0), honest.get(1), honest.get(1)));
    assertThatThrownBy(() -> OrgRoots.replay(reversed)).hasMessageContaining("order");
    List<OrgEntry> other = new ArrayList<>(honest);
    other.add(w.next(w.op(TEAM_CREATE, w.team("tm_platform_01", "Platform"), alex.signer())));
    assertThatThrownBy(() -> OrgRoots.replay(other)).hasMessageContaining("no root.change");
    assertThatThrownBy(() -> OrgRoots.replay(honest.subList(1, 2))).hasMessageContaining("genesis");
    assertThatThrownBy(() -> OrgRoots.replay(List.of())).hasMessageContaining("genesis");
  }
}
