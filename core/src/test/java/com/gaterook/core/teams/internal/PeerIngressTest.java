package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import com.gaterook.core.connections.ConnectionConfigs;
import com.gaterook.core.mcp.McpGateway;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.TeamsJson;
import java.nio.file.Path;
import java.time.Clock;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.sqlite.SQLiteDataSource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

class PeerIngressTest {

  /**
   * A connection runs 4 calls at once by default, the host's own agents' among them: a teammate whose policy allows 4
   * at once never takes the last place.
   */
  @Test
  void aTeammateLeavesAConnectionsLastPlaceToTheHost(@TempDir Path home) {
    SQLiteDataSource database = new SQLiteDataSource();
    database.setUrl("jdbc:sqlite:" + home.resolve("budgets.db"));
    new JdbcTemplate(database).execute("CREATE TABLE team_peer_usage(org_id TEXT, account_key TEXT, bucket_ms INTEGER, "
        + "calls INTEGER, bytes INTEGER, PRIMARY KEY(org_id, account_key, bucket_ms))");
    PeerBudgets budgets = new PeerBudgets(database, Clock.systemUTC());
    TeamShareEntity share = mock(TeamShareEntity.class);
    when(share.orgId()).thenReturn("org");
    when(share.approvals()).thenReturn("host");
    TeamGrantEntity grant = mock(TeamGrantEntity.class);
    when(grant.id()).thenReturn("gr_bob");
    when(grant.counterpartAccount()).thenReturn("bob");
    JsonNodeFactory numbers = JsonNodeFactory.instance;
    GrantGate gate = mock(GrantGate.class);
    when(gate.decide("gr_bob", true)).thenReturn(new GrantGate.Decision(null, new GrantGate.Open(grant, share, null,
        Map.<String, JsonNode>of("remote.limits.bytesPerHour", numbers.numberNode(1_000_000L),
            "remote.limits.callsPerMinute", numbers.numberNode(60), "remote.limits.concurrent",
            numbers.numberNode(4)))));
    McpGateway gateway = mock(McpGateway.class);
    when(gateway.handlePeer(any(), any(), any(), any(), any())).thenReturn(new McpGateway.Response(200, null));
    PeerIngress ingress = new PeerIngress(mock(ShareStore.class), gate, gateway, mock(CopyVersions.class),
        mock(TeamAccounts.class), mock(EventBus.class), Clock.systemUTC(), budgets, mock(Catalogs.class),
        mock(ConnectionConfigs.class));
    ObjectNode call = TeamsJson.object().put("t", "rpc").put("id", 4);
    call.putObject("request").put("jsonrpc", "2.0").put("id", 4).put("method", "tools/call").putObject("params")
        .put("name", "sql_query");

    // Three of Bob's calls run.
    PeerBudgets.Subject bob = new PeerBudgets.Subject("org", "bob");
    for (int i = 0; i < 3; i++) {
      assertThat(budgets.begin(bob, 60, 4)).isTrue();
    }
    assertThat(ingress.handle("gr_bob", call).path("code").asString()).isEqualTo("over-limit");
    verifyNoInteractions(gateway);
    budgets.finish(bob);
    assertThat(ingress.handle("gr_bob", call).path("t").asString()).isEqualTo("rpc");
  }
}
