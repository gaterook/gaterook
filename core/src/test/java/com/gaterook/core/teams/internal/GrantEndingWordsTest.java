package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import java.time.Instant;
import org.junit.jupiter.api.Test;

/**
 * What a teammate's agent reads when it calls a tool of a share that ended here: what ended and who ended it, in the
 * words of the host's endings ("“Stage analytics” was revoked").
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
        .isEqualTo("“Stage analytics” was revoked by alice@example.com");
    assertThat(ReceivedGrants.ending(ended("expired", alice, "Alice")))
        .isEqualTo("“Stage analytics”, shared by alice@example.com, expired");
    assertThat(ReceivedGrants.ending(ended("removed-here", alice, "Alice")))
        .isEqualTo("“Stage analytics” was removed by the person at this computer");
    assertThat(ReceivedGrants.ending(ended("device-removed", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended because alice@example.com removed the computer it was shared from");
    assertThat(ReceivedGrants.ending(ended("this-device-removed", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended because this computer was removed from GateRook Teams");
    assertThat(ReceivedGrants.ending(ended("another-account", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended because another account signed in to GateRook Teams on this computer");
    assertThat(ReceivedGrants.ending(ended("lease-lapsed", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended because alice@example.com's GateRook didn't renew its lease in time");
    assertThat(ReceivedGrants.ending(ended("something-new", alice, "Alice")))
        .isEqualTo("“Stage analytics” was ended by alice@example.com");
  }

  @Test
  void whatAnOrganizationsHistoryEndsIsSaidAsThat() {
    String alice = "alice@example.com";
    assertThat(ReceivedGrants.ending(ended("org-deleted", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended because the organization it was shared in was deleted");
    assertThat(ReceivedGrants.ending(ended("org-abandoned", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended because the organization it was shared in has no admin left who could "
            + "run it");
    for (String reason : new String[] {"member-removed", "member-left"}) {
      assertThat(ReceivedGrants.ending(ended(reason, alice, "Alice"))).isEqualTo("“Stage analytics” ended because "
          + "the person at this computer is no longer a member of the organization it was shared in");
    }
    assertThat(ReceivedGrants.ending(ended("team-deleted", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended because the team it was shared with was deleted");
    assertThat(ReceivedGrants.ending(ended("computer-removed", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended because this computer was removed from your account");
    for (String reason : new String[] {"team-removed", "team-left"}) {
      assertThat(ReceivedGrants.ending(ended(reason, alice, "Alice"))).isEqualTo("“Stage analytics” ended because "
          + "the person at this computer is no longer in the team it was shared with");
    }
    assertThat(ReceivedGrants.ending(ended("host-ended", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended because this computer is no longer a host of the team it was given for");
    assertThat(ReceivedGrants.ending(ended("account-deleted", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended because alice@example.com deleted their GateRook Teams account");
    assertThat(ReceivedGrants.ending(ended("device-revoked", alice, "Alice")))
        .isEqualTo("“Stage analytics” ended because a computer it needs was removed from GateRook Teams");
  }

  @Test
  void theAddressTheIdentityProviderVouchedForNamesThePersonBeforeTheirName() {
    assertThat(ReceivedGrants.ending(ended("source-revoked", null, "Alice")))
        .isEqualTo("“Stage analytics” was revoked by Alice");
    assertThat(ReceivedGrants.ending(ended("source-revoked", null, null)))
        .isEqualTo("“Stage analytics” was revoked by the person who shared it");
  }
}
