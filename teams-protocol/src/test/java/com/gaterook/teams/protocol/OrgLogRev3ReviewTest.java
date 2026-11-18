package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_INVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_REMOVE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_UPDATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ROOT_CHANGE;
import static com.gaterook.teams.protocol.OrgOperation.Op.SOURCE_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.SOURCE_REMOVE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_CREATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_DELETE;
import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * Review of the third revision of the organization log's replay (docs/teams-organization-key.md as revised on
 * 2026-11-18, commit ed1fd34e). Each test states the rule that should hold; every one fails on the reviewed revision,
 * and its assertion message says what happens instead.
 */
class OrgLogRev3ReviewTest {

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

  /** Whether the entry the service would append now applies, and the rule it breaks when it doesn't. */
  private static String outcome(OrgWorld world, List<String> jws) {
    try {
      OrgLog.apply(world.state, world.next(jws));
      return "applied";
    } catch (OrgLog.Refused refused) {
      return refused.rule().wire();
    }
  }

  /** Appends the entry when it applies, as the service does; a refusal leaves the log as it was. */
  private static String appendIfItApplies(OrgWorld world, List<String> jws) {
    String outcome = outcome(world, jws);
    if ("applied".equals(outcome)) {
      world.append(jws);
    }
    return outcome;
  }

  // --- §7.2 item 6: nothing signed before a removal undoes it ------------------------------------------------------

  /**
   * A removal closes the open invitations of the member's address (§6, member.remove), and nothing signed before a
   * removal undoes it (§7.2 item 6, §7.3). An invitation that an admin's computer signed before the removal, and that
   * the service appends after it, opens an invitation of that very address again, and an admin's computer completes
   * an accepted invitation without asking (§9.5): the removed member is back, with no admin deciding so after the
   * removal. The base rule looks only at what is given to an account, and an invitation is given to an address.
   */
  @Test
  void anInvitationSignedBeforeARemovalDoesntBringTheRemovedMemberBack() {
    // Alex's computer invites Priya at the head it verified, the genesis. The operation reaches the log later.
    List<String> invitation = w.op(MEMBER_INVITE, w.invite(priya.address(), false, null, Duration.ofDays(7)),
        alex.signer());
    long signedAt = w.state.seq();
    // Meanwhile Priya joins by a join request, and an admin removes her an hour later.
    w.later(Duration.ofMinutes(5));
    w.append(w.op(MEMBER_ADD, w.add(priya, "request", "jr_0123456789ab", false), alex.signer()));
    w.later(Duration.ofHours(1));
    w.append(w.op(MEMBER_REMOVE, w.remove(priya, "removed"), alex.signer()));
    long removedAt = w.state.seq();
    assertThat(w.state.member(priya.key())).isFalse();
    assertThat(w.state.invitations()).isEmpty();

    // Two hours later, inside the invitation's day of validity, the service appends it.
    w.later(Duration.ofHours(2));
    String reopened = appendIfItApplies(w, invitation);
    // Priya accepts, and Alex's computer completes the invitation, as it does for every accepted one (§9.5).
    w.later(Duration.ofMinutes(1));
    String completed = appendIfItApplies(w, w.op(MEMBER_ADD, w.add(priya, "invite", OrgWorld.opId(invitation),
        false), alex.signer()));

    assertThat(w.state.member(priya.key()))
        .as("Priya is a member again: removed by an admin at position %d; the invitation Alex's computer signed at "
            + "position %d was appended after the removal (%s) and completed (%s)", removedAt, signedAt, reopened,
            completed)
        .isFalse();
  }

