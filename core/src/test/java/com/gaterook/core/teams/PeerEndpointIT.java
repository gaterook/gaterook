package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.approvals.ApprovalService;
import com.gaterook.core.approvals.ApprovalView;
import com.gaterook.core.connections.ConnectionService;
import com.gaterook.core.endpoints.DepartedTools;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.endpoints.EndpointShareService;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.ToolCatalog;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.endpoints.EndpointTools;
import com.gaterook.core.mcp.internal.Envelope;
import com.gaterook.core.mcp.internal.Era;
import com.gaterook.core.mcp.internal.McpDispatcher;
import com.gaterook.core.platform.Caller;
import com.gaterook.core.platform.Ingress;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.teams.internal.PeerCarrier;
import com.gaterook.core.teams.internal.PeerSession;
import com.gaterook.core.teams.internal.PeerSessions;
import com.gaterook.core.teams.internal.PeerUnavailable;
import com.gaterook.core.teams.internal.RemoteSessions;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.core.tunnel.TunnelService;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Duration;
import com.gaterook.testfixtures.FakeConnectors;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * The peer endpoint connection (docs/teams.md §7): a share one core received, added to one of its endpoints, with
 * its tools coming from the host's signed catalog and its calls running on the host, over a real GSP/1 session
 * carried by an in-memory link. The agents of the recipient are played by its Playground.
 */
class PeerEndpointIT {

  private static final String DTLS_HOST = "sha-256 " + "AA:".repeat(31) + "AA";
  private static final String DTLS_PEER = "sha-256 " + "BB:".repeat(31) + "BB";

