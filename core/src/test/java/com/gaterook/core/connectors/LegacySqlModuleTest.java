package com.gaterook.core.connectors;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.connector.api.ToolDefinition;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

class LegacySqlModuleTest {

  @Test
  void compatibilityRequiresThePinnedPackageTypeAndVersion() {
    String sha = "01c9143cd039242bffc49a8d25da32f515c91e044da2d2c6a2185e5bcd3b5f5a";
    assertThat(LegacySqlModule.pinned("sql-oracle", "oracle", "2.0.1", sha, true)).isTrue();
    assertThat(LegacySqlModule.pinned("sql-oracle", "oracle", "2.0.1", sha, false)).isFalse();
    assertThat(LegacySqlModule.pinned("sql-oracle", "oracle", "2.0.2", sha, true)).isFalse();
    assertThat(LegacySqlModule.pinned("sql-sqlserver", "sqlserver", "2.0.1", sha, true)).isFalse();
    assertThat(LegacySqlModule.pinned("other", "oracle", "2.0.1", sha, true)).isFalse();
    assertThat(LegacySqlModule.pinned("sql-oracle", "oracle", "2.0.1", sha.substring(0, 12), true)).isFalse();
  }

  @Test
  void onlyTheNamedOptionalPropertiesCanDiffer() {
    ObjectNode legacy = JsonNodeFactory.instance.objectNode().put("type", "object").put("additionalProperties", false);
    legacy.putObject("properties").putObject("table").put("type", "string");
    ObjectNode current = legacy.deepCopy();
    ((ObjectNode) current.get("properties")).putObject("indexHealth").put("type", "boolean");
    ToolDefinition old = ToolDefinition.builder("sql_describe_table").inputSchema(legacy).outputSchema(legacy).build();
    ToolDefinition added = ToolDefinition.builder("sql_describe_table").inputSchema(current).outputSchema(current).build();
    assertThat(ConnectorRegistry.sameContract(added, old)).isFalse();
    assertThat(LegacySqlModule.sameExceptAdditions(added, old)).isTrue();
    ToolDefinition differentMode = ToolDefinition.builder("sql_describe_table").inputSchema(legacy).outputSchema(legacy)
        .defaultMode(ToolDefinition.Mode.APPROVAL, ToolDefinition.Mode.APPROVAL).build();
    assertThat(LegacySqlModule.sameExceptAdditions(added, differentMode)).isFalse();
    ObjectNode review = legacy.deepCopy().put("x-requires-human-approval", true);
    assertThat(LegacySqlModule.sameExceptAdditions(added,
        ToolDefinition.builder("sql_describe_table").inputSchema(review).outputSchema(legacy).build())).isFalse();
    current.putArray("required").add("indexHealth");
    assertThat(LegacySqlModule.sameExceptAdditions(added, old)).isFalse();
  }
}
