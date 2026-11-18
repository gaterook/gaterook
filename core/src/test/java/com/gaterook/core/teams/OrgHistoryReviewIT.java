package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.OrgCheckpoint;
import com.gaterook.teams.protocol.OrgEntry;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgOperation.Op;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.Map;
import mockwebserver3.MockResponse;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.AopTestUtils;
import org.springframework.test.util.ReflectionTestUtils;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Review of how the core reads, keeps and compares an organization's verified history (spec §5.5, §5.6, §7.2,
 * §9.2-§9.4): each test plays a Team Service that doesn't follow the protocol in one way and checks what the core then
 * trusts, shows or reports.
 */
class OrgHistoryReviewIT {

  private static Map<String, ECPublicKey> pins(TeamWorld world) {
    return Map.of(world.logs.pin(), world.logs.checkpointKey.publicKey());
  }

  private static OrgCheckpoint.Checkpoint verified(TeamWorld world, String jws) {
    return OrgCheckpoint.verify(jws, pins(world));
  }

  /** A page of {@code GET /v1/orgs/{org}/log} as the service's API writes it. */
  private static MockResponse page(List<OrgEntry> entries, String checkpoint, long headSeq, String headHash) {
    ObjectNode out = TeamsJson.object();
    ArrayNode list = out.putArray("entries");
    entries.forEach(e -> list.add(e.toJson()));
    out.put("checkpoint", checkpoint);
    out.putObject("head").put("seq", headSeq).put("hash", headHash);
    return TeamWorld.json(200, out);
  }

  /** The service's checkpoint of {@code seq}, {@code hash} of {@code org}, dated {@code at}. */
  private static String sign(TeamWorld world, String org, long seq, String hash, Instant at) {
    return OrgCheckpoint.sign(OrgSigner.of(world.logs.checkpointKey), org, seq, hash, at);
  }

  /** The answer of {@code POST /v1/orgs/{org}/log} for an entry the service appended. */
  private static MockResponse appended(TeamWorld world, String org, OrgEntry e) {
    ObjectNode a = TeamsJson.object().put("checkpoint", world.logs.checkpoint(org, e.seq(), e.hash()));
    a.set("entry", e.toJson());
    return TeamWorld.json(201, a);
  }

