package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connector.api.Env;
import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.connections.ConnectionService;
import com.gaterook.core.connections.SecretInput;
import com.gaterook.core.endpoints.EndpointConnections;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.endpoints.EndpointTools;
import com.gaterook.core.platform.Caller;
import com.gaterook.core.platform.PrincipalStatus;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.PeerIngress;
import com.gaterook.core.teams.internal.PeerSession;
import com.gaterook.core.teams.internal.PeerSessions;
import com.gaterook.core.teams.internal.TeamPrincipals;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.FakeConnectors;
import com.gaterook.testfixtures.TestCore;
import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Remote access from the host's side (docs/teams.md §7), end to end over real GSP/1 sessions: the host shares an
 * endpoint, verifies a teammate's request itself, approves it, and the teammate's GateRook (played by these tests)
 * fetches the signed catalog and calls tools through an in-memory link.
 */
class RemoteAccessHostIT {

  private static final String DTLS_HOST = "sha-256 " + "AA:".repeat(31) + "AA";
  private static final String DTLS_PEER = "sha-256 " + "BB:".repeat(31) + "BB";

  @Test
  void aTeammateCallsOnlyTheOfferedToolsUntilTheGrantIsRevoked() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-host")) {
      world.signIn(core, "alice");
      endpoint(core, "stage-share", "stage-db");
      Shares shares = core.bean(Shares.class);

