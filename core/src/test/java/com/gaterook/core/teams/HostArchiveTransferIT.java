package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.secrets.SecretService;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.teams.internal.AssignedHostRoutes;
import com.gaterook.core.teams.internal.CopyPackages;
import com.gaterook.core.teams.internal.CopyStore;
import com.gaterook.core.teams.internal.CopyTransfers;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.PeerUnavailable;
import com.gaterook.core.teams.internal.RemoteSessions;
import com.gaterook.core.teams.internal.ShareAssignments;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.Test;

/** A coadministrator appoints a host while the original owner and its transport are stopped. */
class HostArchiveTransferIT {
  private static final String CAROL = "carol@acme.test";

  @Test
  void aCurrentHostTransfersTheOwnersOriginalCredentialsOnlyToAnAppointedHostAndFollowsRotations() throws Exception {
    var air = new FakeDesktop.Air();
    try (var world = new TeamWorld(); var bob = world.start("archive-donor"); var carol = world.start("archive-target");
        var dave = world.start("archive-client"); var alice = world.start("archive-owner");
        var b = new FakeDesktop(bob, air, 'B'); var c = new FakeDesktop(carol, air, 'C');
        var d = new FakeDesktop(dave, air, 'D'); var a = new FakeDesktop(alice, air, 'A')) {
      a.attached(alice); b.attached(bob); c.attached(carol); d.attached(dave);
      world.signIn(alice, "alice"); world.signIn(bob, "bob"); world.signIn(carol, "carol"); world.signIn(dave, "dave");
      for (String member : List.of("bob", "carol")) world.makeClient(member);
      var policy = TeamsJson.object().put("version", 2);
      policy.putObject("policy").putObject("hosting").put("approval", "admins");
      world.logs.append(world.org, world.logs.sign(world.org, OrgOperation.Op.POLICY_SET, policy, OrgSigner.of(world.rootKey)));
      for (var home : List.of(alice, bob, carol, dave)) home.bean(OrgLogs.class).sync(world.org);
      TeamFixtures.endpoint(alice, "original", "source-db");
      var create = new Shares.Create("original", world.org, null, "Analytics", "remote", List.of(),
          List.of(new Shares.Offered("source-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null,
          new Distribution.Audience("people", List.of(), List.of("bob@acme.test", CAROL, "dave@acme.test")),
          List.of(new Distribution.Participant("alice@acme.test", "host"), new Distribution.Participant("bob@acme.test", "host"),
              new Distribution.Participant(CAROL, "client"), new Distribution.Participant("dave@acme.test", "client")), false);
      var actions = alice.bean(TeamActions.class);
      var consent = new TeamActions.Action("share-create-hosts", null, null, world.org, null, null, null, null,
          null, null, null, null, null, create);
      var shown = actions.describe(consent);
      assertThat(shown.text()).contains("source-db", "bob@acme.test", "Vault KV", "offline");
      var ownerSecrets = alice.bean(SecretService.class);
      var bound = ownerSecrets.list().stream().filter(s -> "/credentials/password".equals(s.field())).findFirst().orElseThrow();
      var configs = alice.bean(com.gaterook.core.connections.ConnectionConfigs.class);
      long oldConnection = configs.byId(bound.owner().id()).orElseThrow().config().version();
      ownerSecrets.replace(bound.id(), "approved-source-value".toCharArray(), false, "test update before confirmation");
      TestCore.await(() -> configs.byId(bound.owner().id()).orElseThrow().config().version() > oldConnection,
          "the async secret-change listener to commit the connection's new version");
      assertThatThrownBy(() -> actions.run(consent, shown.confirmed())).isInstanceOf(com.gaterook.core.platform.ProblemException.class);
      var offered = (Shares.Share) actions.run(consent, actions.describe(consent).confirmed());
      var ownerRoute = alice.bean(Shares.class).list().stream().filter(s -> offered.id().equals(s.root())
          && "remote".equals(s.mode())).findFirst().orElseThrow();
      var clientGrant = TeamFixtures.approve(alice, ownerRoute.id(), accept(dave, ownerRoute.id()));
      var client = dave.bean(ReceivedShares.class);
      TestCore.await(() -> client.list().stream().anyMatch(r -> clientGrant.id().equals(r.grant())
          && r.endpoints().equals(List.of("grshare-analytics"))), "the client's original remote endpoint");
      var donor = TeamFixtures.approve(alice, offered.id(), accept(bob, offered.id()));
      applied(bob, donor.id());
      var sender = alice.bean(ShareStore.class);
      TestCore.await(() -> sender.grant(donor.id()).orElseThrow().archiveDeliveredVersion() != null,
          "the owner's original delivery receipt");
      // A v1 host can store the ordinary target-bound wrapper but ignores the BEGIN archive and returns only
      // the private receipt. Recreate that persisted state; its upgraded core must recover the manifest alone.
      var legacy = sender.grant(donor.id()).orElseThrow();
      long version = legacy.deliveredVersion();
      var existingCopy = bob.bean(CopyStore.class).copy(donor.id()).orElseThrow();
      org.springframework.test.util.ReflectionTestUtils.setField(legacy, "archiveDeliveredVersion", null);
      sender.save(legacy);
      new org.springframework.jdbc.core.JdbcTemplate(bob.bean(javax.sql.DataSource.class))
          .update("DELETE FROM team_host_archive");
      assertThat(alice.bean(CopyTransfers.class).undelivered(legacy)).isFalse();
      alice.bean(CopyTransfers.class).deliverSoon(donor.id());
      TestCore.await(() -> Long.valueOf(version).equals(sender.grant(donor.id()).orElseThrow().archiveDeliveredVersion()),
          "the sender to recover the private manifest acknowledgement after a recipient upgrade");
      var recoveredCopy = bob.bean(CopyStore.class).copy(donor.id()).orElseThrow();
      assertThat(recoveredCopy.hash()).isEqualTo(existingCopy.hash());
      assertThat(recoveredCopy.endpointId()).isEqualTo(existingCopy.endpointId());
      a.close();
      alice.close();

      // Dave receives only remote client access, but signs independently as a company administrator.
      var appoint = new TeamActions.Action("org-share-participant", offered.id(), null, world.org, null, null,
          null, null, null, null, CAROL, "host", offered.revision());
      assertThatThrownBy(() -> bob.bean(TeamActions.class).describe(appoint)).hasMessageContaining("administrator");
      var administrator = dave.bean(TeamActions.class);
      var authorization = administrator.describe(appoint);
      assertThat(authorization.text()).contains("authorize", CAROL, "offline");
      var decision = (ShareRoleRequests.Request) administrator.run(appoint, authorization.confirmed());
      assertThat(decision.state()).isEqualTo("approved");
      assertThat(decision.requester()).isEqualTo("dave@acme.test");
      for (var home : List.of(bob, carol, dave)) home.bean(OrgLogs.class).sync(world.org);
      var donorStore = bob.bean(ShareStore.class);
      bob.bean(AssignedHostRoutes.class).membershipChanged();
      TestCore.await(() -> donorStore.shares().stream().anyMatch(s -> "copy".equals(s.mode())
          && ShareAssignments.payload(s.offerJws()).has("hostAuthority")), "a current host to offer the original archive");
      String route = donorStore.shares().stream().filter(s -> "copy".equals(s.mode())
          && ShareAssignments.payload(s.offerJws()).has("hostAuthority")).findFirst().orElseThrow().id();
      assertThat(carol.bean(ReceivedShares.class).offers()).anyMatch(o -> route.equals(o.share()) && o.problem() == null);
      assertThat(dave.bean(ReceivedShares.class).offers()).noneMatch(o -> route.equals(o.share()) || "copy".equals(o.mode()));
      String enrollment = accept(carol, route);
      bob.bean(AssignedHostRoutes.class).membershipChanged();
      TestCore.await(() -> donorStore.grantsOf(route).stream().anyMatch(g -> enrollment.equals(g.requestId())
          && "live".equals(g.state())), "the signed admin appointment to admit exactly the enrolled host device");
      var delegated = donorStore.grantsOf(route).stream().filter(g -> enrollment.equals(g.requestId())).findFirst().orElseThrow();
      applied(carol, delegated.id());
      assertThat(data(carol, delegated.id())).isEqualTo(data(bob, donor.id())).contains("approved-source-value", "READ_ONLY");
      var hostCopy = carol.bean(ReceivedShares.class).list().stream().filter(r -> delegated.id().equals(r.id())).findFirst().orElseThrow();
      carol.bean(AssignedHostRoutes.class).membershipChanged();
      var published = carol.bean(Shares.class);
      TestCore.await(() -> published.list().stream().anyMatch(s -> offered.id().equals(s.root()) && "remote".equals(s.mode())),
          "the new host to publish its received endpoint");
      var secondRoute = published.list().stream().filter(s -> offered.id().equals(s.root()) && "remote".equals(s.mode()))
          .findFirst().orElseThrow();
      var backup = TeamFixtures.approve(carol, secondRoute.id(), accept(dave, secondRoute.id()));
      TestCore.await(() -> client.list().stream().anyMatch(r -> backup.id().equals(r.grant())
          && r.endpoints().equals(List.of("grshare-analytics"))), "the second-generation host to back the same client endpoint");
      var snapshots = dave.bean(EndpointSnapshotService.class);
      assertThat(snapshots.bySlug("grshare-analytics-2")).isEmpty();
      // An old data channel can linger after the source goes away. Report the closure, then let a real
      // rendezvous to the stopped source fail and the client's failover probe authenticate its new host.
      var sessions = dave.bean(RemoteSessions.class);
      sessions.close(clientGrant.id(), "The original host went offline");
      assertThatThrownBy(() -> sessions.refresh(clientGrant.id(), Duration.ofSeconds(5))).isInstanceOf(PeerUnavailable.class);
      TestCore.await(() -> snapshots.bySlug("grshare-analytics").orElseThrow().connections().stream()
          .anyMatch(cn -> backup.id().equals(cn.config().string("/grant"))), "the client endpoint to switch to the new host");
      var tool = snapshots.bySlug("grshare-analytics").orElseThrow().pairs().stream()
          .map(p -> p.tool().name()).filter(name -> name.endsWith("sql_query")).findFirst().orElseThrow();
      var connection = carol.bean(EndpointSnapshotService.class).bySlug(hostCopy.copy().endpoint()).orElseThrow()
          .connections().getFirst().config().name();
      var query = dave.bean(PlaygroundService.class).call("grshare-analytics", tool,
          TeamsJson.object().put("host_connection", connection).put("sql", "select 1"), PlaygroundService.LEGACY);
      assertThat(query.isError()).as(query.text()).isFalse();
      assertThat(carol.jdbc().queryForObject("SELECT count(*) FROM tool_call WHERE principal_kind='TEAM_PEER' "
          + "AND tool_name='sql_query' AND token_label='dave@acme.test'", Integer.class)).isPositive();
      assertThat(dave.bean(CopyStore.class).all()).isEmpty();

      try (var owner = world.reopen(alice.home()); var restarted = new FakeDesktop(owner, air, 'E')) {
        restarted.attached(owner);
        var secrets = owner.bean(SecretService.class);
        String password = secrets.list().stream().filter(s -> "/credentials/password".equals(s.field())).findFirst().orElseThrow().id();
        secrets.replace(password, "rotated-host-only-credential".toCharArray(), false, "test rotation");
        TestCore.await(() -> owner.bean(ShareStore.class).share(offered.id()).orElseThrow().shareVersion() > 1,
            "the original owner to publish its updated credential");
        owner.bean(CopyTransfers.class).deliverSoon(donor.id());
        TestCore.await(() -> data(bob, donor.id()).contains("rotated-host-only-credential"), "the donor's original-owner update");
        TestCore.await(() -> {
          var row = bob.bean(CopyStore.class).copy(donor.id()).orElseThrow();
          return row.appliedVersion() != null && row.appliedVersion().longValue() == row.shareVersion();
        }, "the donor to apply the owner's new version");
        bob.bean(CopyTransfers.class).deliverSoon(delegated.id());
        TestCore.await(() -> data(carol, delegated.id()).contains("rotated-host-only-credential"),
            "the rotated credential to reach the second host");
        assertThat(dave.bean(CopyStore.class).all()).isEmpty();
        TestCore.await(() -> world.receipts.stream().map(ShareAssignments::payload).anyMatch(r ->
            delegated.id().equals(r.path("grant").asString()) && r.path("version").asLong() > 1), "the directory's delivery receipt");
        assertThat(world.receipts.stream().map(ShareAssignments::payload)).allSatisfy(r -> {
          assertThat(r.has("hash")).isFalse();
          assertThat(r.has("archive")).isFalse();
          assertThat(r.has("nonce")).isFalse();
        });
      }
      var remove = new TeamActions.Action("org-share-participant", offered.id(), null, world.org, null, null,
          null, null, null, null, CAROL, "client", offered.revision());
      var removal = administrator.describe(remove);
      assertThat(removal.text()).contains("remove host access", CAROL);
      assertThat(((ShareRoleRequests.Request) administrator.run(remove, removal.confirmed())).state()).isEqualTo("approved");
      for (var home : List.of(bob, carol, dave)) home.bean(OrgLogs.class).sync(world.org);
      TestCore.await(() -> carol.bean(CopyStore.class).copy(delegated.id()).isEmpty(),
          "the former host to erase the delegated credential package");
      TestCore.await(() -> carol.bean(EndpointSnapshotService.class).bySlug(hostCopy.copy().endpoint()).isEmpty(),
          "the former host to remove its copied endpoint");
      TestCore.await(() -> dave.bean(ShareStore.class).grant(backup.id()).orElseThrow().state().equals("revoked"),
          "the client to end its remote grant to the removed host");
    }
  }

  private static String accept(TestCore home, String share) {
    var received = home.bean(ReceivedShares.class);
    var offer = received.offers().stream().filter(o -> share.equals(o.share())).findFirst().orElseThrow();
    assertThat(offer.problem()).isNull();
    received.accept(offer.invitation(), offer.device(), offer.offer(), offer.certificate(), true);
    return received.list().stream().filter(r -> share.equals(r.share())).findFirst().orElseThrow().request();
  }

  private static void applied(TestCore home, String grant) {
    var received = home.bean(ReceivedShares.class);
    TestCore.await(() -> home.bean(CopyStore.class).copy(grant).isPresent(), "the host's encrypted package");
    var copy = received.list().stream().filter(r -> grant.equals(r.id())).findFirst().orElseThrow().copy();
    if (copy.endpoint() == null) {
      var preview = received.copyPreview(grant);
      received.addCopy(grant, null, preview.path("version").asLong(), preview.path("hash").asString());
    }
  }

  private static String data(TestCore home, String grant) {
    var copies = home.bean(CopyStore.class);
    return CopyPackages.content(copies.open(copies.copy(grant).orElseThrow())).toString();
  }
}