  @Test
  void approvalFollowsTheSignedOrganizationAndLoadsTheSharedEndpoint() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("share-before-follow-host");
        TestCore bob = world.start("share-before-follow-bob")) {
      world.silent = true;
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      Shares.Share share = TeamFixtures.share(host, "stage-share", "stage-db", "Default", "bob@acme.test", "host");
      world.joinOnSignIn = false;
      world.signIn(bob, "bob");
      world.logs.admit(world.org, com.gaterook.teams.protocol.OrgSigner.of(world.rootKey), "bob",
          bob.bean(Teams.class).status().device().id());
      TeamFixtures.emptyEndpoint(bob, "grshare-default");
      String request = TeamFixtures.accept(world, bob, "bob");
      bob.bean(RemoteSessions.class).carrier(pipeTo(host));
      Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);
      ReceivedShares received = bob.bean(ReceivedShares.class);
      received.sync();
      ReceivedShares.Received remote = received.list().getFirst();
      assertThat(remote.endpoints()).containsExactly("grshare-default-2");
      TestCore.await(() -> tools(bob, "grshare-default-2", remote.connection()).stream()
          .anyMatch(t -> t.name().equals("default_sql_query")), "the verified host catalog to populate the endpoint");
      TestCore.await(() -> bob.bean(Teams.class).status().confirmBy() != null, "the signed policy deadline");
      assertThat(bob.bean(Teams.class).status().confirmBy()).isAfter(java.time.Instant.now().plusSeconds(86400));
      received.remove(grant.id());
      assertThat(bob.bean(EndpointService.class).get("grshare-default").holdsShared()).isFalse();
    }
  }

  @Test
  void theHostsRulesDecideWhatAForwardedCallDoes() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-host");
        TestCore bob = world.start("peer-bob")) {
      String grant = shared(world, host, bob, "host");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      ReceivedShares received = bob.bean(ReceivedShares.class);

      EndpointService.ToolCounts empty = bob.bean(EndpointService.class).get("my-dev").tools();
      ReceivedShares.Added added = received.use(grant, "my-dev", null);
      assertThat(added.connection()).isEqualTo("alice-stage-analytics");
      assertThat(added.skipped()).isEmpty();
      // The shared endpoint's own tools come along, counted apart, as the host's prompt names them.
      assertThat(added.endpointTools()).as("list_connections, describe_connection, approval_status").isPositive()
          .isLessThan(added.tools());
      assertThat(bob.jdbc().queryForObject("select count(*) from secret", Integer.class))
          .as("a share's connection holds no secret").isZero();
      Map<String, Object> config = bob.jdbc().queryForMap("select type, env from connection where name = ?",
          added.connection());
      assertThat(config.get("type")).isEqualTo("peer-endpoint");
      assertThat(config.get("env")).isEqualTo("dev");

      // Its tools: the host's, under the share's prefix, in Off, Forward or Approval.
      List<EndpointTools.ToolRow> tools = tools(bob, "my-dev", added.connection());
      assertThat(tools).extracting(EndpointTools.ToolRow::name).contains("stage_sql_query", "stage_sql_execute",
          "stage_list_connections", "stage_approval_status").doesNotContain("stage_submit_connection_import");
      assertThat(tools).allSatisfy(t -> assertThat(t.shared()).as(t.name()).isTrue());
      EndpointTools.ToolRow query = tool(tools, "stage_sql_query");
      assertThat(query.forward()).as("a tool the host marks read-only").isEqualTo("READ_ONLY");
      assertThat(query.mode()).isEqualTo("Read only");
      EndpointTools.ToolRow execute = tool(tools, "stage_sql_execute");
      assertThat(execute.forward()).as("a tool whose calls the host approves").isEqualTo("BYPASS");
      assertThat(execute.mode()).as("it starts in Forward").isEqualTo("Bypass");
      assertThat(execute.temporaryBypassAllowed()).isFalse();
      assertThat(execute.temporaryBypassReason()).contains("no temporary bypass");
      assertThat(received.list().get(0).state()).isEqualTo("added");
      assertThat(received.list().get(0).endpoints()).containsExactlyInAnyOrder("grshare-stage-analytics", "my-dev");
      assertThat(bob.bean(EndpointService.class).get("grshare-stage-analytics").holdsShared()).isTrue();
      assertThat(tools(bob, "grshare-stage-analytics", added.connection())).extracting(EndpointTools.ToolRow::name)
          .contains("stage_sql_query");
      // The endpoint counts them as forwarded: neither Read only nor Bypass of this computer's own.
      EndpointService.ToolCounts counted = bob.bean(EndpointService.class).get("my-dev").tools();
      long forwarded = tools.stream().filter(t -> t.mode().equals("Read only") || t.mode().equals("Bypass")).count();
      assertThat(counted.forward()).isEqualTo((int) forwarded).isPositive();
      assertThat(counted.bypass()).as("Forward is no Bypass").isEqualTo(empty.bypass());
      assertThat(counted.read()).isEqualTo(empty.read());

      // A read runs on the host at once, attributed to the teammate there.
      int before = FakeConnectors.EXECUTIONS.size();
      PlaygroundService.CallResult read = call(bob, "my-dev", "stage_sql_query", "stage-db", "select 1");
      assertThat(read.isError()).as(read.text()).isFalse();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      assertThat(FakeConnectors.EXECUTIONS.get(before).connection()).isEqualTo("stage-db");
      assertThat(host.jdbc().queryForList("select principal_kind from tool_call where tool_name = 'sql_query'"))
          .isNotEmpty().allSatisfy(row -> assertThat(row.get("principal_kind")).isEqualTo("TEAM_PEER"));
      assertThat(bob.jdbc().queryForObject("select count(*) from tool_call where tool_name = 'stage_sql_query' and "
          + "connection_name = ?", Integer.class, added.connection())).as("and is in the recipient's Activity")
          .isPositive();
      assertThat(received.list().get(0).connected()).isTrue();

      // A change in Forward leaves this computer without asking here, and waits for the host's person.
      PlaygroundService.CallResult write = call(bob, "my-dev", "stage_sql_execute", "stage-db", "delete from t");
      assertThat(write.text()).contains("NOT EXECUTED YET").contains("alice@acme.test must approve")
          .contains("stage_approval_status").doesNotContain("127.0.0.1");
      assertThat(FakeConnectors.EXECUTIONS).as("nothing ran yet").hasSize(before + 1);
      assertThat(bob.bean(ApprovalService.class).pending()).as("nobody is asked on the recipient's side").isEmpty();
      List<ApprovalView> waiting = host.bean(ApprovalService.class).pending();
      assertThat(waiting).hasSize(1);
      assertThat(waiting.get(0).principalKind().name()).isEqualTo("TEAM_PEER");
      String handle = write.approval().handle();
      assertThat(handle).isEqualTo(waiting.get(0).id());
      approve(host, handle);
      TestCore.await(() -> status(bob, "my-dev", handle).contains("completed"), "the host's approval to run");
      PlaygroundService.CallResult done = bob.bean(PlaygroundService.class).call("my-dev", "stage_approval_status",
          TeamsJson.object().put("handle", handle), PlaygroundService.LEGACY);
      assertThat(done.structured()).as("the host's approval page opens only there: it isn't passed on").isNotNull();
      assertThat(done.structured().has("approvalUrl")).isFalse();
      assertThat(done.text()).doesNotContain("127.0.0.1");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 2);
      assertThat(FakeConnectors.EXECUTIONS.get(before + 1).sql()).isEqualTo("delete from t");

      // Approval on the recipient's side adds its person's approval before the call leaves.
      setMode(bob, "my-dev", added.connection(), "stage_sql_query", Mode.APPROVAL);
      PlaygroundService.CallResult held = call(bob, "my-dev", "stage_sql_query", "stage-db", "select 2");
      assertThat(held.approval()).isNotNull();
      assertThat(FakeConnectors.EXECUTIONS).as("it didn't leave this computer").hasSize(before + 2);
      ApprovalView mine = bob.bean(ApprovalService.class).pending().get(0);
      assertThat(mine.action().text()).contains("\"tool\" : \"sql_query\"").contains("select 2");
      assertThat(mine.action().warnings()).anyMatch(w -> w.contains("runs on alice@acme.test's computer"));
      approve(bob, mine.id());
      TestCore.await(() -> FakeConnectors.EXECUTIONS.size() == before + 3, "the approved call to run on the host");

      // Never Bypass, and no other mode than a shared tool's own.
      assertThatThrownBy(() -> setMode(bob, "my-dev", added.connection(), "stage_sql_query", Mode.BYPASS))
          .isInstanceOf(ProblemException.class).hasMessageContaining("Off, Forward or Approval");
      assertThatThrownBy(() -> setMode(bob, "my-dev", added.connection(), "stage_sql_execute", Mode.READ_ONLY))
          .isInstanceOf(ProblemException.class);
      setMode(bob, "my-dev", added.connection(), "stage_sql_query", Mode.READ_ONLY);
      setMode(bob, "my-dev", added.connection(), "stage_sql_execute", Mode.OFF);
      assertThat(call(bob, "my-dev", "stage_sql_execute", "stage-db", "delete from u").isError()).isTrue();
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void anEndpointWithATeammatesToolsIsNotPassedOn() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-chain-host");
        TestCore bob = world.start("peer-chain-bob")) {
      String grant = shared(world, host, bob, "host");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      ReceivedShares received = bob.bean(ReceivedShares.class);
      ReceivedShares.Added added = received.use(grant, "my-dev", null);
      assertThat(tools(bob, "my-dev", added.connection())).extracting(EndpointTools.ToolRow::name)
          .contains("stage_sql_query");

      // Not to teammates, not into a file, not through the tunnel.
      assertThatThrownBy(() -> bob.bean(Shares.class).create("my-dev", world.org, null, "Mine now", "remote",
          List.of(new Shares.Invitee("carol@acme.test", false)), List.of(new Shares.Offered(added.connection(),
              "stage_sql_query", "READ_ONLY")), "anytime", "confirm", "host", null))
          .isInstanceOf(ProblemException.class).hasMessageContaining("not to pass on");
      assertThatThrownBy(() -> bob.bean(EndpointShareService.class).export("my-dev", List.of(added.connection()),
          false)).isInstanceOf(ProblemException.class).hasMessageContaining("not to pass on");
      assertThat(bob.bean(TunnelService.class).preview("my-dev").refusal()).contains("never published");
      assertThatThrownBy(() -> bob.bean(EndpointService.class).setPublished("my-dev", true))
          .isInstanceOf(ProblemException.class).hasMessageContaining("never published");

      // An endpoint this computer shares with teammates takes no teammate's tools.
      TeamFixtures.endpoint(bob, "bobs-share", "bobs-db");
      TeamFixtures.share(bob, "bobs-share", "bobs-db", "Bob's data", "carol@acme.test", "host");
      assertThatThrownBy(() -> received.use(grant, "bobs-share", null)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("can't be shared onwards");

      // Nobody makes, edits or copies such a connection by hand, and no agent imports one.
      ConnectionService connections = bob.bean(ConnectionService.class);
      assertThat(connections.get(added.connection()).secrets()).isEmpty();
      assertThat(bob.bean(com.gaterook.core.connections.ConnectionShares.class).supported("peer-endpoint"))
          .as("it travels in no share file").isFalse();

      // The person deletes the connection: the share stays, and its tools can be added again.
      connections.delete(added.connection(), added.connection(), "test");
      assertThat(received.list().get(0).state()).isEqualTo("ready");
      assertThat(received.use(grant, "my-dev", "alice_").connection()).isEqualTo(added.connection());
    }
  }

  @Test
  void whenTheHostLeavesApprovalsToTheRecipientItsPersonIsAsked() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-own-host");
        TestCore bob = world.start("peer-own-bob")) {
      String grant = shared(world, host, bob, "recipient");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      ReceivedShares received = bob.bean(ReceivedShares.class);
      ReceivedShares.Added added = received.use(grant, "my-dev", null);
      assertThat(received.list().get(0).approvals()).isEqualTo("recipient");

      List<EndpointTools.ToolRow> tools = tools(bob, "my-dev", added.connection());
      EndpointTools.ToolRow execute = tool(tools, "stage_sql_execute");
      assertThat(execute.forward()).as("a tool whose approval was left here has no Forward").isNull();
      assertThat(execute.mode()).isEqualTo("Approval");
      assertThat(tool(tools, "stage_sql_query").forward()).isEqualTo("READ_ONLY");
      assertThatThrownBy(() -> setMode(bob, "my-dev", added.connection(), "stage_sql_execute", Mode.BYPASS))
          .isInstanceOf(ProblemException.class).hasMessageContaining("left its approval to you");

      int before = FakeConnectors.EXECUTIONS.size();
      assertThat(call(bob, "my-dev", "stage_sql_query", "stage-db", "select 1").isError()).isFalse();
      PlaygroundService.CallResult write = call(bob, "my-dev", "stage_sql_execute", "stage-db", "delete from t");
      assertThat(write.approval()).as(write.text()).isNotNull();
      assertThat(FakeConnectors.EXECUTIONS).as("the change waits here").hasSize(before + 1);
      assertThat(host.bean(ApprovalService.class).pending()).as("the host isn't asked").isEmpty();
      ApprovalView mine = bob.bean(ApprovalService.class).pending().get(0);
      assertThat(mine.action().warnings()).anyMatch(w -> w.contains("left the approval of this tool to you"));
      approve(bob, mine.id());
      TestCore.await(() -> FakeConnectors.EXECUTIONS.size() == before + 2, "the approved change to run on the host");
      assertThat(FakeConnectors.EXECUTIONS.get(before + 1).sql()).isEqualTo("delete from t");
      assertThat(host.bean(ApprovalService.class).pending()).isEmpty();

      // A call that doesn't say the recipient approved is refused by the host, whatever it carries.
      PeerSessions hostSessions = host.bean(PeerSessions.class);
      assertThat(hostSessions.open(grant)).isPositive();
      ObjectNode stale = TeamsJson.object().put("t", "rpc").put("approvals", "host");
      ObjectNode request = stale.putObject("request").put("jsonrpc", "2.0").put("id", 1).put("method", "tools/call");
      ObjectNode params = request.putObject("params").put("name", "sql_execute");
      params.putObject("arguments").put("connection", "stage-db").put("sql", "delete from stale");
      params.putObject("_meta").put("io.modelcontextprotocol/protocolVersion", "2026-07-28");
      assertThatThrownBy(() -> bob.bean(RemoteSessions.class).request(grant, stale, java.time.Duration.ofSeconds(10)))
          .isInstanceOfSatisfying(PeerUnavailable.class, e -> assertThat(e.code()).isEqualTo("terms-changed"));
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 2);

      // Allow the host's five-second debounce and the recipient's catalog fetch, which can take 20 seconds.
      Duration propagationTimeout = Duration.ofSeconds(40);
      // With recipient-owned approvals, the host can delegate a read and later return it to unattended reads.
      TeamFixtures.mode(host, "stage-share", "stage-db", "sql_query", Mode.APPROVAL);
      TestCore.await(() -> tool(tools(bob, "my-dev", added.connection()), "stage_sql_query").forward() == null,
          "the recipient to receive the approval rule for a read", propagationTimeout);
      var heldRead = call(bob, "my-dev", "stage_sql_query", "stage-db", "select 2");
      assertThat(heldRead.approval()).isNotNull();
      assertThat(bob.bean(ApprovalService.class).pending()).extracting(ApprovalView::id)
          .contains(heldRead.approval().handle());
      assertThat(host.bean(ApprovalService.class).pending()).isEmpty();
      TeamFixtures.mode(host, "stage-share", "stage-db", "sql_query", Mode.READ_ONLY);
      TestCore.await(() -> "Read only".equals(tool(tools(bob, "my-dev", added.connection()), "stage_sql_query").mode()),
          "the recipient to resume Forward", propagationTimeout);
      var resumedRead = call(bob, "my-dev", "stage_sql_query", "stage-db", "select 3");
      assertThat(resumedRead.approval()).isNull();
      assertThat(resumedRead.isError()).isFalse();
    }
  }

  @Test
  void hostModeChangesReachForwardedToolsWhileExplicitLocalChoicesSurvive() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-rules-host");
        TestCore bob = world.start("peer-rules-bob")) {
      String grant = shared(world, host, bob, "host");
      ReceivedShares received = bob.bean(ReceivedShares.class);
      String forward = "grshare-stage-analytics";
      TeamFixtures.emptyEndpoint(bob, "ask-here");
      String connection = received.use(grant, "ask-here", null).connection();
      TeamFixtures.emptyEndpoint(bob, "disabled-here");
      received.use(grant, "disabled-here", null);
      setMode(bob, "ask-here", connection, "stage_sql_query", Mode.APPROVAL);
      setMode(bob, "disabled-here", connection, "stage_sql_query", Mode.OFF);

      EndpointTools.ToolRow initial = tool(tools(bob, forward, connection), "stage_sql_query");
      String initialHash = initial.definitionHash();
      assertThat(initial.description()).isNotBlank();
      int before = FakeConnectors.EXECUTIONS.size();
      assertThat(call(bob, forward, "stage_sql_query", "stage-db", "select 1").approval()).isNull();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      assertThat(received.list().getFirst().connected()).isTrue();

      // A change on the host reaches the already-open session without another call, reconnect or manual refresh.
      TeamFixtures.mode(host, "stage-share", "stage-db", "sql_query", Mode.APPROVAL);
      TestCore.await(() -> !initialHash.equals(tool(tools(bob, forward, connection), "stage_sql_query")
          .definitionHash()), "the host approval rule to arrive");
      EndpointTools.ToolRow changed = tool(tools(bob, forward, connection), "stage_sql_query");
      assertThat(changed.description()).isNotEqualTo(initial.description());
      assertThatThrownBy(() -> bob.bean(EndpointTools.class).setMode(forward, changed.toolKey(), connection,
          Mode.READ_ONLY, initialHash, null, changed.version(), "test"))
          .as("a mode edit must still identify the listing the person reviewed").isInstanceOf(ProblemException.class);
      PlaygroundService.CallResult held = call(bob, forward, "stage_sql_query", "stage-db", "select 2");
      assertThat(held.approval()).as(held.text()).isNotNull();
      assertThat(bob.bean(ApprovalService.class).pending()).isEmpty();
      assertThat(host.bean(ApprovalService.class).pending()).extracting(ApprovalView::id)
          .containsExactly(held.approval().handle());
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      approve(host, held.approval().handle());
      TestCore.await(() -> status(bob, forward, held.approval().handle()).contains("completed"), "the host to approve");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 2);

      TeamFixtures.mode(host, "stage-share", "stage-db", "sql_query", Mode.READ_ONLY);
      TestCore.await(() -> initialHash.equals(tool(tools(bob, forward, connection), "stage_sql_query")
          .definitionHash()), "the restored read rule to arrive");
      assertThat(tool(tools(bob, forward, connection), "stage_sql_query").mode()).isEqualTo("Read only");
      assertThat(tool(tools(bob, "disabled-here", connection), "stage_sql_query").description())
          .isEqualTo(initial.description());
      PlaygroundService.CallResult read = call(bob, forward, "stage_sql_query", "stage-db", "select 3");
      assertThat(read.isError()).as(read.text()).isFalse();
      assertThat(read.approval()).isNull();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 3);
      assertThat(host.bean(ApprovalService.class).pending()).isEmpty();
      assertThat(bob.bean(ApprovalService.class).pending()).isEmpty();

      assertThat(tool(tools(bob, "disabled-here", connection), "stage_sql_query").mode()).isEqualTo("Off");
      assertThat(call(bob, "disabled-here", "stage_sql_query", "stage-db", "select 4").isError()).isTrue();
      assertThat(tool(tools(bob, "ask-here", connection), "stage_sql_query").mode()).isEqualTo("Approval");
      PlaygroundService.CallResult local = call(bob, "ask-here", "stage_sql_query", "stage-db", "select 5");
      assertThat(local.approval()).as(local.text()).isNotNull();
      assertThat(bob.bean(ApprovalService.class).pending()).extracting(ApprovalView::id)
          .containsExactly(local.approval().handle());
      assertThat(host.bean(ApprovalService.class).pending()).isEmpty();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 3);
    }
  }

  @Test
  void movingApprovalToTheRecipientProtectsTheNextCall() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-change-host");
        TestCore bob = world.start("peer-change-bob")) {
      String grant = shared(world, host, bob, "host");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      ReceivedShares received = bob.bean(ReceivedShares.class);
      ReceivedShares.Added added = received.use(grant, "my-dev", null);
      assertThat(tool(tools(bob, "my-dev", added.connection()), "stage_sql_execute").mode()).isEqualTo("Bypass");
      assertThat(call(bob, "my-dev", "stage_sql_query", "stage-db", "select 1").isError()).isFalse();

      // The host leaves approvals to the recipient: sessions end, and the next one starts with the new catalog.
      String share = host.bean(Shares.class).list().get(0).id();
      host.bean(Shares.class).update(share, "recipient", null, null);
      TestCore.await(() -> !received.list().get(0).connected(), "the host to close the session");
      int before = FakeConnectors.EXECUTIONS.size();
      PlaygroundService.CallResult write = call(bob, "my-dev", "stage_sql_execute", "stage-db", "delete from t");
      assertThat(FakeConnectors.EXECUTIONS).as("a change never runs unasked across the switch").hasSize(before);
      assertThat(write.isError() || write.approval() != null).as(write.text()).isTrue();
      TestCore.await(() -> "Approval".equals(tool(tools(bob, "my-dev", added.connection()), "stage_sql_execute")
          .mode()), "the tool to wait for the recipient's approval");
      EndpointTools.ToolRow execute = tool(tools(bob, "my-dev", added.connection()), "stage_sql_execute");
      assertThat(execute.forward()).isNull();
      assertThat(received.list().get(0).approvals()).isEqualTo("recipient");
      PlaygroundService.CallResult again = call(bob, "my-dev", "stage_sql_execute", "stage-db", "delete from t");
      assertThat(again.approval()).as(again.text()).isNotNull();
      assertThat(bob.bean(ApprovalService.class).pending()).hasSize(1);
      assertThat(host.bean(ApprovalService.class).pending()).isEmpty();

      // Both endpoints currently ask here. Only one recipient explicitly wants this to continue.
      String pinned = "grshare-stage-analytics";
      setMode(bob, pinned, added.connection(), "stage_sql_execute", Mode.APPROVAL);
      host.bean(Shares.class).update(share, "host", null, null);
      bob.bean(RemoteSessions.class).refresh(grant, Duration.ofSeconds(10));
      TestCore.await(() -> "Bypass".equals(tool(tools(bob, "my-dev", added.connection()), "stage_sql_execute")
          .mode()), "the unpinned tool to forward to the host again");
      assertThat(tool(tools(bob, pinned, added.connection()), "stage_sql_execute").mode()).isEqualTo("Approval");
    }
  }

  @Test
  void aRevokedShareEndsOnTheRecipientAtItsNextCall() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-revoke-host");
        TestCore bob = world.start("peer-revoke-bob")) {
      String grant = shared(world, host, bob, "host");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      ReceivedShares received = bob.bean(ReceivedShares.class);
      ReceivedShares.Added added = received.use(grant, "my-dev", null);
      assertThat(call(bob, "my-dev", "stage_sql_query", "stage-db", "select 1").isError()).isFalse();

      host.bean(Shares.class).revokeGrant(grant);
      int before = FakeConnectors.EXECUTIONS.size();
      PlaygroundService.CallResult after = call(bob, "my-dev", "stage_sql_query", "stage-db", "select 2");
      assertThat(after.isError()).isTrue();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);
      // The host's link refuses the session for a revoked grant; nothing here took the Team Service's word for it.
      assertThat(received.list().get(0).state()).as("only the host's own word ends it here").isIn("added", "revoked");
      assertThat(bob.jdbc().queryForObject("select count(*) from connection where name = ?", Integer.class,
          added.connection())).isLessThanOrEqualTo(1);
    }
  }

  @Test
  void aToolOfAShareThatEndedSaysThatItEndedAndWhoEndedIt() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-departed-host");
        TestCore bob = world.start("peer-departed-bob")) {
      String grant = shared(world, host, bob, "host");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      ReceivedShares received = bob.bean(ReceivedShares.class);
      received.use(grant, "my-dev", null);
      assertThat(call(bob, "my-dev", "stage_sql_query", "stage-db", "select 1").isError()).isFalse();
      TestCore.await(() -> bob.bean(TeamEvents.class).connected(), "Bob's realtime channel");

      EndpointSnapshotService snapshots = bob.bean(EndpointSnapshotService.class);
      EndpointSnapshot admitted = snapshots.bySlug("my-dev").orElseThrow();
      // The host's signed revocation ends the grant here: the share's connection, and its tools, leave the endpoint.
      host.bean(Shares.class).revokeGrant(grant);
      TestCore.await(() -> "revoked".equals(received.list().get(0).state()), "the revocation to arrive");
      int before = FakeConnectors.EXECUTIONS.size();
      PlaygroundService.CallResult after = call(bob, "my-dev", "stage_sql_query", "stage-db", "select 2");
      assertThat(after.isError()).isTrue();
      assertThat(after.text()).as("taken away, not a name that never existed")
          .isEqualTo("stage_sql_query left this endpoint: “Stage analytics” was revoked by alice@acme.test. "
              + "Not executed.");
      TestCore.await(() -> snapshots.bySlug("my-dev").orElseThrow().connections().isEmpty(),
          "the ended connection to leave the endpoint");
      // This call resolved the old endpoint just before revocation, then reached final admission after removal.
      ObjectNode params = TeamsJson.object().put("name", "stage_sql_query");
      params.putObject("arguments").put("host_connection", "stage-db").put("sql", "select 3");
      var request = new Envelope(Era.LEGACY, Era.LEGACY_VERSION, TeamsJson.NODES.numberNode(1), "tools/call",
          params, null, null, null);
      McpDispatcher dispatcher = bob.bean(McpDispatcher.class);
      var stale = dispatcher.dispatch(request, PlaygroundService.CALLER, admitted, null).body();
      assertThat(stale.path("result").path("isError").asBoolean()).isTrue();
      assertThat(stale.at("/result/content/0/text").asString()).isEqualTo(after.text());
      var other = new Caller(Caller.Kind.TEAM_PEER, "another-grant", "another teammate", null, Ingress.TEAM_PEER, null);
      var hidden = dispatcher.dispatch(request, other, admitted, null).body();
      assertThat(hidden.has("error") || hidden.at("/result/isError").asBoolean()).isTrue();
      assertThat(hidden.toString()).doesNotContain("alice@acme.test", "was revoked by");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);
      ConnectionConfig original = admitted.connections().getFirst().config();
      var replacement = new ConnectionConfig(original.id(), original.name(), original.type(), original.env(),
          original.version() + 1, TeamsJson.object().put("grant", "different-grant"), Set.of(), null);
      assertThat(bob.bean(DepartedTools.class).tool(admitted.id(), "stage_sql_query", replacement))
          .as("a different grant reusing the same connection cannot inherit the old attribution").isEmpty();
      // A name the endpoint never published is still unknown.
      assertThat(call(bob, "my-dev", "stage_sql_nothing", "stage-db", "select 3").text()).contains("Unknown tool");
    }
  }

  @Test
  void aHostThatDoesntAnswerIsSaidSoBeforeTheCallsTimeAndTheNextCallsHearItAtOnce() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-silent-host");
        TestCore bob = world.start("peer-silent-bob")) {
      String grant = shared(world, host, bob, "host");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      bob.bean(ReceivedShares.class).use(grant, "my-dev", null);
      RemoteSessions sessions = bob.bean(RemoteSessions.class);
      sessions.close(grant, "test");

      // The host's GateRook is closed. The bounded session setup reports why the tool could not run.
      AtomicInteger asked = new AtomicInteger();
      List<Duration> given = new java.util.concurrent.CopyOnWriteArrayList<>();
      sessions.carrier((g, timeout) -> {
        asked.incrementAndGet();
        given.add(timeout);
        throw new PeerUnavailable("host-offline", "alice@acme.test's GateRook didn't answer. It may be offline, or "
            + "closed.");
      });
      // Three calls sent together: one opening is tried, and its failure answers all three.
      List<PlaygroundService.CallResult> together = new java.util.concurrent.CopyOnWriteArrayList<>();
      List<Thread> agents = new java.util.ArrayList<>();
      for (int i = 0; i < 3; i++) {
        String sql = "select " + i;
        agents.add(Thread.ofVirtual().start(() -> together.add(call(bob, "my-dev", "stage_sql_query", "stage-db",
            sql))));
      }
      for (Thread t : agents) {
        t.join(30_000);
      }
      assertThat(together).hasSize(3).allSatisfy(r -> {
        assertThat(r.isError()).isTrue();
        assertThat(r.text()).contains("alice@acme.test's GateRook didn't answer. It may be offline, or closed.")
            .doesNotContain("No answer from");
      });
      assertThat(asked).hasValue(1);
      assertThat(given).singleElement().satisfies(d -> assertThat(d).isLessThanOrEqualTo(Duration.ofSeconds(30)));
      // A call sent later (more than a second after those) tries again, and gets through now that the host answers.
      sessions.carrier(pipeTo(host));
      Thread.sleep(1500);
      PlaygroundService.CallResult later = call(bob, "my-dev", "stage_sql_query", "stage-db", "select 3");
      assertThat(later.isError()).as(later.text()).isFalse();
    }
  }

  @Test
  void aColdSessionCanOpenBeforeTheFiveSecondToolDeadlineStarts() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-cold-host");
        TestCore bob = world.start("peer-cold-bob")) {
      String grant = shared(world, host, bob, "host");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      bob.bean(ReceivedShares.class).use(grant, "my-dev", null);
      EndpointService endpoints = bob.bean(EndpointService.class);
      endpoints.updateSettings("my-dev", new EndpointService.SettingsUpdate(null, null, null,
          TeamsJson.object().put("toolTimeoutSeconds", 5), null, null, null), endpoints.get("my-dev").version(), "test");
      RemoteSessions sessions = bob.bean(RemoteSessions.class);
      sessions.close(grant, "test a cold connection");
      var catalogs = bob.bean(com.gaterook.core.teams.internal.PeerCatalogs.class);
      var lastFetch = catalogs.fetchedAt(grant).orElseThrow();
      PeerCarrier piped = pipeTo(host);
      List<Duration> openings = new java.util.concurrent.CopyOnWriteArrayList<>();
      sessions.carrier((g, timeout) -> {
        openings.add(timeout);
        Duration delay = Duration.ofMillis(5500);
        if (timeout.compareTo(delay) < 0) {
          throw new PeerUnavailable("host-offline", "The channel did not open within its budget");
        }
        try {
          Thread.sleep(delay);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          throw new PeerUnavailable("failed", "Interrupted while opening the channel");
        }
        return piped.open(g, timeout);
      });

      int before = FakeConnectors.EXECUTIONS.size();
      var read = call(bob, "my-dev", "stage_sql_query", "stage-db", "select 1");
      assertThat(read.isError()).as(read.text()).isFalse();
      assertThat(openings).singleElement().satisfies(d ->
          assertThat(d).isBetween(Duration.ofSeconds(25), Duration.ofSeconds(30)));
      assertThat(catalogs.fetchedAt(grant).orElseThrow()).isAfter(lastFetch);
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 1);
      assertThat(FakeConnectors.EXECUTIONS.get(before).sql()).isEqualTo("select 1");
      var hostPolicy = TestCore.json(host.jdbc().queryForObject(
          "select facets from tool_call where tool_name = 'sql_query' and phase = 'received'", String.class));
      assertThat(hostPolicy.at("/policy/limits/statementTimeoutMs").asLong()).isEqualTo(5_000);

      // An already connected recipient still enforces its own reply deadline.
      endpoints.updateSettings("my-dev", new EndpointService.SettingsUpdate(null, null, null,
          TeamsJson.object().put("toolTimeoutSeconds", 1), null, null, null), endpoints.get("my-dev").version(), "test");
      var slow = call(bob, "my-dev", "stage_sql_query", "stage-db", "select sleep(2500)");
      assertThat(slow.isError()).as(slow.text()).isTrue();
      assertThat(bob.jdbc().queryForList("select error_kind from tool_call where call_id = ?", String.class,
          slow.callId())).contains("TIMEOUT");
      assertThat(openings).hasSize(1);
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 2);
    }
  }

  @Test
  void switchingTheReceivedToolOffDuringSetupStopsTheCallBeforeDispatch() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-pause-host");
        TestCore bob = world.start("peer-pause-bob"); var caller = Executors.newVirtualThreadPerTaskExecutor()) {
      String grant = shared(world, host, bob, "host");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      String connection = bob.bean(ReceivedShares.class).use(grant, "my-dev", null).connection();
      RemoteSessions sessions = bob.bean(RemoteSessions.class);
      sessions.close(grant, "test a cold connection");
      CountDownLatch opening = new CountDownLatch(1);
      CountDownLatch resume = new CountDownLatch(1);
      PeerCarrier piped = pipeTo(host);
      sessions.carrier((g, timeout) -> {
        opening.countDown();
        try {
          if (!resume.await(timeout.toMillis(), TimeUnit.MILLISECONDS)) {
            throw new PeerUnavailable("host-offline", "Channel opening timed out");
          }
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          throw new PeerUnavailable("failed", "Interrupted while opening the channel");
        }
        return piped.open(g, timeout);
      });

      int before = FakeConnectors.EXECUTIONS.size();
      var request = caller.submit(() -> call(bob, "my-dev", "stage_sql_query", "stage-db", "select 1"));
      try {
        assertThat(opening.await(10, TimeUnit.SECONDS)).as("the read is waiting for its channel").isTrue();
        setMode(bob, "my-dev", connection, "stage_sql_query", Mode.OFF);
      } finally {
        resume.countDown();
      }
      var result = request.get(10, TimeUnit.SECONDS);
      assertThat(result.isError()).as(result.text()).isTrue();
      assertThat(result.text()).contains("Access to this shared tool changed. Nothing ran.");
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);
    }
  }

  @Test
  void callsSentTogetherWhileTheSessionOpensAllRunInTurn() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-crowd-host");
        TestCore bob = world.start("peer-crowd-bob")) {
      String grant = shared(world, host, bob, "host");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      bob.bean(ReceivedShares.class).use(grant, "my-dev", null);
      RemoteSessions sessions = bob.bean(RemoteSessions.class);
      sessions.close(grant, "test");
      // A session that takes a while to open, as one over WebRTC does.
      PeerCarrier piped = pipeTo(host);
      sessions.carrier((g, timeout) -> {
        try {
          Thread.sleep(800);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
        }
        return piped.open(g, timeout);
      });
      int before = FakeConnectors.EXECUTIONS.size();
      List<Thread> agents = new java.util.ArrayList<>();
      List<PlaygroundService.CallResult> results = new java.util.concurrent.CopyOnWriteArrayList<>();
      for (int i = 0; i < 12; i++) {
        String sql = "select " + i;
        agents.add(Thread.ofVirtual().start(() -> results.add(call(bob, "my-dev", "stage_sql_query", "stage-db",
            sql))));
      }
      for (Thread t : agents) {
        t.join(30_000);
      }
      // Three run at once as the host allows; the others wait their turn instead of hearing that three are running.
      assertThat(results).hasSize(12).allSatisfy(r -> assertThat(r.isError()).as(r.text()).isFalse());
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before + 12);
    }
  }

  @Test
  void aCatalogCountsOnlyAsTheHostsDeviceSignedIt() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-catalog-host");
        TestCore bob = world.start("peer-catalog-bob")) {
      String grant = shared(world, host, bob, "host");
      RemoteSessions sessions = bob.bean(RemoteSessions.class);
      DeviceKey alice = host.bean(com.gaterook.core.teams.internal.TeamAccounts.class).key();
      String bobDevice = bob.bean(Teams.class).status().device().id();
      String share = host.bean(Shares.class).list().get(0).id();
      DeviceKey mallory = DeviceKey.generate(world.random);

      // What the approval made this computer fetch from the real host is here first.
      TestCore.await(() -> bob.jdbc().queryForObject("select count(*) from team_catalog", Long.class) == 1,
          "the catalog fetched after the approval");
      sessions.close(grant, "test");

      // The test plays the host's end of the session, with the host's own key, and answers with what it likes.
      java.util.concurrent.atomic.AtomicReference<ObjectNode> answer = new java.util.concurrent.atomic.AtomicReference<>();
      List<String> received = new java.util.concurrent.CopyOnWriteArrayList<>();
      AtomicInteger n = new AtomicInteger();
      sessions.carrier((g, timeout) -> {
        String session = String.format("ps_fake%017d", n.incrementAndGet());
        TeamWorld.Pipe[] pipe = TeamWorld.Pipe.pair();
        PeerSession.respond(new Gsp.Params(alice, null, session, g.id(), Gsp.Purpose.REMOTE, bobDevice,
            (device, certificate) -> world.deviceKeys.get(bobDevice), DTLS_HOST, DTLS_PEER, world.random), pipe[0],
            (grantId, message) -> {
              received.add(message.path("t").asString());
              return answer.get().deepCopy().put("id", message.path("id").asLong());
            });
        return new PeerCarrier.Channel(session, pipe[1], DTLS_PEER, DTLS_HOST);
      });
      String body = new String(bob.jdbc().queryForObject("select body from team_catalog", byte[].class),
          java.nio.charset.StandardCharsets.UTF_8);

      answer.set(catalog(world.org, alice, share, 1, body, body));
      assertThat(sessions.refresh(grant, Duration.ofSeconds(10))).as("the approved catalog is already installed").isFalse();
      long held = bob.jdbc().queryForObject("select count(*) from team_catalog", Long.class);
      assertThat(held).isEqualTo(1);
      String hash = bob.jdbc().queryForObject("select hash from team_catalog", String.class);

      // Even a connected host must refresh an aged catalog before it receives a tool request.
      var stored = bob.bean(com.gaterook.core.teams.internal.ReceivedStore.class);
      var aged = stored.catalog(grant).orElseThrow();
      aged.seen(aged.fetchedAt().minus(Duration.ofMinutes(11)));
      stored.save(aged);
      answer.set(catalog(world.org, mallory, share, 1, body, body));
      received.clear();
      var refused = call(bob, "grshare-stage-analytics", "stage_sql_query", "stage-db", "select 1");
      assertThat(refused.isError()).as(refused.text()).isTrue();
      assertThat(refused.text()).contains("catalog that doesn't verify");
      assertThat(received).containsExactly("catalog.get");

      // Another body than the statement names; another device's signature; another share; an older version.
      for (ObjectNode bad : List.of(catalog(world.org, alice, share, 1, body, body + " "),
          catalog(world.org, mallory, share, 1, body, body), catalog(world.org, alice, "sh_other00000000000000001", 1, body, body),
          catalog(world.org, alice, share, 0, body.replace("\"version\":1", "\"version\":0"),
              body.replace("\"version\":1", "\"version\":0")))) {
        sessions.close(grant, "test");
        answer.set(bad);
        assertThatThrownBy(() -> sessions.refresh(grant, Duration.ofSeconds(10))).isInstanceOf(PeerUnavailable.class)
            .hasMessageContaining("doesn't verify");
        assertThat(bob.jdbc().queryForObject("select hash from team_catalog", String.class))
            .as("the catalog this computer holds stays").isEqualTo(hash);
      }

      // A signed schema change still needs review even when the mode and review hints are unchanged.
      var revision = (ObjectNode) TeamsJson.MAPPER.readTree(body);
      revision.put("version", 2);
      for (var entry : revision.path("tools")) {
        if (entry.path("name").asString().equals("sql_query")) {
          var properties = (ObjectNode) entry.path("inputSchema").path("properties");
          properties.putObject("newFilter").put("type", "string");
        }
      }
      String newer = TeamsJson.MAPPER.writeValueAsString(revision);
      sessions.close(grant, "test");
      answer.set(catalog(world.org, alice, share, 2, newer, newer));
      assertThat(sessions.refresh(grant, Duration.ofSeconds(10))).isTrue();
      String endpoint = "grshare-stage-analytics";
      String connection = bob.bean(ReceivedShares.class).list().getFirst().connection();
      TestCore.await(() -> "Approval".equals(tool(tools(bob, endpoint, connection), "stage_sql_query").mode()),
          "the new input schema to require local review");
      setMode(bob, endpoint, connection, "stage_sql_query", Mode.READ_ONLY);
      assertThat(tool(tools(bob, endpoint, connection), "stage_sql_query").mode()).isEqualTo("Read only");

      // The older catalog never comes back.
      sessions.close(grant, "test");
      answer.set(catalog(world.org, alice, share, 1, body, body));
      assertThatThrownBy(() -> sessions.refresh(grant, Duration.ofSeconds(10))).isInstanceOf(PeerUnavailable.class);
      assertThat(bob.jdbc().queryForObject("select share_version from team_catalog", Long.class)).isEqualTo(2);

      // A catalog edited in this computer's own database brings no tool.
      bob.jdbc().update("update team_catalog set body = ?", (newer + " ")
          .getBytes(java.nio.charset.StandardCharsets.UTF_8));
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      sessions.carrier((g, timeout) -> {
        throw new PeerUnavailable("host-offline", "offline");
      });
      sessions.close(grant, "test");
      assertThatThrownBy(() -> bob.bean(ReceivedShares.class).use(grant, "my-dev", null))
          .isInstanceOf(ProblemException.class);
    }
  }

  /** A host's answer to {@code catalog.get}: {@code signed} is the body the statement names, {@code sent} the one sent. */
  private static ObjectNode catalog(String org, DeviceKey key, String share, long version, String signed,
      String sent) {
    String hash = B64.encode(Hashes.sha256(signed.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
    ObjectNode statement = TeamsJson.object().put("share", share).put("version", version).put("hash", hash);
    String jws = Statements.sign(key, Statements.Type.CATALOG, org, null, statement,
        java.time.Instant.now(), new java.security.SecureRandom()).jws();
    return TeamsJson.object().put("t", "catalog").put("version", version).put("hash", hash)
        .put("body", B64.encode(sent.getBytes(java.nio.charset.StandardCharsets.UTF_8))).put("statement", jws);
  }

  // ── Helpers ────────────────────────────────────────────────────────────────────────────────────────────────

  /** Alice shares stage-share with bob, bob accepts, alice approves, bob takes the grant; returns its id. */
  /**
   * What an agent reads of a teammate's tool names the sharer's connection, which host_connection takes, and never
   * this computer's connection for the share, which no call of that tool takes.
   */
  @Test
  void anAgentReadsTheSharersConnectionNameOnly() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("peer-words-host");
        TestCore bob = world.start("peer-words-bob")) {
      String grant = shared(world, host, bob, "host");
      TeamFixtures.emptyEndpoint(bob, "my-dev");
      String local = bob.bean(ReceivedShares.class).use(grant, "my-dev", null).connection();
      EndpointSnapshot endpoint = bob.bean(EndpointSnapshotService.class).bySlug("my-dev").orElseThrow();
      ToolCatalog.PublishedTool tool = bob.bean(ToolCatalog.class).forEndpoint(endpoint).tool("stage_sql_query")
          .orElseThrow();
      assertThat(tool.description()).contains("Connections: stage-db (").doesNotContain(local);
      assertThat(tool.clientInputSchema().path("properties").path("host_connection").path("description")
          .asString()).contains("never a connection name of this computer");
      EndpointService endpoints = bob.bean(EndpointService.class);
      endpoints.updateSettings("my-dev", new EndpointService.SettingsUpdate(null, null, null, null, null, null, null,
          TeamsJson.object().put("mode", "search")), endpoints.get("my-dev").version(), "test");
      PlaygroundService.CallResult found = bob.bean(PlaygroundService.class).call("my-dev", "find_tools",
          TeamsJson.object().set("names", TeamsJson.MAPPER.createArrayNode().add("stage_sql_query")),
          PlaygroundService.LEGACY);
      assertThat(found.text()).as(found.text()).contains("stage-db", "runs on a teammate's computer")
          .doesNotContain(local);
      assertThat(call(bob, "my-dev", "stage_sql_query", "stage-db", "select 1").isError()).isFalse();
    }
  }

  static String shared(TeamWorld world, TestCore host, TestCore bob, String approvals) throws Exception {
    world.signIn(host, "alice");
    TeamFixtures.endpoint(host, "stage-share", "stage-db");
    Shares.Share share = TeamFixtures.share(host, "stage-share", "stage-db", "Stage analytics", "bob@acme.test",
        approvals);
    world.signIn(bob, "bob");
    String request = TeamFixtures.accept(world, bob, "bob");
    bob.bean(RemoteSessions.class).carrier(pipeTo(host));
    Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);
    // Taken here, or a moment earlier when the Team Service's event said the request was decided.
    bob.bean(ReceivedShares.class).sync();
    assertThat(bob.jdbc().queryForObject("select count(*) from team_grant where id = ? and role = 'recipient'",
        Integer.class, grant.id())).isEqualTo(1);
    return grant.id();
  }

  /** A carrier that pipes a session straight to the host core's answering side. */
  static PeerCarrier pipeTo(TestCore host) {
    AtomicInteger sessions = new AtomicInteger();
    return (grant, timeout) -> {
      String session = String.format("ps_test%017d", sessions.incrementAndGet());
      TeamWorld.Pipe[] pipe = TeamWorld.Pipe.pair();
      try {
        host.bean(PeerSessions.class).respond(session, grant.id(), DTLS_HOST, DTLS_PEER, pipe[0]);
      } catch (IllegalStateException e) {
        throw new PeerUnavailable("host-offline", e.getMessage());
      }
      return new PeerCarrier.Channel(session, pipe[1], DTLS_PEER, DTLS_HOST);
    };
  }

  private static List<EndpointTools.ToolRow> tools(TestCore core, String slug, String connection) {
    return core.bean(EndpointTools.class).list(slug).stream().filter(g -> connection.equals(g.connection()))
        .findFirst().orElseThrow().tools();
  }

  private static EndpointTools.ToolRow tool(List<EndpointTools.ToolRow> tools, String name) {
    return tools.stream().filter(t -> t.name().equals(name)).findFirst().orElseThrow(() -> new AssertionError(
        "No tool " + name + " among " + tools.stream().map(EndpointTools.ToolRow::name).toList()));
  }

  /** Sets a mode as the tool list does: for the definition and the row version it shows now. */
  private static void setMode(TestCore core, String slug, String connection, String tool, Mode mode) {
    for (int attempt = 0; ; attempt++) {
      EndpointSnapshot s = core.bean(EndpointSnapshotService.class).bySlug(slug).orElseThrow();
      EndpointSnapshot.Pair pair = s.pairs().stream().filter(p -> p.connectionName().equals(connection)
          && p.tool().name().equals(tool)).findFirst().orElseThrow();
      String hash = tool(tools(core, slug, connection), tool).definitionHash();
      try {
        core.bean(EndpointTools.class).setMode(slug, pair.toolKey(), connection, mode, hash, null, pair.rowVersion(),
            "test");
        return;
      } catch (org.springframework.dao.OptimisticLockingFailureException e) {
        // The endpoint was bringing the connection's tools in line at that moment: look again, as a person would.
        if (attempt == 5) {
          throw e;
        }
      }
    }
  }

  static PlaygroundService.CallResult call(TestCore core, String slug, String tool, String hostConnection,
      String sql) {
    ObjectNode args = TeamsJson.object().put("host_connection", hostConnection).put("sql", sql);
    return core.bean(PlaygroundService.class).call(slug, tool, args, PlaygroundService.LEGACY);
  }

  /** The state of an approval that waits on the host, asked through the share as an agent would. */
  private static String status(TestCore core, String slug, String handle) {
    PlaygroundService.CallResult r = core.bean(PlaygroundService.class).call(slug, "stage_approval_status",
        TeamsJson.object().put("handle", handle), PlaygroundService.LEGACY);
    return r.structured() == null ? r.text() : r.structured().path("status").asString("") + " " + r.text();
  }

  private static void approve(TestCore core, String id) {
    ApprovalService approvals = core.bean(ApprovalService.class);
    ApprovalView a = approvals.pending().stream().filter(x -> x.id().equals(id)).findFirst().orElseThrow();
    approvals.decide(a.id(), ApprovalService.Decision.APPROVE, "app", null, a.digest());
  }
}
