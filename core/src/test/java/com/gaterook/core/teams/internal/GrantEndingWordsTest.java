package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import java.time.Instant;
import org.junit.jupiter.api.Test;

/**
 * What a teammate's agent reads when it calls a tool of a share that ended here: what ended and who ended it, in the
 * words the Teams page gives each reason.
 */
class GrantEndingWordsTest {

  private static TeamGrantEntity ended(String reason, String email, String name) {
    TeamGrantEntity g = new TeamGrantEntity("gr_test", "sh_test", "recipient", "remote", "org_test", "dev",
        "Stage analytics", "acct_alice", "device_alice", name, email, false, "rq_test", "approval", null, 1,
        Instant.parse("2030-01-01T00:00:00Z"), Instant.parse("2026-01-01T00:00:00Z"));
    g.revoked(Instant.parse("2026-02-01T00:00:00Z"), reason);
    return g;
  }

  @Test
  void eachEndingSaysWhatEndedAndWhoEndedIt() {
    String alice = "alice@example.com";
    assertThat(ReceivedGrants.ending(ended("source-revoked", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended: alice@example.com stopped sharing it with you");
    assertThat(ReceivedGrants.ending(ended("expired", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended: the time alice@example.com shared it for ran out");
    assertThat(ReceivedGrants.ending(ended("removed-here", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended: it was removed in GateRook on this computer");
    assertThat(ReceivedGrants.ending(ended("device-removed", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended: alice@example.com removed the computer it was shared from");
    assertThat(ReceivedGrants.ending(ended("this-device-removed", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended: this computer was removed from GateRook Teams");
    assertThat(ReceivedGrants.ending(ended("another-account", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended: another account signed in to GateRook Teams on this computer");
    assertThat(ReceivedGrants.ending(ended("lease-lapsed", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended: alice@example.com's GateRook didn't renew its lease in time");
    assertThat(ReceivedGrants.ending(ended("something-new", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended: alice@example.com no longer shares it with you");
  }

  @Test
  void theAddressTheIdentityProviderVouchedForNamesThePersonBeforeTheirName() {
    assertThat(ReceivedGrants.ending(ended("source-revoked", null, "Alice")))
        .isEqualTo("“Stage analytics” ended: Alice stopped sharing it with you");
    assertThat(ReceivedGrants.ending(ended("source-revoked", null, null)))
        .isEqualTo("“Stage analytics” ended: the person who shared it stopped sharing it with you");
  }
}
