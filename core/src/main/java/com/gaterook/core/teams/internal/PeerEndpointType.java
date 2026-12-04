package com.gaterook.core.teams.internal;

import com.gaterook.connector.api.ActionPreview;
import com.gaterook.connector.api.Classification;
import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.Connector;
import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.connector.api.ExecContext;
import com.gaterook.connector.api.HealthResult;
import com.gaterook.connector.api.PolicyView;
import com.gaterook.connector.api.SecretResolver;
import com.gaterook.connector.api.TestResult;
import com.gaterook.connector.api.ToolCall;
import com.gaterook.connector.api.ToolResult;
import com.gaterook.core.connectors.PeerEndpoints;
import com.gaterook.core.platform.CoreBuild;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;

/**
 * The connector type of a share received from a teammate (docs/teams.md §7): a <b>peer endpoint</b>. The type itself
 * declares no tools and holds no secret: a connection's tools come from the host's signed catalog, and the connector
 * that serves it is {@link PeerEndpointConnector}. This bean only answers for a connection without one, whose share
 * ended or whose catalog isn't here: nothing of it runs.
 *
 * <p>The type is of the same kind as an external MCP server: its tools are the connection's own, their definitions
 * are pinned when a mode is set, and it travels in no share file and no import.
 */
@Component
public class PeerEndpointType implements Connector {

  private static final String SCHEMA = """
      {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "additionalProperties": false,
        "required": ["share", "grant", "toolPrefix"],
        "properties": {
          "host": {"type": "string", "title": "Shared by", "maxLength": 320, "readOnly": true},
          "share": {"type": "string", "title": "Share", "maxLength": 64, "readOnly": true},
          "grant": {"type": "string", "title": "Grant", "maxLength": 64, "readOnly": true},
          "toolPrefix": {"type": "string", "title": "Tool prefix", "pattern": "^[a-z][a-z0-9]{0,14}_$",
            "readOnly": true}
        }
      }""";

  private final ConnectorManifest manifest = ConnectorManifest.builder(PeerEndpoints.TYPE, CoreBuild.VERSION,
          ConnectorManifest.Kind.MCP_SERVER)
      .name("Shared by a teammate")
      .icon("users")
      .group("HTTP and MCP")
      .description("Tools a teammate shares with you. Calls run on their GateRook, with their access.")
      .configSchema(JsonMapper.builder().build().readTree(SCHEMA))
      .dynamicTools(true)
      .build();

  @Override
  public ConnectorManifest manifest() {
    return manifest;
  }

  @Override
  public Classification classify(ToolCall call, ConnectionConfig cfg, PolicyView policy) {
    return Classification.deny(policy.rule("no-catalog"), cfg.name() + " shares no tools right now: the share ended, "
        + "or what it lists isn't here yet.", "Open Endpoint sharing › Shared with you to see the share.");
  }

  @Override
  public ActionPreview describeAction(ToolCall call, ConnectionConfig cfg) {
    throw new IllegalArgumentException(cfg.name() + " shares no tools right now");
  }

  @Override
  public TestResult test(ConnectionConfig cfg, SecretResolver secrets, ExecContext ctx) {
    return TestResult.failure("not-shared", cfg.name() + " comes from a teammate's share that isn't shared with this "
        + "computer any more, or whose tools aren't here yet. Open Endpoint sharing › Shared with you to see it.", null);
  }

  @Override
  public HealthResult health(ConnectionConfig cfg, SecretResolver secrets, ExecContext ctx) {
    return HealthResult.unreachable("The share isn't available. Open Endpoint sharing › Shared with you to see it.");
  }

  @Override
  public ToolResult execute(ToolCall call, ConnectionConfig cfg, SecretResolver secrets, ExecContext ctx)
      throws ConnectorException {
    // A call classified while the catalog was live can reach this fallback after the share ends.
    throw ConnectorException.unavailable(cfg.name() + " shares no tools right now, so " + call.tool() + " can't run.",
        null);
  }
}
