package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connector.api.Env;
import com.gaterook.core.endpoints.EndpointConnections;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.platform.Caller;
import com.gaterook.core.platform.PrincipalStatus;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.PeerSession;
import com.gaterook.core.teams.internal.PeerSessions;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Remote access from the host's side (docs/teams.md §7), end to end over a real GSP/1 session: the host shares an
 * endpoint, verifies a teammate's request itself, approves it, and the teammate's GateRook (played by this test)
 * fetches the signed catalog and calls tools through the in-memory link. Only offered tools are listed or run, the
 * calls are audited under TEAM_PEER, the gateway's import tools and other methods are refused, and revoking the grant
 * closes the session at once.
 */
class RemoteAccessHostIT {

  private static final String DTLS_HOST = "sha-256 " + "AA:".repeat(31) + "AA";
  private static final String DTLS_PEER = "sha-256 " + "BB:".repeat(31) + "BB";

  @Test
  void aTeammateCallsOnlyTheOfferedToolsUntilTheGrantIsRevoked() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("remote-host")) {
      world.signIn(core, "alice");
      core.connection("stage-db", "pgfake", Env.DEV, "db.test");
      core.bean(EndpointService.class).create("stage-share", null, EndpointService.StartFrom.EMPTY, null);
      core.bean(EndpointConnections.class).add("stage-share", "stage-db", null);
      Shares shares = core.bean(Shares.class);

      Shares.Share share = shares.create("stage-share", TeamWorld.ORG, null, "Stage analytics", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("stage-db", "sql_query",
              "READ_ONLY")), "anytime", "auto", null);
      assertThat(world.offers).containsKey(share.id());
      assertThatThrownBy(() -> shares.create("stage-share", TeamWorld.ORG, null, "x", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("stage-db", "sql_drop",
              "READ_ONLY")), null, null, null)).isInstanceOf(ProblemException.class);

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
      assertThat(fromBob.securityCode()).matches("\\d{5}( \\d{5}){4}");
      assertThat(requests.stream().filter(r -> r.id().equals("req_mal000000001")).findFirst().orElseThrow()
          .problem()).as("an address the share never invited").contains("wasn't invited");
      assertThatThrownBy(() -> shares.approve(share.id(), "req_mal000000001"))
          .isInstanceOf(ProblemException.class);

      Shares.Grant grant = shares.approve(share.id(), "req_bob000000001");
      String hostDevice = core.bean(Teams.class).status().device().id();
      ECPublicKey hostKey = world.deviceKeys.get(hostDevice);
      Statements.Statement approval = Statements.verify(world.approvals.get(grant.id()), Statements.Type.APPROVAL,
          id -> id.equals(hostDevice) ? hostKey : null);
      assertThat(approval.payload().get("recipientDevice").asString()).isEqualTo(bob.id());
      String catalogHash = approval.payload().get("catalogHash").asString();

      // Bob's GateRook opens a session for the grant; the host binds it to Bob's pinned device.
      TeamWorld.Pipe[] pipe = TeamWorld.Pipe.pair();
      PeerSession host = core.bean(PeerSessions.class).respond("ps_session00000000000001", grant.id(), DTLS_HOST,
          DTLS_PEER, pipe[0]);
      PeerSession peer = PeerSession.initiate(new Gsp.Params(bob, null, "ps_session00000000000001", grant.id(),
          Gsp.Purpose.REMOTE, hostDevice, (device, cert) -> {
            if (!device.equals(hostDevice)) {
              throw new ProtocolException("unknown-device", "not the host");
            }
            return hostKey;
          }, DTLS_PEER, DTLS_HOST, world.random), pipe[1]);
      peer.awaitOpen(Duration.ofSeconds(10));
      host.awaitOpen(Duration.ofSeconds(10));
      assertThat(host.open()).isTrue();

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

      JsonNode read = rpc(peer, "tools/call", call("sql_query", "select 1"));
      assertThat(read.path("t").asString()).isEqualTo("rpc");
      assertThat(read.path("response").path("result").path("isError").asBoolean(false)).as(read.toString())
          .isFalse();
      List<java.util.Map<String, Object>> audit = core.jdbc().queryForList(
          "select principal_kind, ingress, token_label from tool_call where tool_name = 'sql_query'");
      assertThat(audit).isNotEmpty().allSatisfy(row -> {
        assertThat(row.get("principal_kind")).isEqualTo("TEAM_PEER");
        assertThat(row.get("ingress")).isEqualTo("TEAM_PEER");
        assertThat(row.get("token_label")).as("the verified teammate").isEqualTo("bob");
      });

      JsonNode write = rpc(peer, "tools/call", call("sql_execute", "delete from t"));
      assertThat(write.toString()).as("a tool the share didn't offer").doesNotContain("\"isError\":false");
      JsonNode importTool = rpc(peer, "tools/call", TeamsJson.object().put("name", "submit_connection_import")
          .set("arguments", TeamsJson.object()));
      assertThat(importTool.path("response").has("error")).as(importTool.toString()).isTrue();
      JsonNode resources = rpc(peer, "resources/list", TeamsJson.object());
      assertThat(resources.path("response").path("error").path("code").asInt()).isEqualTo(-32601);

      PrincipalStatus principals = core.bean(com.gaterook.core.teams.internal.TeamPrincipals.class);
      assertThat(principals.revoked(Caller.Kind.TEAM_PEER, grant.id())).isFalse();
      shares.revokeGrant(grant.id());
      assertThat(world.revocations).contains(grant.id());
      assertThat(principals.revoked(Caller.Kind.TEAM_PEER, grant.id())).isTrue();
      long deadline = System.currentTimeMillis() + 5000;
      while (peer.open() && System.currentTimeMillis() < deadline) {
        Thread.sleep(20);
      }
      assertThat(peer.open()).as("the host closed the session at once").isFalse();
      assertThatThrownBy(() -> rpc(peer, "tools/list", TeamsJson.object())).isInstanceOf(IllegalStateException.class);
      assertThatThrownBy(() -> core.bean(PeerSessions.class).respond("ps_session00000000000002", grant.id(),
          DTLS_HOST, DTLS_PEER, TeamWorld.Pipe.pair()[0])).as("no new session for a revoked grant")
          .isInstanceOf(IllegalStateException.class);
      assertThat(world.problems).isEmpty();
    }
  }

  private static ObjectNode call(String tool, String sql) {
    ObjectNode params = TeamsJson.object().put("name", tool);
    params.set("arguments", TeamsJson.object().put("connection", "stage-db").put("sql", sql));
    return params;
  }

  private static JsonNode rpc(PeerSession peer, String method, ObjectNode params) {
    ObjectNode request = TeamsJson.object().put("jsonrpc", "2.0").put("id", 7).put("method", method);
    ObjectNode p = params.deepCopy();
    ObjectNode meta = p.putObject("_meta");
    meta.put("io.modelcontextprotocol/protocolVersion", "2026-07-28");
    meta.putObject("io.modelcontextprotocol/clientCapabilities");
    meta.putObject("io.modelcontextprotocol/clientInfo").put("name", "gaterook-peer").put("version", "test");
    request.set("params", p);
    ObjectNode message = TeamsJson.object().put("t", "rpc");
    message.set("request", request);
    return peer.request(message, Duration.ofSeconds(20));
  }
}