  /**
   * The same principle for a team's administration. Taking the role "admin" of a team from a member (team.add with
   * "member", the only way to do it) is not recorded as something taken, so a promotion signed before the demotion
   * and appended after it makes the member the team's admin again. Here a second admin's computer promoted Priya at
   * the same head as Alex, and its operation reached the log after Alex had demoted her.
   */
  @Test
  void aTeamAdminsDemotionIsNotUndoneByAPromotionSignedBeforeIt() {
    OrgWorld.Person carol = w.person("carol", "acme.com");
    w.admit(alex, priya);
    w.admit(alex, carol);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(carol.rootEntry(0)), List.of(), 1), alex.signer()));
    String team = "tm_platform_01";
    w.append(w.op(TEAM_CREATE, w.team(team, "Platform"), alex.signer()));
    w.append(w.op(TEAM_ADD, w.teamMember(team, priya, "member"), alex.signer()));

    List<String> byAlex = w.op(TEAM_ADD, w.teamMember(team, priya, "admin"), alex.signer());
    List<String> byCarol = w.op(TEAM_ADD, w.teamMember(team, priya, "admin"), carol.signer());
    long signedAt = w.state.seq();
    w.append(byAlex);
    w.later(Duration.ofHours(1));
    w.append(w.op(TEAM_ADD, w.teamMember(team, priya, "member"), alex.signer()));
    long demotedAt = w.state.seq();
    assertThat(w.state.teamRole(team, priya.key())).isEqualTo("member");

    w.later(Duration.ofHours(1));
    String kept = appendIfItApplies(w, byCarol);

    assertThat(w.state.teamRole(team, priya.key()))
        .as("Priya's role in the team after Alex demoted her at position %d and Carol's promotion, signed at "
            + "position %d, was appended after it (%s)", demotedAt, signedAt, kept)
        .isEqualTo("member");
  }

  /**
   * And for a company's sources, which decide who is internal and whom a host may admit: an admin unbinds a domain,
   * and a binding of it signed before the unbinding, appended after it, binds it again.
   */
  @Test
  void anUnboundSourceIsNotBoundAgainByABindingSignedBeforeTheUnbinding() {
    OrgWorld.Person bea = w.person("bea", "beta.example");
    ObjectNode external = w.fields();
    external.put("allowExternal", true);
    w.append(w.op(ORG_UPDATE, external, alex.signer()));
    w.admit(alex, bea, true);
    w.append(w.op(ROOT_CHANGE, w.rootChange(List.of(bea.rootEntry(0)), List.of(), 1), alex.signer()));

    // Bea's computer binds her domain; it signs the binding twice at one head (the first answer was lost).
    List<String> first = w.op(SOURCE_ADD, source("beta.example"), bea.signer());
    List<String> retried = w.op(SOURCE_ADD, source("beta.example"), bea.signer());
    long signedAt = w.state.seq();
    w.append(first);
    w.later(Duration.ofHours(1));
    w.append(w.op(SOURCE_REMOVE, source("beta.example"), alex.signer()));
    long unboundAt = w.state.seq();
    assertThat(w.state.sources()).containsExactly(new OrgState.Source("google", "acme.com"));

    w.later(Duration.ofHours(1));
    String kept = appendIfItApplies(w, retried);

    assertThat(w.state.sources())
        .as("the company's sources after Alex unbound beta.example at position %d and a binding of it signed at "
            + "position %d was appended after that (%s)", unboundAt, signedAt, kept)
        .containsExactly(new OrgState.Source("google", "acme.com"));
  }

  private ObjectNode source(String domain) {
    ObjectNode f = w.fields();
    f.put("provider", "google");
    f.put("domain", domain);
    return f;
  }

  // --- What a long log costs ---------------------------------------------------------------------------------------

  /**
   * Replaying a log must stay proportional to its length (the revision's "a long log replays in time proportional to
   * its length", and the reviewers' {@code OrgLogReviewReplayTimeTest}, which measures only renames). Applying an
   * entry copies the whole state twice ({@code toBuilder}, then {@code build}), and part of the state never shrinks:
   * the ids of every team ever made ({@code teamIds}). This log is the reviewers' log with one change: the admin makes
   * a team and deletes it, a minute apart, instead of renaming the organization, for 22 days (60 operations an hour,
   * a fifth of what one account may append). {@code review.entries} sets its length (32,000 by default).
   */
  @Test
  void applyingAnEntryCostsTheSameLateInALogWhoseTeamsComeAndGo() {
    int n = Integer.getInteger("review.entries", 32_000);
    OrgWorld world = OrgWorld.seeded(42);
    OrgWorld.Person admin = world.person("alex", "acme.com");
    Instant start = Instant.parse("2026-11-18T12:00:00Z");
    List<String> genesis = world.genesis(admin, "company", null);
    OrgEntry head = OrgEntry.next(null, start, genesis);
    String org = OrgIds.orgId(OrgOperation.parse(genesis.getFirst()).op().bytes());
    List<OrgEntry> entries = new ArrayList<>(n + 1);
    entries.add(head);
    OrgSigner signer = admin.signer();
    for (int i = 1; i <= n; i++) {
      Instant at = start.plus(Duration.ofMinutes(i));
      String team = String.format(Locale.ROOT, "tm_%022d", (i + 1) / 2);
      ObjectNode f = TeamsJson.object();
      f.put("team", team);
      OrgOperation.Op op = (i & 1) == 1 ? TEAM_CREATE : TEAM_DELETE;
      if (op == TEAM_CREATE) {
        f.put("name", "Team " + i);
      }
      ObjectNode payload = OrgOperation.payload(op, org, i - 1, at, f, world.random);
      head = OrgEntry.next(head, at, List.of(OrgOperation.sign(signer, payload)));
      entries.add(head);
    }

    // What a replay can't avoid: reading every operation and verifying its signature.
    long t0 = System.nanoTime();
    for (OrgEntry e : entries) {
      OrgOperation.Signed s = OrgOperation.parse(e.op().getFirst());
      assertThat(s.verifies(admin.device().publicKey())).isTrue();
    }
    long verified = System.nanoTime() - t0;

    OrgLog.replay(entries.subList(0, Math.min(entries.size(), 2_000)));
    int part = n / 8;
    long[] parts = new long[8];
    OrgState state = null;
    long total = 0;
    for (int i = 0; i < 8; i++) {
      List<OrgEntry> slice = entries.subList(i == 0 ? 0 : i * part + 1, i == 7 ? entries.size() : (i + 1) * part + 1);
      t0 = System.nanoTime();
      OrgLog.Result result = OrgLog.extend(state, slice);
      parts[i] = System.nanoTime() - t0;
      total += parts[i];
      assertThat(result.valid()).as("%s", result.refusal()).isTrue();
      state = result.state();
    }

    StringBuilder report = new StringBuilder();
    report.append(String.format(Locale.ROOT, "a log of %,d team.create and team.delete by one admin:%n", n));
    report.append(String.format(Locale.ROOT, "  parsing and verifying alone    %8.2f s  (%.0f microseconds an entry)%n",
        verified / 1e9, verified / 1e3 / entries.size()));
    report.append(String.format(Locale.ROOT, "  replaying it                   %8.2f s  (%.0f microseconds an entry)%n",
        total / 1e9, total / 1e3 / entries.size()));
    for (int i = 0; i < 8; i++) {
      report.append(String.format(Locale.ROOT, "    entries %,7d to %,7d    %8.2f s  (%.0f microseconds an entry)%n",
          i * part, i == 7 ? n : (i + 1) * part, parts[i] / 1e9, parts[i] / 1e3 / part));
    }
    report.append(String.format(Locale.ROOT, "  team ids the state keeps       %,d%n",
        state.toJson().get("teamIds").size()));
    System.out.println(report);

    double verifying = (double) verified / entries.size();
    double early = Math.max(parts[0] / (double) part - verifying, 1_000);
    double late = parts[7] / (double) part - verifying;
    System.out.println(String.format(Locale.ROOT,
        "  applying beyond verifying      %.0f microseconds an entry in the first eighth, %.0f in the last%n",
        early / 1e3, late / 1e3));
    assertThat(late / early)
        .as("what applying an entry costs beyond verifying it, in the last eighth of a log of %,d entries whose "
            + "teams come and go, as a multiple of the first eighth (%.0f and %.0f microseconds)", n, late / 1e3,
            early / 1e3)
        .isLessThan(3.0);
  }
}
