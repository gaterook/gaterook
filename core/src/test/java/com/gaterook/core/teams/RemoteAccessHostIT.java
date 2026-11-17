package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connector.api.Env;
import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.endpoints.EndpointConnections;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.endpoints.EndpointTools;
import com.gaterook.core.platform.Caller;
import com.gaterook.core.platform.PrincipalStatus;
import com.gaterook.core.platform.ProblemException;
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

      Shares.Share share = shares.create("stage-share", TeamWorld.ORG, null, "Stage analytics", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("stage-db", "sql_query",
              "READ_ONLY")), "anytime", "confirm", "host", null);
      assertThat(world.offers).containsKey(share.id());
      assertThat(share.newTools()).as("everything that is on was decided about").isEmpty();
      assertThatThrownBy(() -> shares.create("stage-share", TeamWorld.ORG, null, "x", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("stage-db", "sql_drop",
              "READ_ONLY")), null, null, null, null)).isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> shares.create("stage-share", TeamWorld.ORG, null, "x", "copy",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("stage-db", "sql_query",
              "READ_ONLY")), null, null, null, null)).as("copies aren't built yet")
          .isInstanceOf(ProblemException.class).hasMessageContaining("aren't available");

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
        assertThat(row.get("token_label")).as("the verified teammate").isEqualTo("bob");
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
      Shares.Share share = shares.create("dev-share", TeamWorld.ORG, null, "Dev", "remote",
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
      Shares.Share loose = shares.create("dev-share", TeamWorld.ORG, null, "Dev loose", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("dev-db", "sql_query", "BYPASS")), "anytime", "confirm", "host", null);
      world.request(loose.id(), bob, "bob", "req_bob000000003");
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
      Shares.Share share = shares.create("open-share", TeamWorld.ORG, null, "Open", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(
              new Shares.Offered("open-db", "sql_execute", "READ_ONLY")), "anytime", "auto", "recipient", null);
      assertThat(share.approvals()).isEqualTo("recipient");
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_bob000000004");
      assertThat(core.bean(TeamActions.class).describe(new TeamActions.Action("approve-request", share.id(),
          "req_bob000000004", null, null, null, null)).text()).isEqualTo("share “Open” with bob@acme.test, and run "
              + "their calls without your approval");
      Shares.Grant grant = approve(core, share.id(), "req_bob000000004");
      String hostDevice = core.bean(Teams.class).status().device().id();
      PeerSession peer = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000006");

      int before = FakeConnectors.EXECUTIONS.size();
      JsonNode write = rpc(peer, "tools/call", call("open-db", "sql_execute", "update t set a = 1"));
      assertThat(write.path("response").path("result").path("isError").asBoolean(true)).as(write.toString())
          .isFalse();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      assertThat(FakeConnectors.EXECUTIONS.getLast().sql()).isEqualTo("update t set a = 1");
      assertThat(core.jdbc().queryForObject("select count(*) from approval where principal_id = ?", Integer.class,
          grant.id())).as("the host was asked nothing").isZero();

      // A tool the host left out when sharing stays out, whoever approves.
      JsonNode read = rpc(peer, "tools/call", call("open-db", "sql_query", "select 2"));
      assertThat(read.toString()).as("left out when the share was made").doesNotContain("\"isError\":false");

      // The host takes approvals back: the same change now waits.
      shares.update(share.id(), "host", null, null);
      assertThat(rpc(peer, "tools/call", call("open-db", "sql_execute", "update t set a = 2")).toString())
          .contains("pending");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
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
      Shares.Share share = shares.create("conf-share", TeamWorld.ORG, null, "Confirmed", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false), new Shares.Invitee("carol@acme.test", false)),
          List.of(new Shares.Offered("conf-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null);
      DeviceKey bob = DeviceKey.generate(world.random);
      world.request(share.id(), bob, "bob", "req_swap00000001");
      TeamActions.Action approve = new TeamActions.Action("approve-request", share.id(), "req_swap00000001", null,
          null, null, null);
      TeamActions.Described shown = actions.describe(approve);
      assertThat(shown.text()).isEqualTo("share “Confirmed” with bob@acme.test");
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

      // The request the person confirmed is back: it is approved with that digest.
      world.requests.remove(share.id());
      world.request(share.id(), bob, "bob", "req_swap00000001");
      Shares.Grant grant = (Shares.Grant) actions.run(approve, shown.confirmed());
      assertThat(world.approvals).containsKey(grant.id());
      String hostDevice = core.bean(Teams.class).status().device().id();
      PeerSession peer = connect(core, world, grant.id(), bob, hostDevice, world.deviceKeys.get(hostDevice),
          "ps_session00000000000007");

      // The host adds a connection: its tools wait for the host's confirmation, then join with Read only.
      core.connection("conf-db-2", "pgfake", Env.DEV, "db2.test");
      core.bean(EndpointConnections.class).add("conf-share", "conf-db-2", null);
      assertThat(rpc(peer, "tools/call", call("conf-db-2", "sql_query", "select 3")).toString())
          .as("not shared yet").doesNotContain("\"isError\":false");
      TeamActions.Action more = new TeamActions.Action("share-new-tools", share.id(), null, null, null, null, null);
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
          "ask", null);
      TeamActions.Described settings = actions.describe(loosen);
      assertThat(settings.text()).isEqualTo("change “Confirmed”: teammates' calls run on this computer without "
          + "your approval; people ask you before each use");
      assertThatThrownBy(() -> actions.run(new TeamActions.Action("share-settings", share.id(), null, null,
          "recipient", null, "auto"), settings.confirmed())).isInstanceOf(ProblemException.class);
      Shares.Share changed = (Shares.Share) actions.run(loosen, settings.confirmed());
      assertThat(changed.approvals()).isEqualTo("recipient");
      assertThat(changed.access()).isEqualTo("ask");
      assertThatThrownBy(() -> actions.run(loosen, settings.confirmed())).as("nothing left to change")
          .isInstanceOf(ProblemException.class).hasMessageContaining("already has these settings");
      assertThat(world.problems).isEmpty();
    }
  }

  /** Approves a request as the desktop does: what this home verified about it is what gets approved. */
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

  private static JsonNode rpc(PeerSession peer, String method, ObjectNode params) {
    ObjectNode request = TeamsJson.object().put("jsonrpc", "2.0").put("id", 7).put("method", method);
    ObjectNode p = params.deepCopy();
    ObjectNode meta = p.putObject("_meta");
    meta.put("io.modelcontextprotocol/protocolVersion", "2026-07-28");
    // What a teammate declares about its client gives it nothing: the host ignores it.
    meta.putObject("io.modelcontextprotocol/clientCapabilities").putObject("elicitation").putObject("url");
    meta.putObject("io.modelcontextprotocol/clientInfo").put("name", "gaterook-peer").put("version", "test");
    request.set("params", p);
    ObjectNode message = TeamsJson.object().put("t", "rpc");
    message.set("request", request);
    return peer.request(message, Duration.ofSeconds(20));
  }
}
