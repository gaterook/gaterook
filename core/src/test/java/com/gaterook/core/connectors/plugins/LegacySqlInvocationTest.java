package com.gaterook.core.connectors.plugins;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.connector.api.Classification;
import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.connector.api.ExecContext;
import com.gaterook.connector.api.PolicyView;
import com.gaterook.connector.api.ToolCall;
import com.gaterook.connector.api.ToolDefinition;
import com.gaterook.plugin.protocol.PluginManifest;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class LegacySqlInvocationTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  @Test
  void aNewScopedClickHouseToolCannotReachAStillRunningLegacyHost() throws Exception {
    var descriptor = mock(PluginManifest.class);
    when(descriptor.id()).thenReturn("clickhouse");
    when(descriptor.version()).thenReturn("2.0.2");
    var type = mock(PluginManifest.Type.class);
    when(descriptor.type("clickhouse")).thenReturn(Optional.of(type));
    var manifest = mock(ConnectorManifest.class);
    when(manifest.id()).thenReturn("clickhouse");
    var spec = mock(HostLauncher.Spec.class);
    when(spec.sha256()).thenReturn("new-hash");
    var supervisor = mock(PluginSupervisor.class);
    when(supervisor.spec()).thenReturn(spec);
    var permit = mock(PluginSupervisor.Permit.class);
    when(supervisor.permit(any())).thenReturn(permit);
    var connector = new ModuleConnector(descriptor, manifest, supervisor, null, null, null, deadline -> {}, true,
        (dialect, sql) -> true);
    var list = new ToolCall("call", "clickhouse_running_queries", "dev", JSON.createObjectNode(), null);
    var cfg = mock(ConnectionConfig.class);
    var ctx = mock(ExecContext.class);
    when(ctx.deadline()).thenReturn(java.time.Instant.now().plusSeconds(30));
    // The supervisor already advertises the new spec; the permit still holds a different authenticated instance.
    var old = new HostProcess("clickhouse@2.0.1", "old-hash", 1, null, null, null, java.time.Instant.EPOCH);
    when(permit.host()).thenReturn(old);
    assertThatThrownBy(() -> connector.execute(list, cfg, null, ctx)).isInstanceOf(ConnectorException.class)
        .hasMessageContaining("installed module changed");
    var otherBytes = new HostProcess("clickhouse@2.0.2", "other-hash", 2, null, null, null, java.time.Instant.EPOCH);
    when(permit.host()).thenReturn(otherBytes);
    assertThatThrownBy(() -> connector.execute(list, cfg, null, ctx)).isInstanceOf(ConnectorException.class)
        .hasMessageContaining("installed module changed");
  }

  @Test
  void invalidLiveOrApprovedArgumentsNeverReachTheReleasedHost() throws Exception {
    var descriptor = mock(PluginManifest.class);
    var type = mock(PluginManifest.Type.class);
    when(descriptor.id()).thenReturn("sql-oracle");
    when(descriptor.version()).thenReturn("2.0.1");
    when(descriptor.type("oracle")).thenReturn(Optional.of(type));
    when(type.templateKinds()).thenReturn(List.of());
    when(type.capabilities()).thenReturn(Set.of("prepare"));
    var schema = JSON.readTree("""
        {"type":"object","properties":{"connection":{"type":"string"},"sql":{"type":"string"}},
         "required":["connection","sql"],"additionalProperties":false}""");
    var definition = ToolDefinition.builder("sql_execute").inputSchema(schema).build();
    when(type.tool("sql_execute")).thenReturn(Optional.of(definition));
    var manifest = mock(ConnectorManifest.class);
    when(manifest.id()).thenReturn("oracle");
    var spec = mock(HostLauncher.Spec.class);
    when(spec.sha256()).thenReturn("01c9143cd039242bffc49a8d25da32f515c91e044da2d2c6a2185e5bcd3b5f5a");
    var supervisor = mock(PluginSupervisor.class);
    when(supervisor.spec()).thenReturn(spec);
    var gate = mock(ModuleConnector.Gate.class);
    var connector = new ModuleConnector(descriptor, manifest, supervisor, null, null, null, gate, true, (dialect, sqlText) -> true);
    var cfg = mock(ConnectionConfig.class);
    when(cfg.name()).thenReturn("legacy");
    var ctx = mock(ExecContext.class);
    var policy = mock(PolicyView.class);
    ObjectNode sql = JSON.createObjectNode().put("sql", "UPDATE example SET n = 1");
    var rehearsal = new ToolCall("call", "sql_execute", "legacy", sql.deepCopy().put("rehearse", true), null);
    assertThat(connector.classify(rehearsal, cfg, policy).kind()).isEqualTo(Classification.Kind.DENY);
    assertThatThrownBy(() -> connector.prepare(rehearsal, cfg, null, ctx))
        .isInstanceOf(ConnectorException.class).hasMessageContaining("not supported");
    assertThatThrownBy(() -> connector.execute(rehearsal, cfg, null, ctx))
        .isInstanceOf(ConnectorException.class).hasMessageContaining("not supported");
    var other = new ToolCall("call", "sql_execute", "new", sql, null);
    assertThat(connector.classify(other, cfg, policy).kind()).isEqualTo(Classification.Kind.DENY);

    var ordinary = new ToolCall("call", "sql_execute", "legacy", sql, null);
    when(ctx.approved()).thenReturn(true);
    when(ctx.approvedPayload()).thenReturn(Optional.of(rehearsal.arguments()));
    assertThatThrownBy(() -> connector.execute(ordinary, cfg, null, ctx))
        .isInstanceOf(ConnectorException.class).hasMessageContaining("not supported");
    when(ctx.approvedPayload()).thenReturn(Optional.empty());
    assertThatThrownBy(() -> connector.execute(ordinary, cfg, null, ctx))
        .isInstanceOf(ConnectorException.class).hasMessageContaining("not supported");
    verify(gate, never()).await(any());
  }
}
