package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connector.api.Env;
import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.connections.ConnectionConfigs;
import com.gaterook.core.connections.ConnectionService;
import com.gaterook.core.connections.SecretInput;
import com.gaterook.core.connectors.TeamCopies;
import com.gaterook.core.endpoints.EndpointConnections;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.endpoints.EndpointShareService;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.secrets.SecretService;
import com.gaterook.core.secrets.SecretOwner;
import com.gaterook.core.teams.internal.CopyLeases;
import com.gaterook.core.teams.internal.ReceivedCopies;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.platform.Taint;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.FakeConnectors;
import com.gaterook.testfixtures.TestCore;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Copies between two computers (docs/teams.md §8, §9): the host offers a copy, the recipient accepts and the host
 * approves; the first lease reaches the recipient through the Team Service, and the package, with the connection's
 * secret, travels device to device over a transfer session that the host starts. The recipient adds it, calls run on
 * its own computer, the shared objects can't be edited, exported or passed on, a lapsed lease suspends it, a new lease
 * lets it run again, a rotated secret reaches it by itself, and a revocation wipes it.
 */
class CopiesIT {

  private static final String PASSWORD = "pw-stage-db-0123";

  @Test
  void aCopyTravelsToTheRecipientRunsThereAndIsWipedWhenRevoked() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("copy-host");
        TestCore bob = world.start("copy-bob"); FakeDesktop hostDesktop = new FakeDesktop(host, air, 'A');
        FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B')) {
      hostDesktop.attached(host);
      bobDesktop.attached(bob);

