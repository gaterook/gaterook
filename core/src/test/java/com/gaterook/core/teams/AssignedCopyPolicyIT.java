package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.connections.ConnectionConfigs;
import com.gaterook.core.connections.ConnectionService;
import com.gaterook.core.connectors.TeamCopies;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.endpoints.EndpointTools;
import com.gaterook.core.policy.PolicyEngine;
import com.gaterook.core.teams.internal.CopyPackages;
import com.gaterook.core.teams.internal.CopyTransfers;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import org.junit.jupiter.api.Test;

class AssignedCopyPolicyIT {
  @Test
  void sourceRestrictionsFollowTheArchiveAndReviewedReplacementKeepsLocalChoices() throws Exception {
    var air = new FakeDesktop.Air();
    try (var world = new TeamWorld(); var owner = world.start("source-policy"); var host = world.start("host-policy");
        var a = new FakeDesktop(owner, air, 'A'); var b = new FakeDesktop(host, air, 'B')) {
      a.attached(owner);
      b.attached(host);
      world.signIn(owner, "alice");
      world.signIn(host, "bob");
      world.makeClient("bob");
      for (var home : List.of(owner, host)) home.bean(OrgLogs.class).sync(world.org);
      TeamFixtures.endpoint(owner, "reports", "database");
      var share = owner.bean(Shares.class).create("reports", world.org, null, "Reports", "remote", List.of(),
          List.of(new Shares.Offered("database", "sql_query", "READ_ONLY"), new Shares.Offered("database", "sql_execute", "APPROVAL")),
          "anytime", "confirm", "host", null,
          new Distribution.Audience("people", List.of(), List.of("bob@acme.test")), List.of(
              new Distribution.Participant("alice@acme.test", "client"), new Distribution.Participant("bob@acme.test", "host")));
      var grant = TeamFixtures.approve(owner, share.id(), TeamFixtures.accept(world, host, "bob"));
      var shares = host.bean(ReceivedShares.class);
      TestCore.await(() -> shares.list().stream().anyMatch(r -> grant.id().equals(r.grant()) && r.copy() != null
          && (r.copy().endpoint() != null || "ready".equals(r.state()))), "the assigned copy");
      if (copy(shares, grant.id()).endpoint() == null) {
        var preview = shares.copyPreview(grant.id());
        shares.addCopy(grant.id(), "local-reports", preview.path("version").asLong(), preview.path("hash").asString());
      }
      String slug = copy(shares, grant.id()).endpoint();
      var local = query(host, slug);
      assertThat(TeamCopies.ceiling(local.config(), "sql_execute")).isEqualTo(Mode.APPROVAL);
      host.bean(EndpointTools.class).setMode(slug, local.toolKey(), local.connectionName(), Mode.APPROVAL, null,
          TeamsJson.object().put("rowLimit", 3), local.rowVersion(), "Local review");
      var ep = owner.bean(EndpointService.class);
      ep.updateSettings("reports", new EndpointService.SettingsUpdate(null, "read-only", null,
          TeamsJson.object().put("rowLimit", 9), null, null, null), ep.get("reports").version(), "Restrict rows");
      var original = query(owner, "reports");
      var sourceTools = owner.bean(com.gaterook.core.endpoints.internal.persistence.EndpointToolRepository.class);
      sourceTools.delete(sourceTools.findByEndpointIdAndConnectionIdAndToolKey(original.view().endpointId(),
          original.config().id(), "sql_execute").orElseThrow());
      owner.bean(EndpointTools.class).setMode("reports", original.toolKey(), original.connectionName(), Mode.READ_ONLY,
          null, TeamsJson.object().put("rowLimit", 6), original.rowVersion(), "Source limit");
      var core = owner.bean(EndpointSnapshotService.class).bySlug("reports").orElseThrow().coreTool("list_connections").orElseThrow();
      owner.bean(EndpointTools.class).setMode("reports", core.tool(), null, Mode.OFF, null, null, core.rowVersion(), "Hide service listing");
      deliver(owner, share.id(), grant.id());
      TestCore.await(() -> host.bean(EndpointSnapshotService.class).bySlug(slug).orElseThrow().coreTool("list_connections")
          .orElseThrow().mode() == Mode.OFF, "the new source policy");
      var current = query(host, slug);
      assertThat(current.view().endpointReadOnly()).isTrue();
      assertThat(TeamCopies.ceiling(current.config(), "sql_execute")).isEqualTo(Mode.OFF);
      assertThat(current.storedMode()).isEqualTo(Mode.APPROVAL);
      var policy = host.bean(PolicyEngine.class);
      assertThat(policy.view(current.view(), current.config()).limits().maxRows()).isEqualTo(3);
      host.bean(EndpointTools.class).setMode(slug, current.toolKey(), current.connectionName(), Mode.OFF, null,
          TeamsJson.object().put("rowLimit", 18), current.rowVersion(), "Local off");
      current = query(host, slug);
      assertThat(policy.view(current.view(), current.config()).limits().maxRows()).isEqualTo(6);
      host.bean(ConnectionService.class).setEnabled(current.connectionName(), false, "Local pause");
      var originalConnection = owner.bean(ConnectionConfigs.class).byName("database").orElseThrow().config();
      owner.bean(ConnectionService.class).update("database", originalConnection.env(), TestCore.config("updated-db.test"),
          originalConnection.version(), "Updated service address", ConnectionService.CONFIRM_NEW_HOST);
      deliver(owner, share.id(), grant.id());
      TestCore.await(() -> copy(shares, grant.id()).update(), "the changed network destination to wait for review");
      var review = shares.copyPreview(grant.id());
      shares.updateCopy(grant.id(), review.path("version").asLong(), review.path("hash").asString());
      var replaced = query(host, slug);
      assertThat(replaced.config().id()).isNotEqualTo(current.config().id());
      assertThat(replaced.storedMode()).isEqualTo(Mode.OFF);
      assertThat(replaced.overrides().path("rowLimit").asInt()).isEqualTo(18);
      assertThat(policy.view(replaced.view(), replaced.config()).limits().maxRows()).isEqualTo(6);
      assertThat(host.bean(ConnectionConfigs.class).byId(replaced.config().id()).orElseThrow().enabled()).isFalse();
      var sourceTool = query(owner, "reports");
      owner.bean(EndpointTools.class).setMode("reports", sourceTool.toolKey(), sourceTool.connectionName(), Mode.READ_ONLY,
          null, TeamsJson.object().put("rowLimit", 8), sourceTool.rowVersion(), "Allow more rows");
      deliver(owner, share.id(), grant.id());
      TestCore.await(() -> copy(shares, grant.id()).update(), "the wider limit to wait for review");
      assertThat(copy(shares, grant.id()).suspended()).isTrue();
    }
  }

  private static void deliver(TestCore owner, String share, String grant) {
    var s = owner.bean(ShareStore.class).share(share).orElseThrow();
    owner.bean(CopyPackages.class).contentHash(s);
    owner.bean(CopyTransfers.class).deliverSoon(grant);
  }

  private static EndpointSnapshot.Pair query(TestCore home, String slug) {
    return home.bean(EndpointSnapshotService.class).bySlug(slug).orElseThrow().pairs().stream()
        .filter(t -> t.toolKey().equals("sql_query")).findFirst().orElseThrow();
  }

  private static TeamCopy.State copy(ReceivedShares shares, String grant) {
    return shares.list().stream().filter(r -> grant.equals(r.grant())).map(ReceivedShares.Received::copy)
        .filter(java.util.Objects::nonNull).findFirst().orElse(null);
  }
}
