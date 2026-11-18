package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.teams.internal.GrantGate;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.PeerSession;
import com.gaterook.core.teams.internal.PeerSessions;
import com.gaterook.core.teams.internal.RemoteSessions;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.OrgCheckpoint;
import com.gaterook.teams.protocol.OrgOperation.Op;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.nio.charset.StandardCharsets;
import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * The head exchange of peer sessions (docs/teams.md §10, §11): both sides show in the handshake how far they verified
 * the history of the share's organization. The side that is behind reads the log before it serves or calls. Another
 * history under the Team Service's own checkpoint is a fork, which both sides keep the proof of; one that nobody
 * proves only keeps the two computers apart.
 */
class PeerHeadsIT {

  private static final String DTLS_HOST = "sha-256 " + "AA:".repeat(31) + "AA";
  private static final String DTLS_PEER = "sha-256 " + "BB:".repeat(31) + "BB";
  private static final AtomicInteger SESSIONS = new AtomicInteger();

  /** A host with one share that Bob's computer, played by the test, was given. */
  private record Shared(String org, String grant, DeviceKey bob, String hostDevice) {}

  private static Shared shared(TeamWorld world, TestCore core, String request) throws Exception {
    world.signIn(core, "alice");
    TeamFixtures.endpoint(core, "stage-share", "stage-db");
    Shares.Share share = TeamFixtures.share(core, "stage-share", "stage-db", "Stage analytics", "bob@acme.test",
        "host");
    DeviceKey bob = DeviceKey.generate(world.random);
    world.request(share.id(), bob, "bob", request);
    Shares.Grant grant = TeamFixtures.approve(core, share.id(), request);
    return new Shared(world.org, grant.id(), bob, core.bean(Teams.class).status().device().id());
  }

  /** Bob's GateRook opens a session with the host and shows {@code head} of the organization, or nothing. */
  private static PeerSession connect(TestCore core, TeamWorld world, Shared s, Gsp.Head head) {
    String session = String.format("ps_heads%016d", SESSIONS.incrementAndGet());
    TeamWorld.Pipe[] pipe = TeamWorld.Pipe.pair();
    core.bean(PeerSessions.class).respond(session, s.grant(), DTLS_HOST, DTLS_PEER, pipe[0]);
    ECPublicKey hostKey = world.deviceKeys.get(s.hostDevice());
    PeerSession peer = PeerSession.initiate(new Gsp.Params(s.bob(), null, session, s.grant(), Gsp.Purpose.REMOTE,
        s.hostDevice(), (device, cert) -> {
          if (!device.equals(s.hostDevice())) {
            throw new ProtocolException("unknown-device", "not the host");
          }
          return hostKey;
        }, DTLS_PEER, DTLS_HOST, world.random).withHead(head), pipe[1]);
    peer.awaitOpen(Duration.ofSeconds(10));
    return peer;
  }

  /** The head of {@code state} with the checkpoint the service signs for it now: what an honest GateRook shows. */
  private static Gsp.Head head(TeamWorld world, OrgState state) {
    return new Gsp.Head(state.id(), state.seq(), state.head(), world.logs.checkpoint(state.id(), state.seq(),
        state.head()));
  }

  /**
   * What Bob's GateRook gets when it asks for the share's catalog: {@code served}, the code of the refusal, or
   * {@code closed} when the host ended the session instead of answering.
   */
  private static String asked(PeerSession peer) {
    JsonNode answer;
    try {
      answer = peer.request(TeamsJson.object().put("t", "catalog.get"), Duration.ofSeconds(15));
    } catch (IllegalStateException e) {
      return "closed";
    }
    return "error".equals(answer.path("t").asString("")) ? answer.path("code").asString("") : "served";
  }

  private static Map<String, ECPublicKey> pins(TeamWorld world) {
    return Map.of(world.logs.pin(), world.logs.checkpointKey.publicKey());
  }