      // Offer a copy.
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      Shares.Share share = host.bean(Shares.class).create("stage-share", world.org, null, "Stage analytics",
          "copy", List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("stage-db", "sql_query", "READ_ONLY"),
              new Shares.Offered("stage-db", "sql_execute", "APPROVAL")), null, "confirm", null, null);
      assertThat(share.mode()).isEqualTo("copy");
      assertThat(share.approvals()).as("a copy's calls are approved on the recipient's computer")
          .isEqualTo("recipient");
      world.signIn(bob, "bob");
      String hostDevice = host.bean(Teams.class).status().device().id();
      String bobDevice = bob.bean(Teams.class).status().device().id();
      TestCore.await(() -> host.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
          "both realtime channels");

      // The recipient sees a copy it can accept; the host approves with lease terms and no catalog.
      ReceivedShares received = bob.bean(ReceivedShares.class);
      assertThat(received.offers()).singleElement().satisfies(o -> {
        assertThat(o.mode()).isEqualTo("copy");
        assertThat(o.problem()).isNull();
      });
      String request = TeamFixtures.accept(world, bob, "bob");
      // A copy goes only to a host (docs/teams.md §6): Bob's computer accepted the role.
      TeamFixtures.host(world, host, bob, "bob");
      Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);
      ObjectNode approval = TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(world.approvals
          .get(grant.id()), 16384).payload(), 16384, "approval");
      assertThat(approval.has("catalogHash")).isFalse();
      assertThat(approval.path("terms").path("lease").asInt()).isEqualTo(CopyLeases.DEFAULT_DAYS);
      assertThat(world.leases).as("the first lease went out with the approval").containsKey(grant.id());

      // The package travels device to device: a transfer session the host started, a receipt back.
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())
          && "ready".equals(r.state())), "the package to arrive");
      ReceivedShares.Received ready = received.list().stream().filter(r -> r.id().equals(grant.id())).findFirst()
          .orElseThrow();
      assertThat(ready.mode()).isEqualTo("copy");
      assertThat(ready.copy().leaseUntil()).as("the lease the host signed").isNotNull();
      assertThat(world.startedSessions.values()).anyMatch(d -> d[0].equals(hostDevice) && d[1].equals(bobDevice));
      // The transfer's session ended at the service once the package was through: it holds no open place.
      TestCore.await(() -> world.peerSessions.values().stream().noneMatch(d -> d[0].equals(hostDevice)),
          "the transfer session to be told over");
      TestCore.await(() -> host.bean(Shares.class).list().get(0).grants().get(0).delivered(),
          "the host to take the receipt");
      TestCore.await(() -> world.receiptPosters.contains(hostDevice), "the host to pass the receipt on");
      // The receipt answers the package's own statement (refers), and binds the version and the bytes it took.
      String packageStatement = payload(bob.jdbc().queryForObject("select statement_jws from team_copy",
          String.class)).path("id").asString();
      assertThat(world.receipts).anySatisfy(r -> {
        ObjectNode p = payload(r);
        assertThat(p.path("result").asString()).isEqualTo("received");
        assertThat(p.path("refers").asString()).isEqualTo(packageStatement);
        assertThat(p.path("grant").asString()).isEqualTo(grant.id());
        assertThat(p.path("version").asLong()).isEqualTo(1);
        assertThat(p.path("hash").asString()).isNotEmpty();
      });
      for (byte[] frame : air.frames) {
        String seen = new String(frame, StandardCharsets.ISO_8859_1);
        assertThat(seen).as("a transport carries ciphertext").doesNotContain(PASSWORD).doesNotContain("db.test");
      }
      assertThat(String.join("\n", world.relayedSignals)).doesNotContain(PASSWORD);
      for (JsonNode event : world.pushed.getOrDefault(bobDevice, List.of())) {
        assertThat(event.toString()).as("the Team Service never carries the package").doesNotContain(PASSWORD)
            .doesNotContain("db.test");
      }
      assertThat(bob.jdbc().queryForObject("select count(*) from team_copy", Integer.class)).isOne();
      byte[] sealed = bob.jdbc().queryForObject("select body from team_copy", byte[].class);
      assertThat(new String(sealed, StandardCharsets.ISO_8859_1)).as("stored sealed").doesNotContain(PASSWORD)
          .doesNotContain("db.test");

      // The review shows what it brings, but none of its settings.
      ObjectNode preview = received.copyPreview(grant.id());
      assertThat(preview.path("connections")).singleElement().satisfies(c -> {
        assertThat(c.has("config")).isFalse();
        assertThat(c.path("reach").asString()).isEqualTo("internet");
      });

      // Added: an endpoint and a connection that are the grant's, with the secret sealed here.
      TeamCopy.Added added = add(received, grant.id(), "alice-stage");
      assertThat(added.endpoint()).isEqualTo("alice-stage");
      String connection = added.connections().getFirst();
      ConnectionConfigs.Stored stored = bob.bean(ConnectionConfigs.class).byName(connection).orElseThrow();
      assertThat(TeamCopies.is(stored.config())).isTrue();
      assertThat(TeamCopies.grant(stored.config())).isEqualTo(grant.id());
      assertThat(secret(bob, stored)).as("the source's credential came with it").isEqualTo(PASSWORD);
      assertThat(received.list().stream().filter(r -> r.id().equals(grant.id())).findFirst().orElseThrow().state())
          .isEqualTo("added");

      // A call runs on this computer: nothing reaches the host.
      int before = FakeConnectors.EXECUTIONS.size();
      PlaygroundService.CallResult read = bob.bean(PlaygroundService.class).call("alice-stage", "sql_query",
          TeamsJson.object().put("connection", connection).put("sql", "select 'local'"), PlaygroundService.LEGACY);
      assertThat(read.isError()).as(read.text()).isFalse();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      assertThat(FakeConnectors.EXECUTIONS.get(before).connection()).isEqualTo(connection);
      assertThat(host.jdbc().queryForObject("select count(*) from tool_call where principal_kind = 'TEAM_PEER'",
          Integer.class)).isZero();
      // Its settings are the source's: an agent that describes it learns neither them nor which credentials it holds.
      PlaygroundService.CallResult described = bob.bean(PlaygroundService.class).call("alice-stage",
          "describe_connection", TeamsJson.object().put("connection", connection), PlaygroundService.LEGACY);
      assertThat(described.isError()).as(described.text()).isFalse();
      assertThat(described.structured().has("settings")).isFalse();
      assertThat(described.structured().has("credentials")).isFalse();

      // Shared objects: no duplicate, edit, delete, export, onward share or looser mode; a stricter one is fine.
      ConnectionService connections = bob.bean(ConnectionService.class);
      assertThatThrownBy(() -> connections.duplicate(connection)).isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> connections.delete(connection, connection, "test"))
          .isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> connections.update(connection, stored.config().env(), TestCore.config("evil.test"),
          stored.config().version(), "test", null)).isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> bob.bean(EndpointShareService.class).export("alice-stage", List.of(connection), true))
          .isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> bob.bean(EndpointService.class).delete("alice-stage", "alice-stage", "test"))
          .isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> bob.bean(EndpointService.class).duplicate("alice-stage", "alice-stage-2", "test"))
          .isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> bob.bean(EndpointService.class).split("alice-stage", List.of(connection),
          "alice-split", "test")).isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> bob.bean(EndpointService.class).create("dev-reads", null,
          EndpointService.StartFrom.READ_ONLY_DEV, List.of(connection), null, "test"))
          .as("a preset never takes a teammate's copy").isInstanceOf(ProblemException.class);
      // A host serves its copy on by remote access only (HostingIT); a copy never travels on as a copy.
      assertThatThrownBy(() -> bob.bean(Shares.class).create("alice-stage", world.org, null, "Onwards",
          "copy", List.of(new Shares.Invitee("carol@acme.test", false)), List.of(new Shares.Offered(connection,
              "sql_query", "READ_ONLY")), null, "confirm", null, null)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("only an admin");
      assertThatThrownBy(() -> TeamFixtures.mode(bob, "alice-stage", connection, "sql_execute", Mode.BYPASS))
          .isInstanceOf(ProblemException.class);
      TeamFixtures.mode(bob, "alice-stage", connection, "sql_query", Mode.APPROVAL);
      TeamFixtures.mode(bob, "alice-stage", connection, "sql_query", Mode.READ_ONLY);
      SecretService secrets = bob.bean(SecretService.class);
      assertThat(bob.bean(com.gaterook.core.connections.ConnectionTester.class)
          .rotateUnavailable(stored.id(), "/credentials/password")).isPresent();

      // A rotated secret on the host reaches the copy by itself: a new version, a new package, applied in place.
      String hostConnection = host.bean(ConnectionConfigs.class).byName("stage-db").orElseThrow()
          .secretIds().get("/credentials/password");
      host.bean(SecretService.class).replace(hostConnection, "pw-rotated-4567".toCharArray(), false, "rotate");
      TestCore.await(() -> world.versions.stream().anyMatch(v -> v.startsWith(share.id() + ":2:")),
          "the host to announce version 2");
      TestCore.await(() -> {
        ConnectionConfigs.Stored now = bob.bean(ConnectionConfigs.class).byName(connection).orElse(null);
        return now != null && "pw-rotated-4567".equals(secret(bob, now));
      }, "the rotated secret to reach the copy");
      assertThat(received.list().stream().filter(r -> r.id().equals(grant.id())).findFirst().orElseThrow().copy()
          .update()).as("nothing waits for review").isFalse();

      // The package update can remove a previously imported binding only within this exact grant.
      var passwordField = java.util.Set.of("/credentials/password");
      assertThatThrownBy(() -> connections.removeCopyCredentials(stored.id(), "another-grant", passwordField))
          .isInstanceOf(IllegalStateException.class);
      assertThat(bob.bean(ConnectionConfigs.class).byId(stored.id()).orElseThrow().secretIds())
          .containsKey("/credentials/password");
      connections.removeCopyCredentials(stored.id(), grant.id(), passwordField);
      assertThat(bob.bean(ConnectionConfigs.class).byId(stored.id()).orElseThrow().secretIds())
          .doesNotContainKey("/credentials/password");
      assertThat(secrets.listForOwner(SecretOwner.connection(stored.id()))).isEmpty();

      // Revocation wipes it: connection, secret, endpoint, package, and the host hears a receipt.
      host.bean(Shares.class).revokeGrant(grant.id());
      TestCore.await(() -> "revoked".equals(received.list().stream().filter(r -> r.id().equals(grant.id()))
          .findFirst().orElseThrow().state()), "the revocation to arrive");
      TestCore.await(() -> bob.bean(ConnectionConfigs.class).byName(connection).isEmpty(), "the copy to go");
      assertThat(bob.jdbc().queryForObject("select count(*) from team_copy", Integer.class)).isZero();
      assertThat(bob.jdbc().queryForObject("select count(*) from endpoint where slug = 'alice-stage'",
          Integer.class)).isZero();
      assertThat(secrets.listForOwner(SecretOwner.connection(stored.id()))).isEmpty();
      TestCore.await(() -> world.receipts.stream().anyMatch(r -> payload(r).path("result").asString()
          .equals("wiped")), "the wiped receipt");
      // The receipt of the wipe answers the revocation the host's device signed.
      String revocation = payload(world.revocationStatements.get(world.revocationStatements.size() - 1)).path("id")
          .asString();
      assertThat(world.receipts.stream().map(CopiesIT::payload).filter(r -> r.path("result").asString()
          .equals("wiped"))).singleElement().satisfies(r -> {
            assertThat(r.path("refers").asString()).isEqualTo(revocation);
            assertThat(r.path("grant").asString()).isEqualTo(grant.id());
            assertThat(r.path("device").asString()).isEqualTo(bobDevice);
          });
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void aCopyServesNothingWhileItsLeaseIsOutAndRunsAgainOnANewOne() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("lease-host");
        TestCore bob = world.start("lease-bob"); FakeDesktop hostDesktop = new FakeDesktop(host, air, 'A');
        FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B')) {
      hostDesktop.attached(host);
      bobDesktop.attached(bob);
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "dev-share", "dev-db");
      Shares.Share share = host.bean(Shares.class).create("dev-share", world.org, null, "Dev data", "copy",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("dev-db", "sql_query", "READ_ONLY")), null, "confirm", null, null);
      world.signIn(bob, "bob");
      TestCore.await(() -> host.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
          "both realtime channels");
      String request = TeamFixtures.accept(world, bob, "bob");
      // A copy goes only to a host (docs/teams.md §6): Bob's computer accepted the role.
      TeamFixtures.host(world, host, bob, "bob");
      Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);
      ReceivedShares received = bob.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())
          && "ready".equals(r.state())), "the package to arrive");
      String connection = add(received, grant.id(), "dev-copy").connections().getFirst();
      ShareStore bobStore = bob.bean(ShareStore.class);
      CopyLeases leases = bob.bean(CopyLeases.class);
      TeamGrantEntity held = bobStore.grant(grant.id()).orElseThrow();
      long seq = held.leaseSeq();

      // A lease only the host's device signs, for this grant, with a rising sequence, within the terms.
      TeamAccounts hostAccounts = host.bean(TeamAccounts.class);
      TeamAccounts bobAccounts = bob.bean(TeamAccounts.class);
      Instant now = Instant.now().truncatedTo(ChronoUnit.SECONDS);
      assertThatThrownBy(() -> leases.accept(held, lease(world.org, bobAccounts, grant.id(), seq + 1, now.plusSeconds(60),
          now))).isInstanceOf(ProtocolException.class);
      assertThatThrownBy(() -> leases.accept(held, lease(world.org, hostAccounts, grant.id(), seq + 1, now.plus(40,
          ChronoUnit.DAYS), now))).as("longer than the terms").isInstanceOf(ProtocolException.class);
      assertThat(leases.accept(held, lease(world.org, hostAccounts, grant.id(), seq, now.plusSeconds(60), now)))
          .as("an older sequence isn't taken").isFalse();

      // A short lease that runs out: the copy serves nothing, with a reason that says why.
      assertThat(leases.accept(held, lease(world.org, hostAccounts, grant.id(), seq + 1, now.plusSeconds(2), now))).isTrue();
      Thread.sleep(2500);
      bob.bean(ReceivedCopies.class).measure();
      TestCore.await(() -> received.list().stream().filter(r -> r.id().equals(grant.id())).findFirst()
          .orElseThrow().copy().suspended(), "the copy to be suspended");
      PlaygroundService.CallResult refused = bob.bean(PlaygroundService.class).call("dev-copy", "sql_query",
          TeamsJson.object().put("connection", connection).put("sql", "select 1"), PlaygroundService.LEGACY);
      assertThat(refused.isError()).isTrue();
      assertThat(refused.text()).contains("lease ran out");
      assertThat(TeamCopies.suspended(bob.bean(ConnectionConfigs.class).byName(connection).orElseThrow().config()))
          .isTrue();

      // A new lease: it runs again.
      Instant later = Instant.now().truncatedTo(ChronoUnit.SECONDS);
      assertThat(leases.accept(bobStore.grant(grant.id()).orElseThrow(), lease(world.org, hostAccounts, grant.id(), seq + 2,
          later.plus(1, ChronoUnit.DAYS), later))).isTrue();
      TestCore.await(() -> !received.list().stream().filter(r -> r.id().equals(grant.id())).findFirst()
          .orElseThrow().copy().suspended(), "the copy to run again");
      PlaygroundService.CallResult ran = bob.bean(PlaygroundService.class).call("dev-copy", "sql_query",
          TeamsJson.object().put("connection", connection).put("sql", "select 1"), PlaygroundService.LEGACY);
      assertThat(ran.isError()).as(ran.text()).isFalse();
      assertThat(leases.now()).as("trusted time never goes behind a signed time").isAfterOrEqualTo(later);

      // The person removes it: it goes whole, and the host is told.
      received.remove(grant.id());
      TestCore.await(() -> bob.bean(ConnectionConfigs.class).byName(connection).isEmpty(), "the copy to go");
      assertThat(world.revocations).contains(grant.id());
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void aChangedSettingWaitsForReviewAndRemovingThisComputerWipesTheCopy() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("review-host");
        TestCore bob = world.start("review-bob"); FakeDesktop hostDesktop = new FakeDesktop(host, air, 'A');
        FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B')) {
      hostDesktop.attached(host);
      bobDesktop.attached(bob);
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "dev-share", "dev-db");
      Shares.Share share = host.bean(Shares.class).create("dev-share", world.org, null, "Dev data", "copy",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("dev-db", "sql_query", "READ_ONLY")), null, "confirm", null, null);
      world.signIn(bob, "bob");
      TestCore.await(() -> host.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
          "both realtime channels");
      String request = TeamFixtures.accept(world, bob, "bob");
      // A copy goes only to a host (docs/teams.md §6): Bob's computer accepted the role.
      TeamFixtures.host(world, host, bob, "bob");
      Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);
      ReceivedShares received = bob.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())
          && "ready".equals(r.state())), "the package to arrive");
      String connection = add(received, grant.id(), "dev-copy").connections().getFirst();

      // The host points its connection at another server: a change of settings, which waits for review.
      ConnectionConfigs.Stored before = host.bean(ConnectionConfigs.class).byName("dev-db").orElseThrow();
      host.bean(ConnectionService.class).update("dev-db", before.config().env(), TestCore.config("db2.test"),
          before.config().version(), "move", ConnectionService.CONFIRM_NEW_HOST);
      TestCore.await(() -> received.list().stream().filter(r -> r.id().equals(grant.id())).findFirst()
          .orElseThrow().copy().update(), "the new version to wait for review");
      assertThat(bob.bean(ConnectionConfigs.class).byName(connection).orElseThrow().config().config()
          .path("connection").path("host").asString()).as("nothing applied by itself").isEqualTo("db.test");

      // Reviewed: the copy's connections are made again in the same endpoint, still the grant's.
      TeamCopy.State waiting = received.list().stream().filter(r -> r.id().equals(grant.id())).findFirst()
          .orElseThrow().copy();
      assertThat(org.assertj.core.api.Assertions.catchThrowable(() -> received.updateCopy(grant.id(),
          waiting.version(), "another-hash-than-the-one-shown"))).as("only what was shown is applied")
          .isInstanceOf(ProblemException.class);
      TeamCopy.Added updated = received.updateCopy(grant.id(), waiting.version(), waiting.hash());
      assertThat(updated.endpoint()).isEqualTo("dev-copy");
      ConnectionConfigs.Stored now = bob.bean(ConnectionConfigs.class).byName(updated.connections().getFirst())
          .orElseThrow();
      assertThat(now.config().config().path("connection").path("host").asString()).isEqualTo("db2.test");
      assertThat(TeamCopies.grant(now.config())).isEqualTo(grant.id());
      assertThat(secret(bob, now)).isEqualTo("pw-dev-db-0123");
      assertThat(received.list().stream().filter(r -> r.id().equals(grant.id())).findFirst().orElseThrow().copy()
          .update()).isFalse();

      // Removing this computer from GateRook Teams takes what it received with it.
      bob.bean(Teams.class).signOut(true);
      TestCore.await(() -> bob.bean(ConnectionConfigs.class).byName(updated.connections().getFirst()).isEmpty(),
          "the copy to go with the computer");
      assertThat(bob.jdbc().queryForObject("select count(*) from team_copy", Integer.class)).isZero();
      assertThat(bob.jdbc().queryForObject("select count(*) from endpoint where slug = 'dev-copy'",
          Integer.class)).isZero();
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void theClusterAPastedKubeconfigNamesIsASettingOfTheCopy() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("kube-host");
        TestCore bob = world.start("kube-bob"); FakeDesktop hostDesktop = new FakeDesktop(host, air, 'A');
        FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B')) {
      hostDesktop.attached(host);
      bobDesktop.attached(bob);
      world.signIn(host, "alice");
      // A cluster whose API server the pasted kubeconfig names on the computer that runs it.
      host.bean(ConnectionService.class).create("dev-k8s", "kubefake", Env.DEV, TeamsJson.object()
          .put("auth", "kubeconfig"), Map.of("/kubeconfig", SecretInput.local(kubeconfig("https://127.0.0.1:6443",
              false, "token-1").toCharArray())), "test");
      host.bean(EndpointService.class).create("kube-share", null, EndpointService.StartFrom.EMPTY, null);
      host.bean(EndpointConnections.class).add("kube-share", "dev-k8s", null);
      Shares.Share share = host.bean(Shares.class).create("kube-share", world.org, null, "Dev cluster", "copy",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("dev-k8s", "kube_get", "READ_ONLY")), null, "confirm", null, null);
      world.signIn(bob, "bob");
      TestCore.await(() -> host.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
          "both realtime channels");
      String request = TeamFixtures.accept(world, bob, "bob");
      TeamFixtures.host(world, host, bob, "bob");
      Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);
      ReceivedShares received = bob.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())
          && "ready".equals(r.state())), "the package to arrive");

      // The review reads how far it reaches from the kubeconfig: to the recipient's own computer.
      assertThat(received.copyPreview(grant.id()).path("connections")).singleElement()
          .satisfies(c -> assertThat(c.path("reach").asString()).isEqualTo("this-computer"));
      String connection = add(received, grant.id(), "kube-copy").connections().getFirst();

      // Another API server waits for review, as any other address does.
      String secretId = host.bean(ConnectionConfigs.class).byName("dev-k8s").orElseThrow().secretIds()
          .get("/kubeconfig");
      SecretService hostSecrets = host.bean(SecretService.class);
      hostSecrets.replace(secretId, kubeconfig("https://k8s.example.com:6443", false, "token-1").toCharArray(),
          false, "move");
      // Changes settle for five seconds and a delivery retry can wait for the next 15-second sweep.
      Duration deliveryTimeout = Duration.ofSeconds(40);
      TestCore.await(() -> copy(received, grant).update(), "another server to wait for review", deliveryTimeout);
      assertThat(secret(bob, bob.bean(ConnectionConfigs.class).byName(connection).orElseThrow(), "/kubeconfig"))
          .as("nothing applied by itself").contains("127.0.0.1");
      update(received, grant);

      // Certificate checks turned off wait too; a rotated token is taken at once.
      hostSecrets.replace(secretId, kubeconfig("https://k8s.example.com:6443", true, "token-1").toCharArray(),
          false, "insecure");
      TestCore.await(() -> copy(received, grant).update(), "certificate checks turned off to wait for review",
          deliveryTimeout);
      String rotated = update(received, grant);
      hostSecrets.replace(secretId, kubeconfig("https://k8s.example.com:6443", true, "token-2").toCharArray(),
          false, "rotate");
      TestCore.await(() -> String.valueOf(secret(bob, bob.bean(ConnectionConfigs.class).byName(rotated)
          .orElseThrow(), "/kubeconfig")).contains("token-2"), "the rotated token to reach the copy", deliveryTimeout);
      assertThat(copy(received, grant).update()).as("nothing waits for review").isFalse();
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void productionIsNeverCopied() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("copy-prod")) {
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "prod-share", "prod-db", com.gaterook.connector.api.Env.PROD);
      assertThatThrownBy(() -> host.bean(Shares.class).create("prod-share", world.org, null, "Prod", "copy",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("prod-db", "sql_query",
              "READ_ONLY")), null, "confirm", null, null)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("remote access");
    }
  }

  /** Adds a received copy as the person does: what its review showed. */
  private static TeamCopy.Added add(ReceivedShares received, String grant, String slug) {
    ObjectNode shown = received.copyPreview(grant);
    return received.addCopy(grant, slug, shown.path("version").asLong(), shown.path("hash").asString());
  }

  private static String lease(String org, TeamAccounts signer, String grant, long seq, Instant until, Instant iat) {
    return Statements.sign(signer.key(), Statements.Type.LEASE, org, null, TeamsJson.object()
        .put("grant", grant).put("seq", seq).put("until", until.getEpochSecond()), iat, new SecureRandom()).jws();
  }

  /** Applies the version of the copy of {@code grant} that waits for review, as the person does: its connection. */
  private static String update(ReceivedShares received, Shares.Grant grant) {
    TeamCopy.State waiting = copy(received, grant);
    return received.updateCopy(grant.id(), waiting.version(), waiting.hash()).connections().getFirst();
  }

  /** The state of the copy of {@code grant} on the recipient's computer. */
  private static TeamCopy.State copy(ReceivedShares received, Shares.Grant grant) {
    return received.list().stream().filter(r -> r.id().equals(grant.id())).findFirst().orElseThrow().copy();
  }

  /** A pasted kubeconfig whose one context, dev, signs in to the API server {@code server} with {@code token}. */
  private static String kubeconfig(String server, boolean insecure, String token) {
    return """
        apiVersion: v1
        kind: Config
        current-context: dev
        clusters:
        - name: dev
          cluster: {server: "%s"%s}
        contexts:
        - name: dev
          context: {cluster: dev, user: dev}
        users:
        - name: dev
          user: {token: %s}
        """.formatted(server, insecure ? ", insecure-skip-tls-verify: true" : "", token);
  }

  private static String secret(TestCore core, ConnectionConfigs.Stored stored) {
    return secret(core, stored, "/credentials/password");
  }

  private static String secret(TestCore core, ConnectionConfigs.Stored stored, String field) {
    Taint taint = new Taint();
    try (var resolver = core.bean(SecretService.class).resolver(SecretOwner.connection(stored.id()),
        stored.secretIds().keySet(), taint); var s = resolver.secret(field)) {
      return s.unsafeString();
    } catch (Exception e) {
      return null;
    } finally {
      taint.clear();
    }
  }

  private static ObjectNode payload(String jws) {
    return TeamsJson.parseObject(com.gaterook.teams.protocol.Jws.parse(jws, 16384).payload(), 16384, "statement");
  }
}
