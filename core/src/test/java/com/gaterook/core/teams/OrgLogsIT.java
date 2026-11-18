package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.OrgCheckpoint;
import com.gaterook.teams.protocol.OrgIds;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgOperation.Op;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Organizations as logs this home verifies by itself (docs/teams.md §11): it signs a genesis and operations with its
 * device key, replays what the Team Service shows, keeps what applied under row MACs, and stops trusting a log that
 * forked or broke a rule, whatever the service says.
 */
class OrgLogsIT {

  /** The fields of a company's genesis whose only root signer is {@code core}'s device, as its sign-in said. */
  static ObjectNode genesis(TeamWorld world, TestCore core, String sub, String name) {
    String device = core.bean(Teams.class).status().device().id();
    ObjectNode f = TeamsJson.object().put("kind", "company").put("name", name).put("k", 1);
    f.putArray("roots").add(OrgOperation.deviceSigner(world.deviceKeys.get(device),
        new OrgOperation.Account("test", "test:" + sub), sub + "@acme.test", "acme.test",
        world.enrollHash(device)));
    f.putArray("sources").add(OrgOperation.source("test", "acme.test"));
    f.putObject("policy");
    return f;
  }

  static ObjectNode team(String id, String name) {
    return TeamsJson.object().put("team", id).put("name", name);
  }

  static ObjectNode account(String sub) {
    ObjectNode f = TeamsJson.object();
    f.set("account", OrgOperation.account("test", "test:" + sub));
    return f;
  }

  /**
   * Admits {@code sub}, whose computer is {@code key}, through an invitation, and makes that computer an admin's: a
   * second admin whose operations a test signs itself.
   */
  static void admitAdmin(TeamWorld world, OrgLogs logs, String org, DeviceKey key, String sub) {
    world.enroll(key, sub);
    ObjectNode invite = TeamsJson.object().put("address", sub + "@acme.test").put("external", false)
        .put("until", world.logs.now().plus(Duration.ofDays(7)).getEpochSecond());
    String invitation = OrgOperation.parse(logs.append(org, Op.MEMBER_INVITE, invite).entry().op().getFirst())
        .op().id();
    world.logs.org(org).accepted.put(invitation, new String[] {"test:" + sub, key.id()});
    ObjectNode add = account(sub).put("address", sub + "@acme.test").put("external", false)
        .put("organization", "acme.test").put("certificate", world.enrollHash(key.id())).put("invite", invitation);
    add.set("device", OrgOperation.device(key.publicKey()));
    logs.append(org, Op.MEMBER_ADD, add);
    ObjectNode change = TeamsJson.object().put("k", 1);
    change.putArray("add").add(OrgOperation.deviceSigner(key.publicKey(),
        new OrgOperation.Account("test", "test:" + sub), sub + "@acme.test", "acme.test",
        world.enrollHash(key.id())));
    change.putArray("remove");
    logs.append(org, Op.ROOT_CHANGE, change);
  }

