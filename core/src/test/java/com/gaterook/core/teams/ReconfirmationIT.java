package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.teams.internal.Reconfirmations;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.core.teams.internal.TeamPins;
import com.gaterook.core.teams.internal.persistence.TeamPinEntity;
import com.gaterook.core.teams.internal.persistence.TeamPinRepository;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.lang.reflect.Method;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import org.junit.jupiter.api.Test;

/**
 * Reconfirmation (docs/teams.md §4): a host serves a teammate only while their identity provider vouched for them
 * within the policy's period. A teammate whose latest confirmation is older is served nothing, and is told to confirm
 * who they are; once they do, the host reads the new certificate when their next session starts and serves them again.
 */
class ReconfirmationIT {

  @Test
  void aTeammateWhoseConfirmationIsTooOldIsServedNothingUntilTheyConfirmAgain() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("reconfirm-host");
        TestCore bob = world.start("reconfirm-bob"); FakeDesktop hostDesktop = new FakeDesktop(host, air, 'A');
        FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B')) {
      hostDesktop.attached(host);
      bobDesktop.attached(bob);
      // The organization wants a confirmation every day.
      world.signIn(host, "alice");
      world.signIn(bob, "bob");
      TestCore.await(() -> host.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
          "both realtime channels");
      host.bean(Organizations.class).setPolicy(world.org,
          TestCore.json("{\"reconfirm\":{\"days\":{\"dev\":1,\"stage\":1}}}"));
      bob.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      Shares.Share share = TeamFixtures.share(host, "stage-share", "stage-db", "Stage analytics", "bob@acme.test",
          "host");
      String request = TeamFixtures.accept(world, bob, "bob");
      Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);
      ReceivedShares received = bob.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())),
          "the approval to be taken");
      String bobDevice = bob.bean(Teams.class).status().device().id();
      TestCore.await(() -> bob.bean(Teams.class).status().confirmBy() != null, "the date Bob confirms again by");
      assertThat(bob.bean(Teams.class).status().confirmBy()).as("when Bob has to confirm again")
          .isAfter(Instant.now().plus(Duration.ofHours(23))).isBefore(Instant.now().plus(Duration.ofHours(25)));
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      ReceivedShares.Added added = received.use(grant.id(), "my-dev", null);
      assertThat(added.tools()).isPositive();
      assertThat(read(bob).isError()).as("a call while Bob's confirmation is recent").isFalse();

      // Two days pass: what the host holds of Bob is his acceptance of two days ago, and his latest sign-in is no
      // newer. The host serves him nothing, and says why.
      confirmedAt(host, bobDevice, Instant.now().minus(Duration.ofDays(2)));
      world.signInCertificates = false;
      host.bean(Reconfirmations.class).forget(bobDevice);
      PlaygroundService.CallResult refused = read(bob);
      assertThat(refused.isError()).isTrue();
      assertThat(refused.text()).contains("confirm who they are");
      TeamFixtures.emptyEndpoint(bob, "my-other");
      assertThatThrownBy(() -> received.use(grant.id(), "my-other", null))
          .hasMessageContaining("confirm who you are").hasMessageNotContaining("once their GateRook is online");

      // Bob confirms who he is again: the host reads the new certificate when his next session starts.
      Teams.SignIn flow = bob.bean(Teams.class).reconfirm();
      assertThat(world.confirm(bob, "bob", flow).state()).isEqualTo("confirmed");
      TestCore.await(() -> world.reconfirmCertificates.containsKey(bobDevice), "the reconfirmation to be sent");
      PlaygroundService.CallResult served = read(bob);
      assertThat(served.isError()).as(served.text()).isFalse();
      assertThat(host.bean(TeamPins.class).confirmedAt(bobDevice)).get()
          .matches(at -> at.isAfter(Instant.now().minus(Duration.ofMinutes(15))), "the reconfirmation's time");
      assertThat(world.problems).isEmpty();
    }
  }

  private static PlaygroundService.CallResult read(TestCore core) {
    return core.bean(PlaygroundService.class).call("my-dev", "stage_sql_query",
        TeamsJson.object().put("host_connection", "stage-db").put("sql", "select 1"), PlaygroundService.LEGACY);
  }

  /**
   * Sets when the host last verified that the person of {@code device} is who they say, as time passing would: the
   * pin keeps only later times, so the test writes the row the way the host's own store does, MAC included.
   */
  private static void confirmedAt(TestCore core, String device, Instant at) throws Exception {
    TeamPinEntity pin = core.bean(TeamPinRepository.class).findById(device).orElseThrow();
    pin.reconfirmed(pin.certificateHash(), at.truncatedTo(ChronoUnit.SECONDS));
    var evidence = (tools.jackson.databind.node.ObjectNode) TeamsJson.MAPPER.readTree(pin.addressEvidence());
    evidence.put("bob@acme.test", at.getEpochSecond());
    pin.addressEvidence(TeamsJson.MAPPER.writeValueAsString(evidence));
    Method save = TeamPins.class.getDeclaredMethod("save", TeamPinEntity.class);
    save.setAccessible(true);
    save.invoke(core.bean(TeamPins.class), pin);
    assertThat(core.bean(TeamPins.class).confirmedAt(device)).as("the pin still verifies").get()
        .matches(t -> t.isBefore(Instant.now().minus(Duration.ofDays(1))), "a time before yesterday");
  }
}