      Shares.Share share = shares.create("stage-share", world.org, null, "Stage analytics", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("stage-db", "sql_query",
              "READ_ONLY")), "anytime", "confirm", "host", null);
      assertThat(world.offers).containsKey(share.id());
      assertThat(share.newTools()).as("everything that is on was decided about").isEmpty();
      assertThat(share.toolAccess()).containsExactly(new Shares.ToolAccess("stage-db", "sql_query", Mode.READ_ONLY));
      assertThatThrownBy(() -> shares.create("stage-share", world.org, null, "x", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("stage-db", "sql_drop",
              "READ_ONLY")), null, null, null, null)).isInstanceOf(ProblemException.class);

      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_bob000000001");
      DeviceKey mallory = DeviceKey.generate(world.random);
      world.request(share.id(), mallory, "mallory", "req_mal000000001");
      List<Shares.Request> requests = shares.requests(share.id());
      Shares.Request fromBob = requests.stream().filter(r -> r.id().equals("req_bob000000001")).findFirst()
          .orElseThrow();
      assertThat(fromBob.email()).isEqualTo("bob@acme.test");
      assertThat(fromBob.external()).isFalse();
      assertThat(fromBob.newDevice()).isTrue();
      assertThat(fromBob.problem()).isNull();
      assertThat(fromBob.securityCode()).matches("\\d{5}( \\d{5}){9}");
      assertThat(requests.stream().filter(r -> r.id().equals("req_mal000000001")).findFirst().orElseThrow()
          .problem()).as("an address the share never invited").contains("wasn't invited");
      assertThat(core.jdbc().queryForObject("select count(*) from team_pin", Integer.class))
          .as("looking at requests pins nobody").isZero();
      TeamInbox.Inbox inbox = core.bean(TeamInbox.class).inbox(true);
      assertThat(inbox.requests()).extracting(Shares.Request::id).containsExactlyInAnyOrder("req_bob000000001",
          "req_mal000000001");
      assertThat(inbox.count()).as("only the request that can be approved counts").isEqualTo(1);
      assertThat(inbox.complete()).isTrue();
      assertThatThrownBy(() -> approve(core, share.id(), "req_mal000000001"))
          .isInstanceOf(ProblemException.class).hasMessageContaining("wasn't invited");
      assertThat(world.approvals).isEmpty();

      Shares.Grant grant = approve(core, share.id(), "req_bob000000001");
      assertThat(grant.id()).matches("gr_[A-Za-z0-9_-]{22}");
      assertThatThrownBy(() -> shares.approve(share.id(), "req_bob000000001", fromBob.device(), fromBob.email()))
          .as("an approved request waits no more").isInstanceOf(ProblemException.class)
          .hasMessageContaining("isn't waiting any more");
      // Even a service that still lists it as waiting gets no second approval.
      world.requests.get(share.id()).forEach(x -> ((ObjectNode) x).put("state", "pending"));
      assertThatThrownBy(() -> shares.approve(share.id(), "req_bob000000001", fromBob.device(), fromBob.email()))
          .as("a request is approved once").isInstanceOf(ProblemException.class)
          .hasMessageContaining("approved before");
      String hostDevice = core.bean(Teams.class).status().device().id();
      ECPublicKey hostKey = world.deviceKeys.get(hostDevice);
      Statements.Statement approval = Statements.verify(world.approvals.get(grant.id()), Statements.Type.APPROVAL,
          id -> id.equals(hostDevice) ? hostKey : null);
      assertThat(approval.payload().get("grant").asString()).isEqualTo(grant.id());
      assertThat(approval.payload().get("recipient").get("device").asString()).isEqualTo(bob.id());
      assertThat(approval.payload().get("terms").get("approvals").asString()).isEqualTo("host");
      String catalogHash = approval.payload().get("catalogHash").asString();

      PeerSession peer = connect(core, world, grant.id(), bob, hostDevice, hostKey, "ps_session00000000000001");
      JsonNode catalog = peer.request(TeamsJson.object().put("t", "catalog.get"), Duration.ofSeconds(10));
      assertThat(catalog.path("t").asString()).isEqualTo("catalog");
      byte[] body = B64.decode(catalog.get("body").asString(), 8 * 1024 * 1024, "body");
      assertThat(B64.encode(Hashes.sha256(body))).as("the catalog the approval named").isEqualTo(catalogHash);
      Statements.Statement catalogStatement = Statements.verify(catalog.get("statement").asString(),
          Statements.Type.CATALOG, id -> id.equals(hostDevice) ? hostKey : null);
      assertThat(catalogStatement.payload().get("hash").asString()).isEqualTo(catalogHash);
      List<String> tools = new ArrayList<>();
      TeamsJson.MAPPER.readTree(body).get("tools").forEach(t -> tools.add(t.get("name").asString()));
      assertThat(tools).contains("sql_query", "list_connections", "describe_connection")
          .doesNotContain("sql_execute", "submit_connection_import", "connection_import_schema", "approval_card");

      JsonNode read = rpc(peer, "tools/call", call("stage-db", "sql_query", "select 1"));
      assertThat(read.path("t").asString()).isEqualTo("rpc");
      assertThat(read.path("response").path("result").path("isError").asBoolean(false)).as(read.toString())
          .isFalse();
      List<Map<String, Object>> audit = core.jdbc().queryForList(
          "select principal_kind, ingress, token_label from tool_call where tool_name = 'sql_query'");
      assertThat(audit).isNotEmpty().allSatisfy(row -> {
        assertThat(row.get("principal_kind")).isEqualTo("TEAM_PEER");
        assertThat(row.get("ingress")).isEqualTo("TEAM_PEER");
        assertThat(row.get("token_label")).as("the address the teammate's identity provider vouched for")
            .isEqualTo("bob@acme.test");
      });

      JsonNode write = rpc(peer, "tools/call", call("stage-db", "sql_execute", "delete from t"));
      assertThat(write.toString()).as("a tool the share didn't offer").doesNotContain("\"isError\":false");
      JsonNode importTool = rpc(peer, "tools/call", TeamsJson.object().put("name", "submit_connection_import")
          .set("arguments", TeamsJson.object()));
      assertThat(importTool.path("response").has("error")).as(importTool.toString()).isTrue();
      JsonNode resources = rpc(peer, "resources/list", TeamsJson.object());
      assertThat(resources.path("response").path("error").path("code").asInt()).isEqualTo(-32601);
      ObjectNode legacy = TeamsJson.object().put("t", "rpc");
      legacy.set("request", TeamsJson.object().put("jsonrpc", "2.0").put("id", 9).put("method", "initialize")
          .set("params", TeamsJson.object().put("protocolVersion", "2025-11-25")));
      assertThat(peer.request(legacy, Duration.ofSeconds(10)).path("response").has("error"))
          .as("teammates speak the current revision only").isTrue();

      // An endpoint its own clients reach in the older revision only is still shared: the teammate's GateRook and
      // the host speak the current one between themselves.
      EndpointService endpoints = core.bean(EndpointService.class);
      endpoints.updateSettings("stage-share", new EndpointService.SettingsUpdate(null, null, null, null,
          TestCore.json("{\"revisions\":[\"2025-11-25\"],\"approvalDelivery\":\"auto\"}"), null, null),
          endpoints.get("stage-share").version(), "test");
      assertThat(peer.request(TeamsJson.object().put("t", "catalog.get"), Duration.ofSeconds(10)).path("t")
          .asString()).as("the catalog of an endpoint on the older revision").isEqualTo("catalog");
      assertThat(rpc(peer, "tools/call", call("stage-db", "sql_query", "select 3")).path("response").path("result")
          .path("isError").asBoolean(true)).isFalse();

      PrincipalStatus principals = core.bean(TeamPrincipals.class);
      assertThat(principals.revoked(Caller.Kind.TEAM_PEER, grant.id())).isFalse();
      shares.revokeGrant(grant.id());
      assertThat(world.revocations).contains(grant.id());
      assertThat(principals.revoked(Caller.Kind.TEAM_PEER, grant.id())).isTrue();
      awaitClosed(peer);
      assertThatThrownBy(() -> rpc(peer, "tools/list", TeamsJson.object())).isInstanceOf(IllegalStateException.class);
      assertThatThrownBy(() -> core.bean(PeerSessions.class).respond("ps_session00000000000002", grant.id(),
          DTLS_HOST, DTLS_PEER, TeamWorld.Pipe.pair()[0])).as("no new session for a revoked grant")
          .isInstanceOf(IllegalStateException.class);
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void theStricterOfTheHostsModeAndTheSharesCeilingDecides() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-ceilings")) {
      world.signIn(core, "alice");
      endpoint(core, "dev-share", "dev-db");
      // The host lets its own agents run anything on dev-db without approval.
      mode(core, "dev-share", "dev-db", "sql_query", Mode.BYPASS);
      mode(core, "dev-share", "dev-db", "sql_execute", Mode.BYPASS);
      Shares shares = core.bean(Shares.class);
      Shares.Share share = shares.create("dev-share", world.org, null, "Dev", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("dev-db", "sql_query", "APPROVAL"),
              new Shares.Offered("dev-db", "sql_execute", "READ_ONLY")), "anytime", "confirm", "host", null);
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_bob000000002");
      Shares.Grant grant = approve(core, share.id(), "req_bob000000002");
      String hostDevice = core.bean(Teams.class).status().device().id();
      PeerSession peer = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000003");
      int before = FakeConnectors.EXECUTIONS.size();

      // Ceiling Approval over the host's Bypass: even a read waits for the host.
      JsonNode read = rpc(peer, "tools/call", call("dev-db", "sql_query", "select 'ceiling'"));
      assertThat(read.toString()).contains("pending");
      // Ceiling Read only over the host's Bypass: a change waits for the host.
      JsonNode write = rpc(peer, "tools/call", call("dev-db", "sql_execute", "delete from ceiling"));
      assertThat(write.toString()).contains("pending");
      assertThat(FakeConnectors.EXECUTIONS).as("nothing ran without the host").hasSize(before);
      assertThat(core.jdbc().queryForObject("select count(*) from approval where principal_kind = 'TEAM_PEER' "
          + "and status = 'pending' and principal_id = ?", Integer.class, grant.id())).isEqualTo(2);

      // The host's own stricter mode wins over a looser ceiling.
      mode(core, "dev-share", "dev-db", "sql_query", Mode.APPROVAL);
      Shares.Share loose = shares.create("dev-share", world.org, null, "Dev loose", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("dev-db", "sql_query", "BYPASS")), "anytime", "confirm", "host", null);
      assertThat(loose.toolAccess()).containsExactly(new Shares.ToolAccess("dev-db", "sql_query", Mode.APPROVAL));
      world.request(loose.id(), bob, "bob", "req_bob000000003");
      // The prompt counts what may run without approval by the ceilings: the host may set its own mode to Bypass
      // later, which asks nobody.
      assertThat(core.bean(TeamActions.class).describe(new TeamActions.Action("approve-request", loose.id(),
          "req_bob000000003", null, null, null, null, null, null)).text()).contains("1 tool of endpoint dev-share (dev) "
              + "and the endpoint's own tools, 1 without approval");
      Shares.Grant second = approve(core, loose.id(), "req_bob000000003");
      PeerSession other = connect(core, world, second.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000004");
      assertThat(rpc(other, "tools/call", call("dev-db", "sql_query", "select 'own mode'")).toString())
          .contains("pending");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);

      // Revoking the grant rejects what its teammate still waits for.
      shares.revokeGrant(grant.id());
      assertThat(core.jdbc().queryForObject("select count(*) from approval where principal_id = ? "
          + "and status = 'pending'", Integer.class, grant.id())).isZero();
      assertThat(core.jdbc().queryForObject("select count(*) from approval where principal_id = ? "
          + "and status = 'rejected'", Integer.class, grant.id())).isEqualTo(2);
      awaitClosed(peer);

      // Signing out ends every session; the share itself stays for the next sign-in of the same account.
      assertThat(other.open()).isTrue();
      core.bean(Teams.class).signOut(false);
      awaitClosed(other);
      assertThatThrownBy(() -> core.bean(PeerSessions.class).respond("ps_session00000000000005", second.id(),
          DTLS_HOST, DTLS_PEER, TeamWorld.Pipe.pair()[0])).isInstanceOf(IllegalStateException.class)
          .hasMessageContaining("signed in");
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void whenOnlyTheRecipientApprovesTheHostRunsWhatArrives() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-unmanaged")) {
      world.signIn(core, "alice");
      endpoint(core, "open-share", "open-db");
      Shares shares = core.bean(Shares.class);
      // On the host sql_execute waits for approval; the share leaves approvals to the recipient.
      Shares.Share share = shares.create("open-share", world.org, null, "Open", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("open-db", "sql_execute", "READ_ONLY")), "anytime", "auto", "recipient", null);
      assertThat(share.approvals()).isEqualTo("recipient");
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_bob000000004");
      assertThat(core.bean(TeamActions.class).describe(new TeamActions.Action("approve-request", share.id(),
          "req_bob000000004", null, null, null, null, null, null)).text()).isEqualTo("share “Open” with "
              + "bob@acme.test: 1 tool of endpoint open-share (dev) and the endpoint's own tools, all without your "
              + "approval; they connect at any "
              + "time; tools added later are shared automatically");
      Shares.Grant grant = approve(core, share.id(), "req_bob000000004");
      String hostDevice = core.bean(Teams.class).status().device().id();
      PeerSession peer = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000006");

      int before = FakeConnectors.EXECUTIONS.size();
      // A teammate's GateRook that doesn't say it knows it approves (it holds an earlier catalog) runs nothing.
      JsonNode unaware = rpc(peer, "tools/call", call("open-db", "sql_execute", "update t set a = 0"));
      assertThat(unaware.path("code").asString()).isEqualTo("terms-changed");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);
      JsonNode catalog = peer.request(TeamsJson.object().put("t", "catalog.get"), Duration.ofSeconds(10));
      JsonNode listed = TeamsJson.MAPPER.readTree(B64.decode(catalog.get("body").asString(), 8 * 1024 * 1024,
          "body"));
      assertThat(listed.path("approvals").asString()).isEqualTo("recipient");
      assertThat(listed.path("recipientApproves")).extracting(JsonNode::asString).contains("sql_execute");
      // One that knows, but whose person didn't approve this call (its catalog said someone else would): nothing runs.
      JsonNode unapproved = rpc(peer, "tools/call", call("open-db", "sql_execute", "update t set a = 9"), "recipient",
          false);
      assertThat(unapproved.path("code").asString()).isEqualTo("terms-changed");
      JsonNode viaCallTool = rpc(peer, "tools/call", TeamsJson.object().put("name", "call_tool").set("arguments",
          TeamsJson.object().put("name", "sql_execute").set("arguments", TeamsJson.object()
              .put("connection", "open-db").put("sql", "update t set a = 8"))), "recipient", false);
      assertThat(viaCallTool.path("code").asString()).as("nor by the gateway's own call_tool").isEqualTo("terms-changed");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);
      JsonNode write = rpc(peer, "tools/call", call("open-db", "sql_execute", "update t set a = 1"), "recipient");
      assertThat(write.path("response").path("result").path("isError").asBoolean(true)).as(write.toString())
          .isFalse();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      assertThat(FakeConnectors.EXECUTIONS.getLast().sql()).isEqualTo("update t set a = 1");
      assertThat(core.jdbc().queryForObject("select count(*) from approval where principal_id = ?", Integer.class,
          grant.id())).as("the host was asked nothing").isZero();

      // A tool the host left out when sharing stays out, whoever approves.
      JsonNode read = rpc(peer, "tools/call", call("open-db", "sql_query", "select 2"), "recipient");
      assertThat(read.toString()).as("left out when the share was made").doesNotContain("\"isError\":false");

      // The host takes approvals back: open sessions end, so that the teammate's GateRook reads the terms again,
      // and the same change now waits for the host, whatever the teammate's GateRook still believes.
      shares.update(share.id(), "host", null, null);
      awaitClosed(peer);
      PeerSession again = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000016");
      assertThat(rpc(again, "tools/call", call("open-db", "sql_execute", "update t set a = 2"), "recipient")
          .toString()).contains("pending");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      assertThat(world.problems).isEmpty();
    }
  }

  /**
   * {@code describe_connection} signs in to a connection and reads it with nobody's approval: for a teammate only
   * through a shared tool that is Read only, and it never shows a teammate the connection's settings (§7).
   */
  @Test
  void describingASharedConnectionNeedsAReadOnlyToolAndShowsNoSettings() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-describe")) {
      world.signIn(core, "alice");
      endpoint(core, "desc-share", "held-db");
      ObjectNode config = TestCore.config("db.test");
      ((ObjectNode) config.get("connection")).put("note", "orders replica 7");
      core.bean(ConnectionService.class).create("read-db", "pgfake", Env.DEV, config, Map.of(
          "/credentials/password", SecretInput.local("pw-read-db-0123".toCharArray())), "test");
      core.bean(EndpointConnections.class).add("desc-share", "read-db", null);
      // On the host every tool of held-db waits for a person; sql_query of read-db reads at once.
      mode(core, "desc-share", "held-db", "sql_query", Mode.APPROVAL);
      Shares shares = core.bean(Shares.class);
      Shares.Share share = shares.create("desc-share", world.org, null, "Describe", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("held-db", "sql_query", "READ_ONLY"),
              new Shares.Offered("read-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "recipient", null);
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_bob000000021");
      Shares.Grant grant = approve(core, share.id(), "req_bob000000021");
      String hostDevice = core.bean(Teams.class).status().device().id();
      PeerSession peer = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000021");

      // The recipient's person approves each call of held-db's tool; nobody approves a description.
      JsonNode held = rpc(peer, "tools/call", describe("held-db"), "recipient", false);
      assertThat(held.path("response").path("result").path("isError").asBoolean()).as(held.toString()).isTrue();
      assertThat(held.toString()).contains("waits for approval");
      JsonNode read = rpc(peer, "tools/call", describe("read-db"), "recipient", false);
      JsonNode described = read.path("response").path("result");
      assertThat(described.path("isError").asBoolean(true)).as(read.toString()).isFalse();
      assertThat(described.path("structuredContent").has("settings")).as("its settings").isFalse();
      assertThat(described.path("structuredContent").has("credentials")).as("which credentials it holds")
          .isFalse();
      assertThat(read.toString()).doesNotContain("orders replica 7");
      assertThat(world.problems).isEmpty();
    }
  }

  /**
   * A teammate reads only what the share offers (§7): a tool its connector words for every SSH connection of the
   * endpoint names the shared one alone, and server/discover carries nothing the host wrote for its own agents.
   */
  @Test
  void aTeammateReadsNothingOfWhatTheShareLeavesOut() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-own-words")) {
      world.signIn(core, "alice");
      core.connection("ssh-shared", "sshfake", Env.DEV, "shared.test");
      core.connection("ssh-other", "sshfake", Env.DEV, "other.test");
      EndpointService endpoints = core.bean(EndpointService.class);
      endpoints.create("ops-share", null, EndpointService.StartFrom.EMPTY, null);
      core.bean(EndpointConnections.class).add("ops-share", "ssh-shared", null);
      core.bean(EndpointConnections.class).add("ops-share", "ssh-other", null);
      endpoints.updateSettings("ops-share", new EndpointService.SettingsUpdate(null, null,
          "Restart billing on ssh-other with its restart runbook.", null, null, null, null),
          endpoints.get("ops-share").version(), "test");
      EndpointSnapshot own = core.bean(EndpointSnapshotService.class).bySlug("ops-share").orElseThrow();
      assertThat(own.pairs()).as("the host's own agents read ssh_run of ssh-shared worded for both")
          .anySatisfy(p -> assertThat(p.connectionName() + " " + p.tool().name() + " " + p.tool().description())
              .startsWith("ssh-shared ssh_run ").contains("ssh-other"));
      Shares.Share share = core.bean(Shares.class).create("ops-share", world.org, null, "Ops", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("ssh-shared", "ssh_run",
              "READ_ONLY")), "anytime", "confirm", "host", null);
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_bob000000022");
      Shares.Grant grant = approve(core, share.id(), "req_bob000000022");
      String hostDevice = core.bean(Teams.class).status().device().id();
      PeerSession peer = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000022");

      JsonNode catalog = peer.request(TeamsJson.object().put("t", "catalog.get"), Duration.ofSeconds(10));
      String listed = new String(B64.decode(catalog.get("body").asString(), 8 * 1024 * 1024, "body"),
          java.nio.charset.StandardCharsets.UTF_8);
      assertThat(listed).contains("ssh_run", "ssh-shared").doesNotContain("ssh-other");
      assertThat(rpc(peer, "tools/list", TeamsJson.object()).toString()).contains("ssh_run")
          .doesNotContain("ssh-other");
      JsonNode discover = rpc(peer, "server/discover", TeamsJson.object());
      assertThat(discover.path("response").path("result").path("instructions").asString()).as(discover.toString())
          .contains("ops-share").doesNotContain("Restart billing");
      // A teammate who names the connection the share left out reaches none of it: not its tool, not its description.
      int ran = FakeConnectors.EXECUTIONS.size();
      ObjectNode run = TeamsJson.object().put("name", "ssh_run");
      run.set("arguments", TeamsJson.object().put("connection", "ssh-other").put("runbook", "restart"));
      JsonNode refused = rpc(peer, "tools/call", run);
      assertThat(refused.path("response").path("result").path("isError").asBoolean()).as(refused.toString()).isTrue();
      assertThat(refused.toString()).contains("Available: ssh-shared.").doesNotContain("other.test");
      JsonNode described = rpc(peer, "tools/call", describe("ssh-other"));
      assertThat(described.toString()).as(described.toString()).doesNotContain("other.test")
          .doesNotContain("\"isError\":false");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(ran);
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void onlyWhatThePersonConfirmedRuns() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-confirmed")) {
      world.signIn(core, "alice");
      endpoint(core, "conf-share", "conf-db");
      Shares shares = core.bean(Shares.class);
      TeamActions actions = core.bean(TeamActions.class);
      Shares.Share share = shares.create("conf-share", world.org, null, "Confirmed", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false), new Shares.Invitee("carol@acme.test", false)),
          List.of(new Shares.Offered("conf-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null);
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_swap00000001");
      TeamActions.Action approve = new TeamActions.Action("approve-request", share.id(), "req_swap00000001", null,
          null, null, null, null, null);
      TeamActions.Described shown = actions.describe(approve);
      assertThat(shown.text()).as("the words stand for the share's terms, not only its title")
          .isEqualTo("share “Confirmed” with bob@acme.test: 1 tool of endpoint conf-share (dev) and the endpoint's "
              + "own tools; they connect at any time");
      assertThatThrownBy(() -> actions.run(approve, null)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("changed while");
      assertThatThrownBy(() -> actions.run(approve, "AAAA")).isInstanceOf(ProblemException.class);

      // The Team Service answers the same request id with Carol's request: other words than the person confirmed.
      DeviceKey carol = DeviceKey.generate(world.random);
      world.requests.remove(share.id());
      world.request(share.id(), carol, "carol", "req_swap00000001");
      assertThatThrownBy(() -> actions.run(approve, shown.confirmed())).isInstanceOf(ProblemException.class)
          .hasMessageContaining("changed while");
      // Another device of Bob's under the same id: the same words, but not the device the person confirmed.
      DeviceKey other = DeviceKey.generate(world.random);
      world.requests.remove(share.id());
      world.request(share.id(), other, "bob", "req_swap00000001");
      assertThat(actions.describe(approve).text()).isEqualTo(shown.text());
      assertThatThrownBy(() -> actions.run(approve, shown.confirmed())).isInstanceOf(ProblemException.class)
          .hasMessageContaining("changed while");
      assertThatThrownBy(() -> shares.approve(share.id(), "req_swap00000001", bob.id(), "bob@acme.test"))
          .isInstanceOf(ProblemException.class).hasMessageContaining("changed while");
      assertThat(world.approvals).as("nothing was approved").isEmpty();
      assertThat(core.jdbc().queryForObject("select count(*) from team_pin", Integer.class)).isZero();
      assertThat(core.jdbc().queryForObject("select count(*) from team_grant", Integer.class)).isZero();

      // The request is back. Confirm it against the current organization history.
      world.requests.remove(share.id());
      world.request(share.id(), bob, "bob", "req_swap00000001");
      Shares.Grant grant = (Shares.Grant) actions.run(approve, actions.describe(approve).confirmed());
      assertThat(world.approvals).containsKey(grant.id());
      String hostDevice = core.bean(Teams.class).status().device().id();
      PeerSession peer = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000007");

      // The host adds a connection: its tools wait for the host's confirmation, then join with Read only.
      core.connection("conf-db-2", "pgfake", Env.DEV, "db2.test");
      core.bean(EndpointConnections.class).add("conf-share", "conf-db-2", null);
      assertThat(rpc(peer, "tools/call", call("conf-db-2", "sql_query", "select 3")).toString())
          .as("not shared yet").doesNotContain("\"isError\":false");
      TeamActions.Action more = new TeamActions.Action("share-new-tools", share.id(), null, null, null, null, null, null, null);
      TeamActions.Described tools = actions.describe(more);
      assertThat(tools.text()).startsWith("share ").contains(" more tools of “Confirmed” with 1 person: ")
          .contains(" on conf-db-2");
      // One more connection appears before the person answers: the confirmation covered other tools.
      core.connection("conf-db-3", "pgfake", Env.DEV, "db3.test");
      core.bean(EndpointConnections.class).add("conf-share", "conf-db-3", null);
      assertThatThrownBy(() -> actions.run(more, tools.confirmed())).isInstanceOf(ProblemException.class)
          .hasMessageContaining("changed while");
      assertThat(rpc(peer, "tools/call", call("conf-db-2", "sql_query", "select 3")).toString())
          .doesNotContain("\"isError\":false");
      actions.run(more, actions.describe(more).confirmed());
      int before = FakeConnectors.EXECUTIONS.size();
      JsonNode read = rpc(peer, "tools/call", call("conf-db-3", "sql_query", "select 3"));
      assertThat(read.path("response").path("result").path("isError").asBoolean(true)).as(read.toString()).isFalse();
      assertThat(rpc(peer, "tools/call", call("conf-db-3", "sql_execute", "delete from new_tools")).toString())
          .as("a change through a tool that joined later waits for the host").contains("pending");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      assertThatThrownBy(() -> actions.describe(more)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("already shares every tool");

      // Loosening a share is confirmed too; a confirmation is good for the change it described only.
      TeamActions.Action loosen = new TeamActions.Action("share-settings", share.id(), null, null, "recipient",
          "ask", null, null, null);
      TeamActions.Described settings = actions.describe(loosen);
      assertThat(settings.text()).isEqualTo("change “Confirmed”: teammates' calls run on this computer without "
          + "your approval; people ask you before each use");
      assertThatThrownBy(() -> actions.run(new TeamActions.Action("share-settings", share.id(), null, null,
          "recipient", null, "auto", null, null), settings.confirmed())).isInstanceOf(ProblemException.class);
      Shares.Share changed = (Shares.Share) actions.run(loosen, settings.confirmed());
      assertThat(changed.approvals()).isEqualTo("recipient");
      assertThat(changed.access()).isEqualTo("ask");
      assertThatThrownBy(() -> actions.run(loosen, settings.confirmed())).as("nothing left to change")
          .isInstanceOf(ProblemException.class).hasMessageContaining("already has these settings");
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void aRequestToOpenAccessIsListedOnlyWhileItHasSomethingToDecide() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-window-requests")) {
      world.signIn(core, "alice");
      endpoint(core, "ask-share", "ask-db");
      Shares shares = core.bean(Shares.class);
      Shares.Share share = shares.create("ask-share", world.org, null, "Ask first", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("ask-db", "sql_query", "READ_ONLY")), "ask", "confirm", "host", null);
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_bob000000011");
      Shares.Grant grant = approve(core, share.id(), "req_bob000000011");
      String hostDevice = core.bean(Teams.class).status().device().id();
      PeerSession peer = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000011");

      // Bob asks; the host's list names him by the address his identity provider vouched for.
      assertThat(peer.request(TeamsJson.object().put("t", "window.request"), Duration.ofSeconds(5)).path("state")
          .asString()).isEqualTo("pending");
      assertThat(shares.windowRequests()).singleElement().satisfies(w -> assertThat(w.person())
          .isEqualTo("bob@acme.test"));

      // "Not now": the call that keeps asking is told so, and the request isn't listed again.
      shares.closeWindow(grant.id());
      awaitClosed(peer);
      PeerSession again = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000012");
      assertThat(again.request(TeamsJson.object().put("t", "window.request"), Duration.ofSeconds(5)).path("state")
          .asString()).isEqualTo("declined");
      assertThat(shares.windowRequests()).isEmpty();

      // A request of a share that no longer asks has nothing left to decide.
      core.bean(PeerIngress.class).windowDecided(grant.id());
      assertThat(again.request(TeamsJson.object().put("t", "window.request"), Duration.ofSeconds(5)).path("state")
          .asString()).isEqualTo("pending");
      assertThat(shares.windowRequests()).hasSize(1);
      shares.update(share.id(), null, "anytime", null);
      assertThat(shares.windowRequests()).isEmpty();
    }
  }

  @Test
  void givingAccessBackIsConfirmedAndEveryEndingStopsWhatWaits() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-endings")) {
      world.signIn(core, "alice");
      endpoint(core, "ask-share", "ask-db");
      Shares shares = core.bean(Shares.class);
      TeamActions actions = core.bean(TeamActions.class);
      PrincipalStatus principals = core.bean(TeamPrincipals.class);
      Shares.Share share = shares.create("ask-share", world.org, null, "Ask first", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("ask-db", "sql_query", "READ_ONLY"),
              new Shares.Offered("ask-db", "sql_execute", "READ_ONLY")), "ask", "confirm", "host", null);
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_bob000000005");
      Shares.Grant grant = approve(core, share.id(), "req_bob000000005");
      String hostDevice = core.bean(Teams.class).status().device().id();
      PeerSession peer = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000008");

      // Ask me each time: nothing is called before the host opens access, and opening it is a confirmed action.
      assertThat(rpc(peer, "tools/call", call("ask-db", "sql_query", "select 1")).path("code").asString())
          .isEqualTo("window-closed");
      assertThat(principals.revoked(Caller.Kind.TEAM_PEER, grant.id())).as("no call may run while access is closed")
          .isTrue();
      TeamActions.Action open = new TeamActions.Action("open-window", null, null, null, null, null, null, grant.id(),
          "1h");
      TeamActions.Described shown = actions.describe(open);
      assertThat(shown.text()).isEqualTo("let bob@acme.test use “Ask first” through this computer for 1 hour");
      assertThatThrownBy(() -> actions.run(new TeamActions.Action("open-window", null, null, null, null, null, null,
          grant.id(), "forever"), shown.confirmed())).as("confirmed for an hour, not for good")
          .isInstanceOf(ProblemException.class);
      actions.run(open, shown.confirmed());
      assertThat(principals.revoked(Caller.Kind.TEAM_PEER, grant.id())).isFalse();
      JsonNode read = rpc(peer, "tools/call", call("ask-db", "sql_query", "select 1"));
      assertThat(read.path("response").path("result").path("isError").asBoolean(true)).as(read.toString()).isFalse();

      // A change waits for the host; closing access rejects it and the session, so a later approval starts nothing.
      assertThat(rpc(peer, "tools/call", call("ask-db", "sql_execute", "delete from asked")).toString())
          .contains("pending");
      shares.closeWindow(grant.id());
      assertThat(core.jdbc().queryForObject("select count(*) from approval where principal_id = ? "
          + "and status = 'rejected'", Integer.class, grant.id())).isEqualTo(1);
      awaitClosed(peer);
      assertThat(principals.revoked(Caller.Kind.TEAM_PEER, grant.id())).isTrue();

      // Pausing is the page's; resuming gives access back, so it is confirmed, with the share's terms.
      actions.run(open, actions.describe(open).confirmed());
      PeerSession again = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000009");
      assertThat(rpc(again, "tools/call", call("ask-db", "sql_execute", "delete from paused")).toString())
          .contains("pending");
      shares.pause(share.id());
      awaitClosed(again);
      assertThat(core.jdbc().queryForObject("select count(*) from approval where principal_id = ? "
          + "and status = 'rejected'", Integer.class, grant.id())).isEqualTo(2);
      // A pause ends nothing: the gate answers that the share isn't available now, never that the grant ended.
      assertThat(core.bean(com.gaterook.core.teams.internal.GrantGate.class).refusal(grant.id(), false))
          .contains(com.gaterook.core.teams.internal.GrantGate.Refusal.SHARE_UNAVAILABLE);
      // The teammate is told what happened: the share was paused, nothing ran (docs/teams.md §7).
      assertThat(core.jdbc().queryForList("select error from approval where principal_id = ? and status = 'rejected'",
          String.class, grant.id())).contains("“Ask first” was paused by the person who shared it. Not executed.");
      assertThat(principals.revoked(Caller.Kind.TEAM_PEER, grant.id())).isTrue();
      TeamActions.Action resume = new TeamActions.Action("resume-share", share.id(), null, null, null, null, null,
          null, null);
      assertThat(actions.describe(resume).text()).isEqualTo("resume “Ask first” for 1 person: 2 tools of endpoint "
          + "ask-share (dev) and the endpoint's own tools; they ask before each use");
      actions.run(resume, actions.describe(resume).confirmed());
      assertThat(principals.revoked(Caller.Kind.TEAM_PEER, grant.id())).isFalse();
      assertThatThrownBy(() -> actions.describe(resume)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("isn't paused");

      // Deleting the endpoint ends its share, in a row that still verifies, and the Team Service is told.
      core.bean(EndpointService.class).delete("ask-share", "ask-share", "test");
      Shares.Share ended = shares.list().stream().filter(x -> x.id().equals(share.id())).findFirst().orElseThrow();
      assertThat(ended.state()).isEqualTo("revoked");
      assertThat(ended.endpoint()).isNull();
      assertThat(ended.grants()).allSatisfy(g -> assertThat(g.state()).isEqualTo("revoked"));
      long deadline = System.currentTimeMillis() + 5000;
      while (!world.revocations.contains(share.id()) && System.currentTimeMillis() < deadline) {
        Thread.sleep(20);
      }
      assertThat(world.revocations).contains(share.id());

      // In production the host always approves: leaving approvals to the recipient is refused there.
      core.connection("live-db", "pgfake", Env.PROD, "db.test");
      EndpointService endpoints = core.bean(EndpointService.class);
      endpoints.create("live-share", null, EndpointService.StartFrom.EMPTY, null);
      core.bean(EndpointConnections.class).add("live-share", "live-db", null);
      assertThatThrownBy(() -> shares.create("live-share", world.org, null, "Live", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("live-db", "sql_query",
              "READ_ONLY")), "ask", "confirm", "recipient", null)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("production");
      Shares.Share live = shares.create("live-share", world.org, null, "Live", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("live-db", "sql_query",
              "READ_ONLY")), "ask", "confirm", "host", null);
      assertThatThrownBy(() -> shares.update(live.id(), "recipient", null, null))
          .isInstanceOf(ProblemException.class).hasMessageContaining("production");
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void whatTheTeamServiceIsToldIsWhatItChecks() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-contract")) {
      world.signIn(core, "alice");
      endpoint(core, "gone-share", "gone-db");
      Shares shares = core.bean(Shares.class);
      Organizations orgs = core.bean(Organizations.class);
      Teams teams = core.bean(Teams.class);

      // An admin removes a member: a signed entry of the organization's history names them by the identity
      // provider's key, which every computer that reads the history checks, never by the Team Service's id for
      // them.
      world.enroll(DeviceKey.generate(world.random), "bob");
      core.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      String bobsId = Organizations.memberId("test:bob");
      orgs.removeMember(world.org, bobsId);
      assertThat(world.logs.state(world.org).member("test:bob")).isFalse();
      assertThatThrownBy(() -> orgs.removeMember(world.org, bobsId)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("isn't a member");

      // The deadline passed while this computer was off: the service asks for the identity provider's word again,
      // the core gets it and sends the request once more. Nobody signs in again for that.
      world.revalidationRequired.set(true);
      world.revalidation = Duration.ofHours(3);
      assertThat(orgs.list()).extracting(Organizations.Org::id).containsExactly(world.org);
      assertThat(world.revalidations.get()).isPositive();
      // The deadline is the one the service answered, not one of the core's own.
      Instant by = core.bean(com.gaterook.core.teams.internal.TeamAccounts.class).current().orElseThrow()
          .revalidateBy();
      assertThat(by).isBetween(Instant.now().plus(Duration.ofHours(3)).minusSeconds(60),
          Instant.now().plus(Duration.ofHours(3)).plusSeconds(1));
      assertThat(teams.status().account().state()).isEqualTo("signed-in");

      // A share of an endpoint is revoked as a whole: the revocation names every grant.
      Shares.Share first = shares.create("gone-share", world.org, null, "Going", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("gone-db", "sql_query",
              "READ_ONLY")), "anytime", "confirm", "host", null);
      shares.revoke(first.id());
      assertThat(world.revocations).containsExactly(first.id());

      // Sign out and remove this computer: what it still shares ends while it can still sign, and the service
      // hears that the device is gone. Afterwards the key is deleted and nothing here could say either.
      Shares.Share second = shares.create("gone-share", world.org, null, "Going too", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("gone-db", "sql_query",
              "READ_ONLY")), "anytime", "confirm", "host", null);
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(second.id(), bob, "bob", "req_bob000000007");
      Shares.Grant grant = approve(core, second.id(), "req_bob000000007");
      String device = teams.status().device().id();
      teams.signOut(true);
      assertThat(world.revocations).containsExactly(first.id(), second.id());
      assertThat(world.removedDevices).containsExactly(device);
      assertThat(teams.status().device()).as("the key is gone").isNull();
      assertThat(core.jdbc().queryForObject("select state from team_share where id = ?", String.class,
          second.id())).isEqualTo("revoked");
      assertThat(core.jdbc().queryForObject("select state from team_grant where id = ?", String.class, grant.id()))
          .isEqualTo("revoked");
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void productionIsSharedOnlyFromAWorkAccount() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-personal")) {
      // A personal account has no work domain or tenant: nobody is inside its organization, and production is
      // shared with nobody else, so such a share could never be used.
      world.domain = null;
      world.signIn(core, "pat");
      assertThat(core.bean(Teams.class).status().account().organization()).isNull();
      core.connection("live-db", "pgfake", Env.PROD, "db.test");
      EndpointService endpoints = core.bean(EndpointService.class);
      endpoints.create("live-share", null, EndpointService.StartFrom.EMPTY, null);
      core.bean(EndpointConnections.class).add("live-share", "live-db", null);
      Shares shares = core.bean(Shares.class);
      assertThatThrownBy(() -> shares.create("live-share", world.org, null, "Live", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("live-db", "sql_query",
              "READ_ONLY")), "ask", "confirm", "host", null)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("personal account");
      assertThat(world.offers).isEmpty();

      // Outside production it shares, and everyone it shares with counts as outside its organization.
      endpoint(core, "dev-share", "dev-db");
      Shares.Share share = shares.create("dev-share", world.org, null, "Dev", "remote",
          List.of(new Shares.Invitee("bob@acme.test", true)), List.of(new Shares.Offered("dev-db", "sql_query",
              "READ_ONLY")), "anytime", "confirm", "host", null);
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_bob000000008");
      Shares.Request request = shares.request(share.id(), "req_bob000000008");
      assertThat(request.external()).isTrue();
      assertThat(request.problem()).isNull();
      assertThat(core.bean(TeamActions.class).describe(new TeamActions.Action("approve-request", share.id(),
          "req_bob000000008", null, null, null, null, null, null)).text()).startsWith("share “Dev” with "
              + "bob@acme.test, who is outside your organization: ");
      assertThat(world.problems).isEmpty();
    }
  }

  /** Approves a request as the desktop does: what this home verified about it is what gets approved. */
  @Test
  void narrowingTheShareWhileApprovalIsPendingPreventsConnectorExecution() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-narrow-pending")) {
      world.signIn(core, "alice");
      endpoint(core, "analytics", "original");
      Shares shares = core.bean(Shares.class);
      Shares.Share share = shares.create("analytics", world.org, null, "Analytics", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("original", "sql_query",
              "READ_ONLY")), "anytime", "auto", "host", null);
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_bob000000099");
      Shares.Grant grant = approve(core, share.id(), "req_bob000000099");
      core.connection("added", "pgfake", Env.DEV, "added.test");
      core.bean(EndpointConnections.class).add("analytics", "added", null);
      String host = core.bean(Teams.class).status().device().id();
      try (PeerSession peer = connect(core, world, grant.id(), bob, host, world.deviceKeys.get(host),
          "ps_pending00000000000001")) {
        int before = FakeConnectors.EXECUTIONS.size();
        assertThat(rpc(peer, "tools/call", call("added", "sql_execute", "update example set value = 1")).toString())
            .contains("pending");
        String id = core.jdbc().queryForObject("SELECT id FROM approval WHERE principal_id = ? AND status = 'pending'",
            String.class, grant.id());
        shares.update(share.id(), null, null, "confirm");
        var approvals = core.bean(com.gaterook.core.approvals.ApprovalService.class);
        approvals.decide(id, com.gaterook.core.approvals.ApprovalService.Decision.APPROVE, "app", null,
            approvals.find(id).orElseThrow().digest());
        TestCore.await(() -> approvals.find(id).orElseThrow().status().equals("rejected"), "the removed tool to be refused");
        assertThat(FakeConnectors.EXECUTIONS).hasSize(before);
      }
    }
  }

  private static Shares.Grant approve(TestCore core, String share, String request) {
    Shares shares = core.bean(Shares.class);
    Shares.Request r = shares.request(share, request);
    return shares.approve(share, request, r.device(), r.email());
  }

  private static void endpoint(TestCore core, String slug, String connection) {
    core.connection(connection, "pgfake", Env.DEV, "db.test");
    EndpointService endpoints = core.bean(EndpointService.class);
    endpoints.create(slug, null, EndpointService.StartFrom.EMPTY, null);
    core.bean(EndpointConnections.class).add(slug, connection, null);
    // Answers come back at once: a waiting approval returns its handle instead of holding the call.
    endpoints.updateSettings(slug, new EndpointService.SettingsUpdate(null, null, null, null, null,
        TestCore.json("{\"firstWaitSeconds\":0}"), null), endpoints.get(slug).version(), "test");
  }

  private static void mode(TestCore core, String slug, String connection, String tool, Mode mode) {
    EndpointSnapshot s = core.bean(EndpointSnapshotService.class).bySlug(slug).orElseThrow();
    EndpointSnapshot.Pair pair = s.pairs().stream().filter(p -> p.connectionName().equals(connection)
        && p.tool().name().equals(tool)).findFirst().orElseThrow();
    core.bean(EndpointTools.class).setMode(slug, pair.toolKey(), connection, mode, null, null, pair.rowVersion(),
        "test");
  }

  /** The teammate's GateRook opens a session for the grant; the host binds it to the teammate's pinned device. */
  private static PeerSession connect(TestCore core, TeamWorld world, String grant, DeviceKey peerKey,
      String hostDevice, ECPublicKey hostKey, String session) {
    TeamWorld.Pipe[] pipe = TeamWorld.Pipe.pair();
    PeerSession host = core.bean(PeerSessions.class).respond(session, grant, DTLS_HOST, DTLS_PEER, pipe[0]);
    PeerSession peer = PeerSession.initiate(new Gsp.Params(peerKey, null, session, grant, Gsp.Purpose.REMOTE,
        hostDevice, (device, cert) -> {
          if (!device.equals(hostDevice)) {
            throw new ProtocolException("unknown-device", "not the host");
          }
          return hostKey;
        }, DTLS_PEER, DTLS_HOST, world.random), pipe[1]);
    peer.awaitOpen(Duration.ofSeconds(10));
    host.awaitOpen(Duration.ofSeconds(10));
    return peer;
  }

  private static void awaitClosed(PeerSession peer) throws InterruptedException {
    long deadline = System.currentTimeMillis() + 5000;
    while (peer.open() && System.currentTimeMillis() < deadline) {
      Thread.sleep(20);
    }
    assertThat(peer.open()).as("the host closed the session").isFalse();
  }

  private static ObjectNode call(String connection, String tool, String sql) {
    ObjectNode params = TeamsJson.object().put("name", tool);
    params.set("arguments", TeamsJson.object().put("connection", connection).put("sql", sql));
    return params;
  }

  private static ObjectNode describe(String connection) {
    return TeamsJson.object().put("name", "describe_connection").set("arguments",
        TeamsJson.object().put("connection", connection));
  }

  private static JsonNode rpc(PeerSession peer, String method, ObjectNode params) {
    return rpc(peer, method, params, null);
  }

  /** {@code approvals}: who approves, as the teammate's GateRook knows it and says with a call; {@code null}: unsaid. */
  private static JsonNode rpc(PeerSession peer, String method, ObjectNode params, String approvals) {
    return rpc(peer, method, params, approvals, "recipient".equals(approvals));
  }

  /** {@code approved}: whether the teammate's person approved this very call on their computer. */
  private static JsonNode rpc(PeerSession peer, String method, ObjectNode params, String approvals,
      boolean approved) {
    ObjectNode request = TeamsJson.object().put("jsonrpc", "2.0").put("id", 7).put("method", method);
    ObjectNode p = params.deepCopy();
    ObjectNode meta = p.putObject("_meta");
    meta.put("io.modelcontextprotocol/protocolVersion", "2026-07-28");
    // What a teammate declares about its client gives it nothing: the host ignores it.
    meta.putObject("io.modelcontextprotocol/clientCapabilities").putObject("elicitation").putObject("url");
    meta.putObject("io.modelcontextprotocol/clientInfo").put("name", "gaterook-peer").put("version", "test");
    request.set("params", p);
    ObjectNode message = TeamsJson.object().put("t", "rpc");
    if (approvals != null) {
      message.put("approvals", approvals).put("approved", approved);
      if (approved) {
        var catalog = peer.request(TeamsJson.object().put("t", "catalog.get"), Duration.ofSeconds(5));
        message.put("catalogHash", catalog.path("hash").asString());
      }
    }
    message.set("request", request);
    return peer.request(message, Duration.ofSeconds(20));
  }
}
