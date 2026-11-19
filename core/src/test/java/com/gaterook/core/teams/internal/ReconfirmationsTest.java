package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Optional;
import org.junit.jupiter.api.Test;

/** How a host judges a counterpart's latest confirmation (docs/teams.md §4). */
class ReconfirmationsTest {

  private static final Instant NOW = Instant.parse("2026-11-18T12:00:00Z");

  @Test
  void aDeviceIsHeldToThePeriodOfEachOfItsGrantsWhicheverIsCheckedFirst() {
    for (boolean prodFirst : new boolean[] {false, true}) {
      TeamPins pins = mock(TeamPins.class);
      when(pins.confirmedAt("dev_bob", "test:bob", "bob@acme.test")).thenReturn(Optional.of(NOW.minus(Duration.ofDays(10))));
      Reconfirmations r = reconfirmations(signedOut(), pins);
      try {
        TeamGrantEntity stage = grant("gr_stage", "stage");
        TeamGrantEntity prod = grant("gr_prod", "prod");
        if (prodFirst) {
          assertThat(r.current(prod, false)).as("prod: 7 days").isFalse();
          assertThat(r.current(stage, false)).as("stage: 30 days").isTrue();
        } else {
          assertThat(r.current(stage, false)).as("stage: 30 days").isTrue();
          assertThat(r.current(prod, false)).as("prod: 7 days").isFalse();
        }
      } finally {
        r.destroy();
      }
    }
  }

  @Test
  void twoAddressesOnTheSameDeviceKeepSeparateDeadlines() {
    TeamPins pins = mock(TeamPins.class);
    when(pins.confirmedAt("dev_bob", "test:bob", "old@acme.test")).thenReturn(Optional.of(NOW.minus(Duration.ofDays(30))));
    when(pins.confirmedAt("dev_bob", "test:bob", "new@acme.test")).thenReturn(Optional.of(NOW));
    Reconfirmations r = reconfirmations(signedOut(), pins);
    try {
      TeamGrantEntity old = grant("gr_old", "dev", "old@acme.test");
      TeamGrantEntity current = grant("gr_new", "dev", "new@acme.test");
      assertThat(r.current(current, false)).isTrue();
      assertThat(r.current(old, false)).isFalse();
      assertThat(r.current(current, false)).isTrue();
    } finally {
      r.destroy();
    }
  }

  @Test
  void anUnsignedResponseCannotOverrideTheVerifiedPolicy() {
    TeamAccounts accounts = mock(TeamAccounts.class);
    when(accounts.active()).thenReturn(true);
    when(accounts.call(eq("GET"), eq("/v1/orgs/og_acme/policy"), any())).thenReturn(com.gaterook.teams.protocol
        .TeamsJson.MAPPER.readTree("{\"reconfirm\":{\"days\":{\"dev\":90,\"stage\":2,\"prod\":7}}}"));
    Reconfirmations r = reconfirmations(accounts, mock(TeamPins.class));
    try {
      assertThat(r.days("og_acme", null, "dev")).as("90 asks less often than 30").isEqualTo(30);
      assertThat(r.days("og_acme", null, "stage")).isEqualTo(30);
    } finally {
      r.destroy();
    }
  }

  @Test
  void whatTheTeamServiceSaysOfAnotherDeviceMovesNoPin() {
    TeamAccounts accounts = mock(TeamAccounts.class);
    when(accounts.active()).thenReturn(true);
    TeamPins pins = mock(TeamPins.class);
    when(pins.confirmedAt("dev_bob", "test:bob", "bob@acme.test")).thenReturn(Optional.of(NOW.minus(Duration.ofDays(40))));
    // The pin of the device is gone (removed, say): what the service holds of it is never read, let alone pinned.
    when(pins.key("dev_bob")).thenReturn(Optional.empty());
    when(accounts.call(eq("GET"), eq("/v1/devices/dev_bob/certificates"), any())).thenReturn(com.gaterook.teams
        .protocol.TeamsJson.MAPPER.readTree("{\"enroll\":{\"idToken\":\"x\"},\"reconfirm\":null}"));
    Reconfirmations r = reconfirmations(accounts, pins);
    try {
      assertThat(r.atSessionStart(grant("gr_stage", "stage"))).isFalse();
      verify(pins, never()).verify(any(), any());
      verify(pins, never()).moveOn(any(), any(), anyString(), any());
    } finally {
      r.destroy();
    }
  }

  private static TeamAccounts signedOut() {
    TeamAccounts accounts = mock(TeamAccounts.class);
    when(accounts.active()).thenReturn(false);
    when(accounts.call(anyString(), anyString(), any())).thenThrow(new IllegalStateException("Signed out"));
    return accounts;
  }

  private static Reconfirmations reconfirmations(TeamAccounts accounts, TeamPins pins) {
    OrgLogs logs = mock(OrgLogs.class);
    var policy = java.util.Map.<String, tools.jackson.databind.JsonNode>of(
        "reconfirm.days.prod", com.gaterook.teams.protocol.TeamsJson.MAPPER.valueToTree(7),
        "reconfirm.days.stage", com.gaterook.teams.protocol.TeamsJson.MAPPER.valueToTree(30),
        "reconfirm.days.dev", com.gaterook.teams.protocol.TeamsJson.MAPPER.valueToTree(30));
    when(logs.policy("og_acme", null)).thenReturn(policy);
    when(logs.policy(any(TeamGrantEntity.class))).thenReturn(policy);
    return new Reconfirmations(accounts, pins, mock(ShareStore.class), mock(ReceivedStore.class),
        mock(ReceivedGrants.class), mock(RemoteSessions.class), Clock.fixed(NOW, ZoneOffset.UTC), logs);
  }

  private static TeamGrantEntity grant(String id, String env) {
    return grant(id, env, "bob@acme.test");
  }

  private static TeamGrantEntity grant(String id, String env, String address) {
    return new TeamGrantEntity(id, "sh_share", "source", "remote", "og_acme", env, "Analytics", "test:bob", "dev_bob",
        "Bob", address, false, "req_" + id, "not-a-statement", null, 1, NOW.plus(Duration.ofDays(30)),
        NOW.minus(Duration.ofDays(40)));
  }
}