  @Test
  void aHostThatIsBehindReadsTheHistoryBeforeItServes() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("heads-behind")) {
      Shared s = shared(world, core, "req_bob000000031");
      OrgLogs logs = core.bean(OrgLogs.class);
      long seq = logs.sync(s.org()).state().seq();
      // From here on the service tells this computer nothing by itself.
      world.silent = true;

      // An admin makes a team on another computer. Bob's GateRook has read that, and shows it when it connects: the
      // host reads the log before it answers anything.
      world.logs.append(s.org(), world.logs.sign(s.org(), Op.TEAM_CREATE, OrgLogsIT.team("tm_" + "a".repeat(22),
          "Platform"), OrgSigner.of(world.rootKey)));
      OrgState newer = world.logs.state(s.org());
      assertThat(logs.trusted(s.org()).orElseThrow().seq()).as("the host wasn't told").isEqualTo(seq);
      PeerSession peer = connect(core, world, s, head(world, newer));
      assertThat(asked(peer)).isEqualTo("served");
      assertThat(logs.trusted(s.org()).orElseThrow()).as("it read the log before it served").isEqualTo(newer);
      peer.close("Done");

      // A host that is ahead of its teammate serves as before: the teammate's GateRook is the one that reads.
      PeerSession older = connect(core, world, s, new Gsp.Head(s.org(), seq, logs.hashAt(s.org(), seq)
          .orElseThrow()));
      assertThat(asked(older)).isEqualTo("served");
      older.close("Done");

      // An admin removes Bob on another computer, and the host isn't told. The first session that shows the newer
      // head brings the removal with it: nothing is served under the grant any more.
      world.logs.append(s.org(), world.logs.sign(s.org(), Op.MEMBER_REMOVE, OrgLogsIT.account("bob")
          .put("reason", "removed"), OrgSigner.of(world.rootKey)));
      PeerSession again = connect(core, world, s, head(world, world.logs.state(s.org())));
      assertThat(asked(again)).isIn("grant-ended", "closed");
      assertThat(logs.trusted(s.org()).orElseThrow().member("test:bob")).isFalse();
      TestCore.await(() -> !"live".equals(core.jdbc().queryForObject("select state from team_grant where id = ?",
          String.class, s.grant())), "the grant to end with Bob's membership");
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void aHostThatCantReadUpToAHeadTheServiceSignedServesNothingUntilItCan() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("heads-stale")) {
      Shared s = shared(world, core, "req_bob000000034");
      OrgLogs logs = core.bean(OrgLogs.class);
      long seq = logs.sync(s.org()).state().seq();
      world.silent = true;

      // An admin removes Bob on another computer; the service shows the host nothing after what it holds, and signs
      // that head before the checkpoint Bob's GateRook shows of the newer one, so nothing proves it held back.
      world.logs.withheld.put(s.org(), seq);
      world.logs.append(s.org(), world.logs.sign(s.org(), Op.MEMBER_REMOVE, OrgLogsIT.account("bob")
          .put("reason", "removed"), OrgSigner.of(world.rootKey)));
      OrgState newer = world.logs.state(s.org());
      Instant now = Instant.now().truncatedTo(java.time.temporal.ChronoUnit.SECONDS);
      world.logs.checkpointTime = now.minusSeconds(30);
      String peers = OrgCheckpoint.sign(OrgSigner.of(world.logs.checkpointKey), s.org(), newer.seq(), newer.head(),
          now);
      PeerSession peer = connect(core, world, s, new Gsp.Head(s.org(), newer.seq(), newer.head(), peers));
      assertThat(asked(peer)).as("a host behind a head the service signed serves nothing").isIn("org-unverified",
          "closed");
      peer.close("Done");
      assertThat(logs.trusted(s.org())).as("what proves nothing stops no organization").isPresent();

      // Once the service shows the host the entries, the next session brings the removal with it.
      world.logs.withheld.remove(s.org());
      world.logs.checkpointTime = null;
      PeerSession again = connect(core, world, s, new Gsp.Head(s.org(), newer.seq(), newer.head(), peers));
      assertThat(asked(again)).isIn("grant-ended", "closed");
      assertThat(logs.trusted(s.org()).orElseThrow().member("test:bob")).isFalse();
    }
  }

  @Test
  void aHistoryNobodyProvesKeepsTwoComputersApartAndOneTheServiceSignedIsAFork() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("heads-apart")) {
      Shared s = shared(world, core, "req_bob000000032");
      OrgLogs logs = core.bean(OrgLogs.class);
      OrgState state = logs.sync(s.org()).state();
      world.silent = true;
      GrantGate gate = core.bean(GrantGate.class);
      String other = B64.encode(Hashes.sha256("another entry".getBytes(StandardCharsets.UTF_8)));

      // Bob's GateRook says the entry at the host's position is another one. It proves that with nothing, with a
      // checkpoint by a key no build pins, or with the service's checkpoint of what the host holds itself.
      DeviceKey stranger = DeviceKey.generate(world.random);
      List<Gsp.Head> unproven = List.of(
          new Gsp.Head(s.org(), state.seq(), other),
          new Gsp.Head(s.org(), state.seq(), other, OrgCheckpoint.sign(OrgSigner.of(stranger), s.org(), state.seq(),
              other, Instant.now())),
          new Gsp.Head(s.org(), state.seq(), other, world.logs.checkpoint(s.org(), state.seq(), state.head())));
      for (Gsp.Head claimed : unproven) {
        PeerSession peer = connect(core, world, s, claimed);
        assertThat(asked(peer)).as("nothing is served to a computer that holds another history")
            .isEqualTo("org-unverified");
        peer.close("Done");
        assertThat(logs.trusted(s.org())).as("what one computer says stops no organization").isPresent();
        assertThat(gate.refusal(s.grant(), true)).isEmpty();
      }
      // The same GateRook with the host's history, or one that shows nothing, is served.
      PeerSession level = connect(core, world, s, head(world, state));
      assertThat(asked(level)).isEqualTo("served");
      level.close("Done");
      PeerSession shows = connect(core, world, s, null);
      assertThat(asked(shows)).isEqualTo("served");
      shows.close("Done");

      // A checkpoint of an earlier position, as an older GateRook holds it, is no reproach: it was signed before.
      String earlier = logs.hashAt(s.org(), state.seq() - 1).orElseThrow();
      PeerSession behind = connect(core, world, s, new Gsp.Head(s.org(), state.seq() - 1, earlier,
          OrgCheckpoint.sign(OrgSigner.of(world.logs.checkpointKey), s.org(), state.seq() - 1, earlier,
              Instant.now().minusSeconds(3600))));
      assertThat(asked(behind)).isEqualTo("served");
      behind.close("Done");
      assertThat(logs.trusted(s.org())).isPresent();

      // The service's own checkpoint of the other entry is proof: it signed two histories of one position. The host
      // keeps both checkpoints and serves nothing of the organization until that is resolved.
      String theirs = world.logs.checkpoint(s.org(), state.seq(), other);
      PeerSession proven = connect(core, world, s, new Gsp.Head(s.org(), state.seq(), other, theirs));
      assertThat(asked(proven)).isIn("org-unverified", "closed");
      TestCore.await(() -> logs.followed(s.org()).filter(f -> "fork".equals(f.problem())).isPresent(),
          "the fork to be kept");
      assertThat(logs.trusted(s.org())).isEmpty();
      assertThat(logs.shown(s.org())).as("a history this home doesn't trust is shown to nobody").isEmpty();
      JsonNode proof = TestCore.json(logs.proof(s.org()).orElseThrow());
      OrgCheckpoint.Checkpoint ours = OrgCheckpoint.verify(proof.get("ours").stringValue(), pins(world));
      assertThat(ours.covers(state)).isTrue();
      assertThat(proof.get("theirs").stringValue()).isEqualTo(theirs);
      assertThat(OrgCheckpoint.fork(ours, OrgCheckpoint.verify(theirs, pins(world)))).isTrue();
      assertThat(gate.refusal(s.grant(), true)).contains(GrantGate.Refusal.ORG_UNVERIFIED);
      assertThat(core.bean(Organizations.class).get(s.org()).key().problem()).isEqualTo("fork");
      assertThat(core.jdbc().queryForObject("select state from team_grant where id = ?", String.class, s.grant()))
          .as("a history that can't be trusted ends nothing").isEqualTo("live");
    }
  }

  @Test
  void aTeammateWhoWasShownAnEarlierHeadLaterProvesThatTheServiceWithholdsEntries() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("heads-withheld")) {
      Shared s = shared(world, core, "req_bob000000034");
      OrgLogs logs = core.bean(OrgLogs.class);
      OrgState state = logs.sync(s.org()).state();
      world.silent = true;
      String ours = logs.checkpoint(s.org()).orElseThrow();
      // Bob's GateRook was told, two minutes after the host's checkpoint of the head, that the head is the entry
      // before: the service keeps the last entry from Bob. The two checkpoints prove it, whoever holds them.
      String earlier = logs.hashAt(s.org(), state.seq() - 1).orElseThrow();
      String theirs = OrgCheckpoint.sign(OrgSigner.of(world.logs.checkpointKey), s.org(), state.seq() - 1, earlier,
          Instant.now().plusSeconds(120));
      PeerSession peer = connect(core, world, s, new Gsp.Head(s.org(), state.seq() - 1, earlier, theirs));
      assertThat(asked(peer)).isIn("org-unverified", "closed");
      TestCore.await(() -> logs.followed(s.org()).filter(f -> "fork".equals(f.problem())).isPresent(),
          "the proof to be kept");
      JsonNode proof = TestCore.json(logs.proof(s.org()).orElseThrow());
      assertThat(proof.get("kind").stringValue()).isEqualTo("withheld");
      assertThat(proof.get("ours").stringValue()).isEqualTo(ours);
      assertThat(proof.get("theirs").stringValue()).isEqualTo(theirs);
      assertThat(OrgCheckpoint.withheld(OrgCheckpoint.verify(ours, pins(world)), OrgCheckpoint.verify(theirs,
          pins(world)))).isTrue();
      assertThat(logs.followed(s.org()).orElseThrow().state()).as("the host keeps what it verified").isEqualTo(state);
    }
  }

  @Test
  void aTeammatesNewerCheckpointOfTheSameHeadKeepsAHostServing() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("heads-fresh")) {
      // Every statement the service makes to this computer about the organization's head carries one date eight
      // days back: the host verified its log up to a checkpoint that old. (Statements dated in an order that
      // contradicts their heads would prove that the service went back; these don't.)
      world.logs.checkpointTime = Instant.now().minus(Duration.ofDays(8));
      Shared s = shared(world, core, "req_bob000000033");
      OrgLogs logs = core.bean(OrgLogs.class);
      world.silent = true;
      world.logs.append(s.org(), world.logs.sign(s.org(), Op.TEAM_CREATE, OrgLogsIT.team("tm_" + "a".repeat(22),
          "Platform"), OrgSigner.of(world.rootKey)));
      OrgState state = logs.sync(s.org()).state();
      assertThat(state).isEqualTo(world.logs.state(s.org()));
      GrantGate gate = core.bean(GrantGate.class);
      assertThat(logs.fresh(s.org(), Duration.ofDays(7))).isFalse();
      assertThat(gate.refusal(s.grant(), true)).as("an old log serves nobody").contains(
          GrantGate.Refusal.ORG_UNVERIFIED);

      // A teammate's GateRook that shows the same head without the service's word on it changes nothing.
      PeerSession bare = connect(core, world, s, new Gsp.Head(s.org(), state.seq(), state.head()));
      assertThat(asked(bare)).isEqualTo("org-unverified");
      bare.close("Done");
      // Nor does a checkpoint as old as the host's own.
      PeerSession old = connect(core, world, s, head(world, state));
      assertThat(asked(old)).isEqualTo("org-unverified");
      old.close("Done");

      // One that carries a checkpoint of that head which the service signed just now: the service said today that
      // this is the organization's head, whoever carried its statement here.
      String today = OrgCheckpoint.sign(OrgSigner.of(world.logs.checkpointKey), s.org(), state.seq(), state.head(),
          Instant.now());
      PeerSession peer = connect(core, world, s, new Gsp.Head(s.org(), state.seq(), state.head(), today));
      assertThat(asked(peer)).isEqualTo("served");
      assertThat(logs.checkpoint(s.org())).contains(today);
      assertThat(logs.fresh(s.org(), Duration.ofHours(24))).isTrue();
      assertThat(gate.refusal(s.grant(), true)).isEmpty();
      // What the service says later of the same head with its old date doesn't take that away.
      logs.sync(s.org());
      assertThat(logs.checkpoint(s.org())).contains(today);
      peer.close("Done");
    }
  }

  @Test
  void twoComputersThatWereShownDifferentHistoriesFindOutWhenTheyMeet() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("heads-fork-host");
        TestCore bob = world.start("heads-fork-bob")) {
      String grant = PeerEndpointIT.shared(world, host, bob, "host");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      bob.bean(ReceivedShares.class).use(grant, "my-dev", null);
      PlaygroundService.CallResult first = PeerEndpointIT.call(bob, "my-dev", "stage_sql_query", "stage-db",
          "select 1");
      assertThat(first.isError()).as(first.text()).isFalse();
      String org = world.org;
      OrgLogs hostLogs = host.bean(OrgLogs.class);
      OrgLogs bobLogs = bob.bean(OrgLogs.class);
      long seq = hostLogs.sync(org).state().seq();
      assertThat(bobLogs.sync(org).state()).isEqualTo(hostLogs.trusted(org).orElseThrow());
      world.silent = true;

      // The service gives Alice's computer one next entry and Bob's another. Each is valid and each comes with the
      // service's checkpoint: neither computer can tell by itself.
      world.logs.withheld.put(org, seq);
      hostLogs.append(org, Op.TEAM_CREATE, OrgLogsIT.team("tm_" + "a".repeat(22), "Platform"));
      world.logs.fork(org, seq, world.logs.signAt(org, seq, Op.TEAM_CREATE, OrgLogsIT.team("tm_" + "d".repeat(22),
          "Shadow"), OrgSigner.of(world.rootKey)));
      world.logs.withheld.remove(org);
      OrgState bobs = bobLogs.sync(org).state();
      OrgState alices = hostLogs.trusted(org).orElseThrow();
      assertThat(bobs.seq()).isEqualTo(alices.seq()).isEqualTo(seq + 1);
      assertThat(bobs.head()).isNotEqualTo(alices.head());
      assertThat(bobLogs.trusted(org)).isPresent();

      // Their next session starts with both heads under the handshake's signatures: both find out, and both keep
      // the two checkpoints. Nothing of the organization passes between them.
      bob.bean(RemoteSessions.class).close(grant, "A new session");
      PlaygroundService.CallResult call = PeerEndpointIT.call(bob, "my-dev", "stage_sql_query", "stage-db",
          "select 2");
      assertThat(call.isError()).isTrue();
      assertThat(call.text()).contains("different histories");
      TestCore.await(() -> hostLogs.followed(org).filter(f -> "fork".equals(f.problem())).isPresent(),
          "the host to keep the fork");
      assertThat(bobLogs.followed(org).orElseThrow().problem()).isEqualTo("fork");
      for (OrgLogs logs : List.of(hostLogs, bobLogs)) {
        JsonNode proof = TestCore.json(logs.proof(org).orElseThrow());
        OrgCheckpoint.Checkpoint ours = OrgCheckpoint.verify(proof.get("ours").stringValue(), pins(world));
        OrgCheckpoint.Checkpoint theirs = OrgCheckpoint.verify(proof.get("theirs").stringValue(), pins(world));
        assertThat(ours.covers(logs.followed(org).orElseThrow().state())).isTrue();
        assertThat(OrgCheckpoint.fork(ours, theirs)).isTrue();
      }
      assertThat(host.bean(GrantGate.class).refusal(grant, true)).contains(GrantGate.Refusal.ORG_UNVERIFIED);
      PlaygroundService.CallResult later = PeerEndpointIT.call(bob, "my-dev", "stage_sql_query", "stage-db",
          "select 3");
      assertThat(later.isError()).isTrue();
      assertThat(later.text()).contains("can't verify the history");
      assertThat(host.bean(Organizations.class).get(org).key().problem()).isEqualTo("fork");
      assertThat(bob.bean(Organizations.class).get(org).key().problem()).isEqualTo("fork");
    }
  }
}
