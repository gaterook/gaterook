package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.teams.protocol.OrgOperation.Op;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * Review of what a long log costs (docs/teams.md §11): replaying a log must stay proportional to its length, since
 * every GateRook that joins an organization replays it from its genesis. The log here is the cheapest an organization
 * can have: one admin renaming the organization, so the state stays as small as it can be and only the set of applied
 * operation ids grows.
 *
 * <p>{@code review.entries} is the length of the log (16,000 by default; the review measured 100,000). The test prints
 * the times it measured, and fails when applying an entry late in the log costs several times what it costs early.
 */
class OrgLogReviewReplayTimeTest {

  private static final Instant START = Instant.parse("2026-11-18T12:00:00Z");

  /** A log of {@code n} entries after the genesis, each a rename by the one admin a minute after the last. */
  private static List<OrgEntry> renames(OrgWorld w, OrgWorld.Person admin, int n) {
    List<String> genesis = w.genesis(admin, "company", null);
    OrgEntry head = OrgEntry.next(null, START, genesis);
    String org = OrgIds.orgId(OrgOperation.parse(genesis.getFirst()).op().bytes());
    List<OrgEntry> entries = new ArrayList<>(n + 1);
    entries.add(head);
    OrgSigner signer = admin.signer();
    for (int i = 1; i <= n; i++) {
      Instant at = START.plus(Duration.ofMinutes(i));
      ObjectNode f = TeamsJson.object();
      f.put("name", (i & 1) == 0 ? "Acme" : "Acme Corp");
      ObjectNode payload = OrgOperation.payload(Op.ORG_UPDATE, org, i - 1, at, f, w.random);
      head = OrgEntry.next(head, at, List.of(OrgOperation.sign(signer, payload)));
      entries.add(head);
    }
    return entries;
  }

  private static double seconds(long nanos) {
    return nanos / 1e9;
  }

  @Test
  void applyingAnEntryCostsTheSameLateInALogAsEarly() {
    int n = Integer.getInteger("review.entries", 16_000);
    OrgWorld w = OrgWorld.seeded(42);
    OrgWorld.Person admin = w.person("alex", "acme.com");
    long t0 = System.nanoTime();
    List<OrgEntry> entries = renames(w, admin, n);
    long built = System.nanoTime() - t0;

    // What a replay can't avoid: reading every operation and verifying its signature.
    t0 = System.nanoTime();
    for (OrgEntry e : entries) {
      OrgOperation.Signed s = OrgOperation.parse(e.op().getFirst());
      assertThat(s.verifies(admin.device().publicKey())).isTrue();
    }
    long verified = System.nanoTime() - t0;

    // Warm up, then replay in eight equal parts and time each part.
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
      assertThat(result.valid()).isTrue();
      state = result.state();
    }
    t0 = System.nanoTime();
    int json = Jcs.bytes(state.toJson()).length;
    long written = System.nanoTime() - t0;

    StringBuilder report = new StringBuilder();
    report.append(String.format(Locale.ROOT, "a log of %,d renames by one admin:%n", n));
    report.append(String.format(Locale.ROOT, "  signing and chaining it        %8.2f s%n", seconds(built)));
    report.append(String.format(Locale.ROOT, "  parsing and verifying alone    %8.2f s  (%.0f microseconds an entry)%n",
        seconds(verified), verified / 1e3 / entries.size()));
    report.append(String.format(Locale.ROOT, "  replaying it                   %8.2f s  (%.0f microseconds an entry)%n",
        seconds(total), total / 1e3 / entries.size()));
    for (int i = 0; i < 8; i++) {
      report.append(String.format(Locale.ROOT, "    entries %,7d to %,7d    %8.2f s  (%.0f microseconds an entry)%n",
          i * part, i == 7 ? n : (i + 1) * part, seconds(parts[i]), parts[i] / 1e3 / part));
    }
    report.append(String.format(Locale.ROOT, "  the state as canonical JSON    %,d bytes, written in %.1f ms%n", json,
        written / 1e6));
    System.out.println(report);

    // What applying an entry costs beyond reading and verifying it: the part that should not depend on the log.
    double verifying = (double) verified / entries.size();
    double early = Math.max(parts[0] / (double) part - verifying, 1_000);
    double late = parts[7] / (double) part - verifying;
    System.out.println(String.format(Locale.ROOT,
        "  applying beyond verifying      %.0f microseconds an entry in the first eighth, %.0f in the last%n",
        early / 1e3, late / 1e3));
    assertThat(late / early)
        .as("what applying an entry costs beyond verifying it, in the last eighth of a log of %,d entries, as a "
            + "multiple of the first eighth", n)
        .isLessThan(3.0);
  }
}
