package com.gaterook.core.connectors;

import com.gaterook.connector.api.ToolDefinition;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** The signed SQL 2.0.1 packages predate two optional fields of the shared SQL tools. */
public final class LegacySqlModule {

  private LegacySqlModule() {}

  public static boolean pinned(String module, String type, String version, String sha256, boolean signed) {
    if (!signed || !"2.0.1".equals(version) || !("sql-" + type).equals(module)) {
      return false;
    }
    return switch (type) {
      case "oracle" -> "01c9143cd039242bffc49a8d25da32f515c91e044da2d2c6a2185e5bcd3b5f5a".equals(sha256);
      case "sqlserver" -> "f580d13114ca334512251e6cc1d44cf504e372cb39fb6d5dac28eb6d31e91425".equals(sha256);
      default -> false;
    };
  }

  static boolean sameExceptAdditions(ToolDefinition current, ToolDefinition installed) {
    String field = switch (current.name()) {
      case "sql_execute" -> "rehearse";
      case "sql_describe_table" -> "indexHealth";
      default -> null;
    };
    if (field == null) {
      return false;
    }
    JsonNode input = removeOptional(current.inputSchema(), field);
    JsonNode output = current.outputSchema();
    if (field.equals("indexHealth")) {
      output = removeOptional(output, field);
      if (output == null) {
        return false;
      }
    }
    return input != null && ConnectorRegistry.sameContract(new ToolDefinition(current.name(), current.title(),
        current.description(), input, output, current.annotations(), current.nature(), current.defaultMode(),
        current.prodDefaultMode(), current.resultShape(), current.risk(), current.meta()), installed);
  }

  private static JsonNode removeOptional(JsonNode schema, String name) {
    if (!(schema instanceof ObjectNode object) || !object.path("properties").has(name)) {
      return null;
    }
    for (JsonNode required : object.path("required")) {
      if (name.equals(required.asString())) {
        return null;
      }
    }
    ObjectNode copy = object.deepCopy();
    ((ObjectNode) copy.get("properties")).remove(name);
    return copy;
  }
}