  @Test
  void thisHomeMakesAnOrganizationAndFollowsWhatItVerified() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("org-logs")) {
      world.joinOnSignIn = false;
      world.signIn(core, "alice");
      OrgLogs logs = core.bean(OrgLogs.class);
      String device = core.bean(Teams.class).status().device().id();

      OrgLogs.Followed made = logs.create(genesis(world, core, "alice", "Acme"));
      String org = made.org();
      assertThat(org).matches("og[a-z2-7]{23}").isNotEqualTo(world.org);
      assertThat(world.logs.orgs).containsKey(org);
      OrgState state = made.state();
      assertThat(made.trusted()).isTrue();
      assertThat(state.admins()).containsExactly("test:alice");
      assertThat(state.devices("test:alice", java.time.Instant.now())).containsOnlyKeys(device);
      assertThat(state.companyCode()).isEqualTo(OrgIds.companyCode(world.logs.org(org).entries.getFirst().hash()));
      assertThat(logs.fresh(org, Duration.ofMinutes(5))).isTrue();
      assertThat(logs.entries(org)).hasSize(1);
      assertThat(logs.shown(org)).as("what a peer is shown: the head, with the service's checkpoint of it")
          .contains(new com.gaterook.teams.protocol.Gsp.Head(org, 0, state.head(), logs.checkpoint(org).orElseThrow()));
      // The checkpoint it keeps is one a pinned key signed, of the head it verified.
      OrgCheckpoint.Checkpoint kept = OrgCheckpoint.verify(logs.checkpoint(org).orElseThrow(),
          Map.of(world.logs.pin(), world.logs.checkpointKey.publicKey()));
      assertThat(kept.covers(state)).isTrue();

      // An operation this device signs is replayed here before it is sent, and read back as the service kept it.
      String team = "tm_" + "a".repeat(22);
      assertThat(logs.append(org, Op.TEAM_CREATE, team(team, "Platform")).entry().seq()).isEqualTo(1);
      assertThat(logs.trusted(org).orElseThrow().teams()).containsOnlyKeys(team);
      // One the rules refuse never leaves this computer.
      int sent = world.logs.org(org).entries.size();
      assertThatThrownBy(() -> logs.append(org, Op.TEAM_CREATE, team(team, "Again")))
          .isInstanceOf(ProblemException.class).hasMessageContaining("used before");
      assertThat(world.logs.org(org).entries).hasSize(sent);

      // Dave is invited, accepts on his computer and is admitted by this admin's device, which names the computer
      // he asked from; then his computer joins the root set.
      DeviceKey dave = DeviceKey.generate(world.random);
      admitAdmin(world, logs, org, dave, "dave");
      assertThat(logs.trusted(org).orElseThrow().admins()).containsExactly("test:alice", "test:dave");

      // What other people's computers append is read, replayed and kept when this home reads the log again.
      String other = "tm_" + "b".repeat(22);
      world.logs.append(org, world.logs.sign(org, Op.TEAM_CREATE, team(other, "Data"), OrgSigner.of(dave)));
      assertThat(logs.trusted(org).orElseThrow().teams()).doesNotContainKey(other);
      OrgLogs.Followed synced = logs.sync(org);
      assertThat(synced.state().teams()).containsKey(other);
      assertThat(synced.state()).isEqualTo(world.logs.state(org));
      assertThat(logs.entries(org)).hasSize((int) synced.state().seq() + 1);

      // A long log comes in pages, each with the checkpoint of the position it reaches.
      world.logs.page = 3;
      for (int i = 0; i < 7; i++) {
        world.logs.append(org, world.logs.sign(org, Op.TEAM_CREATE, team("tm_" + "c".repeat(21) + i, "Team " + i),
            OrgSigner.of(dave)));
      }
      assertThat(logs.sync(org).state()).isEqualTo(world.logs.state(org));
      world.logs.page = 500;

      // A row changed outside GateRook is no entry of this home's: it verifies nothing with it.
      core.jdbc().update("UPDATE team_org_entry SET hash = ? WHERE org_id = ? AND seq = ?", "A".repeat(43), org, 1);
      assertThat(logs.hashAt(org, 1)).isEmpty();
      assertThat(logs.hashAt(org, 0)).isPresent();
    }
  }

  @Test
  void aLogThatForkedIsNoLongerTrustedAndBothCheckpointsAreKept() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("org-logs-fork")) {
      world.joinOnSignIn = false;
      world.signIn(core, "alice");
      OrgLogs logs = core.bean(OrgLogs.class);
      String org = logs.create(genesis(world, core, "alice", "Acme")).org();
      DeviceKey dave = DeviceKey.generate(world.random);
      admitAdmin(world, logs, org, dave, "dave");
      logs.append(org, Op.TEAM_CREATE, team("tm_" + "a".repeat(22), "Platform"));
      OrgState before = logs.trusted(org).orElseThrow();
      String ours = logs.checkpoint(org).orElseThrow();

      // The service shows this home another history of its last position: an operation that Dave's computer signed
      // against the head before, which applies there. Every entry of it is valid; the two can't both be the log.
      world.logs.fork(org, before.seq() - 1, world.logs.signAt(org, before.seq() - 1, Op.TEAM_CREATE,
          team("tm_" + "d".repeat(22), "Shadow"), OrgSigner.of(dave)));
      OrgLogs.Followed after = logs.sync(org);
      assertThat(after.problem()).isEqualTo("fork");
      assertThat(after.state()).as("the state stays the one this home verified").isEqualTo(before);
      assertThat(logs.trusted(org)).isEmpty();
      assertThat(logs.fresh(org, Duration.ofDays(1))).isFalse();
      // The proof: two checkpoints by the service's key for one position, with different hashes.
      JsonNode proof = TestCore.json(logs.proof(org).orElseThrow());
      Map<String, java.security.interfaces.ECPublicKey> pins =
          Map.of(world.logs.pin(), world.logs.checkpointKey.publicKey());
      OrgCheckpoint.Checkpoint kept = OrgCheckpoint.verify(proof.get("ours").stringValue(), pins);
      assertThat(kept.covers(before)).isTrue();
      assertThat(OrgCheckpoint.verify(ours, pins).hash()).isEqualTo(kept.hash());
      assertThat(OrgCheckpoint.fork(kept, OrgCheckpoint.verify(proof.get("theirs").stringValue(), pins))).isTrue();
      // Nothing more is changed from here, and the mark stays when the service shows the first history again.
      assertThatThrownBy(() -> logs.append(org, Op.TEAM_CREATE, team("tm_" + "e".repeat(22), "Late")))
          .isInstanceOf(ProblemException.class).hasMessageContaining("doesn't verify");
      world.logs.forked.remove(org);
      assertThat(logs.sync(org).problem()).isEqualTo("fork");
    }
  }

  @Test
  void anEntryThatBreaksARuleStopsTheLogHere() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("org-logs-invalid")) {
      world.joinOnSignIn = false;
      world.signIn(core, "alice");
      OrgLogs logs = core.bean(OrgLogs.class);
      String org = logs.create(genesis(world, core, "alice", "Acme")).org();
      DeviceKey dave = DeviceKey.generate(world.random);
      admitAdmin(world, logs, org, dave, "dave");
      OrgState before = logs.trusted(org).orElseThrow();

      // The service appends an entry no rule allows: an operation signed by a key the log doesn't name.
      DeviceKey stranger = DeviceKey.generate(world.random);
      world.logs.show(org, world.logs.sign(org, Op.TEAM_CREATE, team("tm_" + "a".repeat(22), "Shadow"),
          OrgSigner.of(stranger)));
      OrgLogs.Followed after = logs.sync(org);
      assertThat(after.problem()).isEqualTo("invalid");
      assertThat(after.state()).isEqualTo(before);
      assertThat(logs.trusted(org)).isEmpty();
      JsonNode proof = TestCore.json(logs.proof(org).orElseThrow());
      assertThat(proof.get("rule").stringValue()).isEqualTo("signer-not-allowed");
      assertThat(proof.get("seq").longValue()).isEqualTo(before.seq() + 1);
    }
  }

  @Test
  void aLongerOtherHistoryIsAForkToo() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("org-logs-longer")) {
      world.joinOnSignIn = false;
      world.signIn(core, "alice");
      OrgLogs logs = core.bean(OrgLogs.class);
      String org = logs.create(genesis(world, core, "alice", "Acme")).org();
      DeviceKey dave = DeviceKey.generate(world.random);
      admitAdmin(world, logs, org, dave, "dave");
      logs.append(org, Op.TEAM_CREATE, team("tm_" + "a".repeat(22), "Platform"));
      OrgState before = logs.trusted(org).orElseThrow();

      // Another history from the last position on, two entries long: the first new entry this home is shown
      // doesn't continue the head it verified. The service shows it all at once.
      List<com.gaterook.teams.protocol.OrgEntry> other = new java.util.ArrayList<>(
          world.logs.org(org).entries.subList(0, (int) before.seq()));
      other.add(com.gaterook.teams.protocol.OrgEntry.next(other.getLast(), world.logs.now(), world.logs.signAt(org,
          before.seq() - 1, Op.TEAM_CREATE, team("tm_" + "d".repeat(22), "Shadow"), OrgSigner.of(dave))));
      other.add(com.gaterook.teams.protocol.OrgEntry.next(other.getLast(), world.logs.now(), world.logs.signAt(org,
          before.seq(), Op.TEAM_CREATE, team("tm_" + "e".repeat(22), "Deeper"), OrgSigner.of(dave))));
      world.logs.forked.put(org, other);
      OrgLogs.Followed after = logs.sync(org);
      assertThat(after.problem()).isEqualTo("fork");
      assertThat(after.state()).isEqualTo(before);
      JsonNode proof = TestCore.json(logs.proof(org).orElseThrow());
      assertThat(proof.get("entries").size()).isEqualTo(1);
      assertThat(proof.get("oursHash").stringValue()).isEqualTo(before.head());
    }
  }

  @Test
  void aServiceThatGoesBackToAnEarlierHeadIsNoLongerTrusted() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("org-logs-back")) {
      world.joinOnSignIn = false;
      world.signIn(core, "alice");
      OrgLogs logs = core.bean(OrgLogs.class);
      String org = logs.create(genesis(world, core, "alice", "Acme")).org();
      logs.append(org, Op.TEAM_CREATE, team("tm_" + "a".repeat(22), "Platform"));
      logs.append(org, Op.TEAM_CREATE, team("tm_" + "b".repeat(22), "Data"));
      OrgState before = logs.trusted(org).orElseThrow();
      String ours = logs.checkpoint(org).orElseThrow();
      Map<String, java.security.interfaces.ECPublicKey> pins =
          Map.of(world.logs.pin(), world.logs.checkpointKey.publicKey());

      // The service shows the log without its last entry. A checkpoint of that earlier head with an earlier date
      // is an old answer, and proves nothing.
      world.logs.withheld.put(org, before.seq() - 1);
      world.logs.checkpointTime = java.time.Instant.now().minusSeconds(3600);
      OrgLogs.Followed stale = logs.sync(org);
      assertThat(stale.problem()).isNull();
      assertThat(stale.state()).isEqualTo(before);
      assertThat(logs.checkpoint(org)).as("the checkpoint of its own head stays").contains(ours);

      // Signed after the checkpoint this home holds of the later head, it is proof: a checkpoint is of the head
      // when it is signed, so the service went back, or keeps entries from somebody.
      world.logs.checkpointTime = java.time.Instant.now().plusSeconds(120);
      OrgLogs.Followed after = logs.sync(org);
      assertThat(after.problem()).isEqualTo("fork");
      assertThat(after.state()).as("this home keeps what it verified").isEqualTo(before);
      assertThat(logs.trusted(org)).isEmpty();
      JsonNode proof = TestCore.json(logs.proof(org).orElseThrow());
      assertThat(proof.get("kind").stringValue()).isEqualTo("withheld");
      OrgCheckpoint.Checkpoint kept = OrgCheckpoint.verify(proof.get("ours").stringValue(), pins);
      OrgCheckpoint.Checkpoint theirs = OrgCheckpoint.verify(proof.get("theirs").stringValue(), pins);
      assertThat(kept.covers(before)).isTrue();
      assertThat(theirs.seq()).isEqualTo(before.seq() - 1);
      assertThat(OrgCheckpoint.withheld(kept, theirs)).isTrue();
      assertThat(OrgCheckpoint.fork(kept, theirs)).isFalse();
    }
  }
}
