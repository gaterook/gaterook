package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * Review of copies against the organization's verified history (spec §4, §9.3; docs/teams.md §6 "Roles": "A recipient
 * uses what it received only while its source is an admin or a serving host of the share's scope by the recipient's
 * own verified log").
 */
class OrgCopyReviewIT {

  /**
   * Finding: a received copy is used, and its source keeps leasing it, by the lease alone. Once the admins take the
   * source's computer out of the root set, the source is a client by the recipient's own verified history, and the
   * copy it gave still runs on the host's computer.
   */
  @Test
  void aCopyIsUsedOnlyWhileItsSourceIsAnAdmin() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("rv-copy-source");
        TestCore bob = world.start("rv-copy-bob"); FakeDesktop hostDesktop = new FakeDesktop(host, air, 'A');
        FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B')) {
      hostDesktop.attached(host);
      bobDesktop.attached(bob);

      // Alice, an admin, gives Bob, a host of the organization, a copy of her stage endpoint.
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      Shares.Share share = host.bean(Shares.class).create("stage-share", world.org, null, "Stage analytics",
          "copy", List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("stage-db", "sql_query", "READ_ONLY")), null, "confirm", null, null);
      world.signIn(bob, "bob");
      TestCore.await(() -> host.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
          "both realtime channels");
      String request = TeamFixtures.accept(world, bob, "bob");
      TeamFixtures.host(world, host, bob, "bob");
      Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);
      ReceivedShares received = bob.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())
          && "ready".equals(r.state())), "the package to arrive");
      ObjectNode shown = received.copyPreview(grant.id());
      TeamCopy.Added added = received.addCopy(grant.id(), "alice-stage", shown.path("version").asLong(),
          shown.path("hash").asString());
      String connection = added.connections().getFirst();
      PlaygroundService.CallResult before = bob.bean(PlaygroundService.class).call("alice-stage", "sql_query",
          TeamsJson.object().put("connection", connection).put("sql", "select 1"), PlaygroundService.LEGACY);
      assertThat(before.isError()).as(before.text()).isFalse();

      // The admins take Alice's computer out of the root set: by Bob's verified history she is a client now.
      world.makeClient("alice");
      bob.bean(OrgLogs.class).sync(world.org);
      host.bean(OrgLogs.class).sync(world.org);
      assertThat(bob.bean(OrgLogs.class).trusted(world.org).orElseThrow().access("test:alice",
          java.time.Instant.now()).orElseThrow().wire()).isEqualTo("client");

      PlaygroundService.CallResult after = bob.bean(PlaygroundService.class).call("alice-stage", "sql_query",
          TeamsJson.object().put("connection", connection).put("sql", "select 2"), PlaygroundService.LEGACY);
      assertThat(after.isError())
          .as("a call through the copy Alice gave, once Bob's verified history says she is a client (answer: %s)",
              after.text())
          .isTrue();
    }
  }
}