  /**
   * Finding: a host that reads the log because a peer showed a newer head under the service's checkpoint, and is then
   * given a checkpoint of its own, earlier head signed after the peer's, holds two checkpoints that prove that the
   * service withheld entries (spec §5.6). {@code meet} compares checkpoints only before that reading, so the proof is
   * dropped, the host stays "behind", and the later checkpoint makes its log count as fresh.
   */
  @Test
  void aHostThatReadsTheLogBecauseAPeerIsAheadKeepsTheProofThatTheServiceWentBack() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("rv-heads-back")) {
      world.signIn(core, "alice");
      OrgLogs logs = core.bean(OrgLogs.class);
      String org = world.org;
      OrgState mine = logs.sync(org).state();
      world.silent = true;

      // An admin appends an entry on another computer; the service shows this computer its log only up to the head
      // it holds.
      world.logs.withheld.put(org, mine.seq());
      world.logs.append(org, world.logs.sign(org, Op.TEAM_CREATE, OrgLogsIT.team("tm_" + "w".repeat(22),
          "Withheld"), OrgSigner.of(world.rootKey)));
      OrgState newer = world.logs.state(org);
      // A teammate's computer shows that newer head with the service's checkpoint, signed a minute from now; when
      // this computer reads the log because of it, the service signs this computer's old head as its head, later.
      Instant later = Instant.now().truncatedTo(ChronoUnit.SECONDS).plusSeconds(60);
      String peers = sign(world, org, newer.seq(), newer.head(), later);
      world.logs.checkpointTime = later.plusSeconds(60);
      assertThat(OrgCheckpoint.withheld(verified(world, peers),
          verified(world, sign(world, org, mine.seq(), mine.head(), later.plusSeconds(60)))))
          .as("the two statements of the service prove withheld entries").isTrue();

      OrgLogs.Met met = logs.meet(org, new Gsp.Head(org, newer.seq(), newer.head(), peers));

      assertThat(met)
          .as("what the head exchange made of it (the checkpoint kept: %s; fresh within 24 hours: %s; problem: %s)",
              logs.followed(org).orElseThrow().checkpointAt(), logs.fresh(org, Duration.ofHours(24)),
              logs.followed(org).orElseThrow().problem())
          .isEqualTo(OrgLogs.Met.FORK);
    }
  }

  /**
   * Finding: within one reading, a page that stops before the head carries the head's checkpoint (a later
   * position); when the next page then comes with a checkpoint of an earlier position signed after it, the two
   * prove withheld entries (spec §5.6). The core drops the first, takes the second as the newest, and trusts the
   * shorter history as fresh.
   */
  @Test
  void aReadingThatIsShownALaterHeadAndThenAnEarlierOneKeepsTheProof() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("rv-pages-back")) {
      world.signIn(core, "alice");
      OrgLogs logs = core.bean(OrgLogs.class);
      String org = world.org;
      OrgState mine = logs.sync(org).state();
      world.silent = true;
      world.logs.append(org, world.logs.sign(org, Op.TEAM_CREATE, OrgLogsIT.team("tm_" + "a".repeat(22), "A"),
          OrgSigner.of(world.rootKey)));
      world.logs.append(org, world.logs.sign(org, Op.TEAM_CREATE, OrgLogsIT.team("tm_" + "b".repeat(22), "B"),
          OrgSigner.of(world.rootKey)));
      List<OrgEntry> all = world.logs.org(org).entries;
      OrgEntry next = all.get((int) mine.seq() + 1);
      OrgEntry head = all.getLast();
      Instant now = Instant.now().truncatedTo(ChronoUnit.SECONDS);
      String ofHead = sign(world, org, head.seq(), head.hash(), now.plusSeconds(60));
      String ofNext = sign(world, org, next.seq(), next.hash(), now.plusSeconds(120));
      assertThat(OrgCheckpoint.withheld(verified(world, ofHead), verified(world, ofNext))).isTrue();

      // The first page brings one entry and the head's checkpoint; the next one nothing and a checkpoint of the
      // entry the first page brought, signed later.
      ReviewServiceTap tap = new ReviewServiceTap(world);
      tap.on(r -> {
        if (ReviewServiceTap.is(r, "GET", "/v1/orgs/" + org + "/log?after=" + mine.seq())) {
          return page(List.of(next), ofHead, head.seq(), head.hash());
        }
        if (ReviewServiceTap.is(r, "GET", "/v1/orgs/" + org + "/log?after=" + next.seq())) {
          return page(List.of(), ofNext, next.seq(), next.hash());
        }
        return null;
      });

      OrgLogs.Followed after = logs.sync(org);

      assertThat(after.problem())
          .as("this computer was shown the head at %d, then the head at %d signed later; it now holds %d and "
              + "counts as fresh: %s", head.seq(), next.seq(), after.state().seq(),
              logs.fresh(org, Duration.ofHours(24)))
          .isEqualTo("fork");
    }
  }

  /**
   * Finding: the freshness rule (spec §9.3) takes a checkpoint's own time as given. A checkpoint dated after this
   * computer's clock keeps the log "verified within 24 hours" for as long as that date says, however long this
   * computer then goes without a reading.
   */
  @Test
  void aCheckpointDatedAfterThisComputersClockKeepsNoLogFreshPastTheRule() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("rv-future")) {
      world.signIn(core, "alice");
      OrgLogs logs = core.bean(OrgLogs.class);
      String org = world.org;
      world.silent = true;
      // The service dates the checkpoint of its next head a month ahead.
      world.logs.checkpointTime = Instant.now().plus(Duration.ofDays(30));
      world.logs.append(org, world.logs.sign(org, Op.TEAM_CREATE, OrgLogsIT.team("tm_" + "f".repeat(22), "F"),
          OrgSigner.of(world.rootKey)));
      logs.sync(org);
      world.logs.checkpointTime = null;
      Instant stated = logs.followed(org).orElseThrow().checkpointAt();

      // Two days pass on this computer without any reading of the log.
      Object target = AopTestUtils.getTargetObject(logs);
      ReflectionTestUtils.setField(target, "clock", Clock.offset(Clock.systemUTC(), Duration.ofDays(2)));

      assertThat(logs.fresh(org, Duration.ofHours(24)))
          .as("a log this computer last read two days ago, whose checkpoint the service dated %s", stated)
          .isFalse();
    }
  }

  /**
   * Finding: an append's answer is stored and returned as this computer's own operation without checking that the
   * entry carries it. A service that drops a {@code member.remove} and answers with another valid entry makes
   * {@code removeMember} return as done while the verified history still names the member.
   */
  @Test
  void aRemovalTheServiceAnsweredWithAnotherEntryIsNotReportedDone() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("rv-append-other")) {
      world.signIn(core, "alice");
      world.silent = true;
      OrgLogs logs = core.bean(OrgLogs.class);
      String org = world.org;
      DeviceKey mallory = DeviceKey.generate(world.random);
      world.enroll(mallory, "mallory");
      logs.sync(org);
      assertThat(logs.trusted(org).orElseThrow().member("test:mallory")).isTrue();

      // Another admin's operation the service held back, valid now. It takes it in place of Alice's.
      List<String> held = world.logs.sign(org, Op.TEAM_CREATE, OrgLogsIT.team("tm_" + "h".repeat(22), "Held"),
          OrgSigner.of(world.rootKey));
      ReviewServiceTap tap = new ReviewServiceTap(world);
      tap.on(r -> ReviewServiceTap.is(r, "POST", "/v1/orgs/" + org + "/log")
          ? appended(world, org, world.logs.append(org, held)) : null);

      boolean reported;
      try {
        core.bean(Organizations.class).removeMember(org, Organizations.memberId("test:mallory"));
        reported = true;
      } catch (ProblemException e) {
        reported = false;
      }
      boolean stillMember = logs.trusted(org).orElseThrow().member("test:mallory");

      assertThat(reported && stillMember)
          .as("removeMember returned as done: %s; this computer's verified history still names Mallory: %s; its "
              + "newest entry is %s", reported, stillMember, OrgOperation.parse(logs.entries(org).getLast().op()
                  .getFirst()).op().op().wire())
          .isFalse();
    }
  }

  /**
   * Finding: the late-entry alarm (spec §7.2 rule 4) is raised only for entries a reading brings; an entry first seen
   * in an append's answer skips it. Here the service holds an admin's operation past its end, then answers this
   * computer's next append with it, dated within its validity.
   */
  @Test
  void anEntryFirstSeenInAnAppendsAnswerLongAfterItsOperationEndedRaisesTheAlarm() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("rv-append-late")) {
      world.signIn(core, "alice");
      world.silent = true;
      String device = core.bean(Teams.class).status().device().id();
      OrgLogs logs = core.bean(OrgLogs.class);

      // An organization whose history was written two days ago; Alice is its admin and this computer follows it.
      Instant then = Instant.now().minus(Duration.ofDays(2)).truncatedTo(ChronoUnit.SECONDS);
      world.logs.time = then;
      String old = world.logs.found(world.rootKey, "root", "Old");
      world.logs.admit(old, OrgSigner.of(world.rootKey), "alice", device);
      world.logs.makeAdmin(old, OrgSigner.of(world.rootKey), "alice", device);
      logs.follow(old, world.logs.org(old).entries.getFirst().hash());
      logs.sync(old);
      assertThat(logs.followed(old).orElseThrow().problem()).isNull();

      // An admin's operation signed a minute after that head: it ended a day ago, and the service kept it.
      world.logs.time = then.plusSeconds(60);
      List<String> held = world.logs.sign(old, Op.TEAM_CREATE, OrgLogsIT.team("tm_" + "l".repeat(22), "Late"),
          OrgSigner.of(world.rootKey));
      Instant ended = Instant.ofEpochSecond(OrgOperation.parse(held.getFirst()).op().exp());
      world.logs.time = then.plusSeconds(120);
      ReviewServiceTap tap = new ReviewServiceTap(world);
      tap.on(r -> ReviewServiceTap.is(r, "POST", "/v1/orgs/" + old + "/log")
          ? appended(world, old, world.logs.append(old, held)) : null);

      try {
        logs.append(old, Op.TEAM_CREATE, OrgLogsIT.team("tm_" + "p".repeat(22), "Platform"));
      } catch (RuntimeException e) {
        // What the core says to the person is not what this test is about.
      }

      OrgLogs.Followed now = logs.followed(old).orElseThrow();
      assertThat(now.problem())
          .as("this computer, synced a moment ago, now holds the teams %s; the held operation ended at %s",
              now.state().teams().keySet(), ended)
          .isEqualTo("late");
    }
  }

  /**
   * Finding: a page whose first entry is the one this computer holds already (the service repeats it) is marked a
   * fork, for good. Spec §3: a fork is two different entries for one position; the proof kept here holds two
   * checkpoints of one head and one hash, and the mark stays when the service answers properly again.
   */
  @Test
  void aPageThatRepeatsTheLastEntryIsNoFork() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("rv-repeat")) {
      world.signIn(core, "alice");
      world.silent = true;
      OrgLogs logs = core.bean(OrgLogs.class);
      String org = world.org;
      OrgState mine = logs.sync(org).state();
      OrgEntry last = world.logs.org(org).entries.get((int) mine.seq());

      ReviewServiceTap tap = new ReviewServiceTap(world);
      tap.on(r -> ReviewServiceTap.is(r, "GET", "/v1/orgs/" + org + "/log?after=" + mine.seq())
          ? page(List.of(last), world.logs.checkpoint(org, last.seq(), last.hash()), last.seq(), last.hash())
          : null);
      String repeated = logs.sync(org).problem();
      tap.clear();
      String afterwards = logs.sync(org).problem();
      // What the kept proof shows: this computer's checkpoint and the service's, of one position and one hash.
      Boolean proves = logs.proof(org).map(p -> {
        tools.jackson.databind.JsonNode proof = TestCore.json(p);
        return OrgCheckpoint.fork(verified(world, proof.get("ours").stringValue()),
            verified(world, proof.get("theirs").stringValue()));
      }).orElse(null);

      assertThat(repeated)
          .as("the service sent entry %d, which this computer holds, once more; the two checkpoints kept as proof "
              + "prove a fork: %s; a reading of the very same log afterwards says %s", last.seq(), proves,
              afterwards)
          .isNull();
    }
  }

  /**
   * Finding: following an organization pins the genesis the page sends, and a reading never checks that the
   * organization's id is the one that genesis derives (spec §5.5). A page that sends another organization's genesis,
   * with a service that serves that log under this id, makes this computer trust another organization's state
   * under the id of the one it follows.
   */
  @Test
  void anOrganizationIsFollowedOnlyWithAGenesisItsIdComesFrom() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("rv-follow-other")) {
      world.joinOnSignIn = false;
      world.signIn(core, "alice");
      OrgLogs logs = core.bean(OrgLogs.class);
      String org = world.org;
      DeviceKey olga = DeviceKey.generate(world.random);
      world.enroll(olga, "olga");
      String shadow = world.logs.found(olga, "olga", "Shadow");
      List<OrgEntry> theirs = world.logs.org(shadow).entries;
      OrgEntry last = theirs.getLast();

      // The service answers this organization's log route with the other organization's log, page by page, and
      // signs its checkpoints of that head under this organization's id.
      ReviewServiceTap tap = new ReviewServiceTap(world);
      String route = "/v1/orgs/" + org + "/log?after=";
      tap.on(r -> {
        if (!r.getMethod().equals("GET") || !r.getTarget().startsWith(route)) {
          return null;
        }
        long after = Long.parseLong(r.getTarget().substring(route.length()));
        return page(theirs.stream().filter(e -> e.seq() > after).toList(), world.logs.checkpoint(org, last.seq(),
            last.hash()), last.seq(), last.hash());
      });

      // As POST /api/orgs/{org}/follow {genesis} from the page.
      try {
        core.bean(Organizations.class).follow(org, theirs.getFirst().hash());
      } catch (ProblemException refused) {
        // Refusing a genesis this organization's id isn't derived from is what the rules ask.
      }

      assertThat(logs.trusted(org).map(OrgState::id).orElse(org))
          .as("the organization whose state this computer trusts under %s (named %s)", org,
              logs.trusted(org).map(OrgState::name).orElse(null))
          .isEqualTo(org);
    }
  }
}
