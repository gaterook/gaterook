package com.gaterook.core.connectors.plugins;

import com.gaterook.connector.api.ToolCall;
import com.gaterook.connectors.support.SqlHistoryPolicy;
import com.gaterook.plugin.protocol.Semver;
import tools.jackson.databind.JsonNode;

/** Checks the SQL a shipped database module can run, including older packages that predate the history policy. */
final class ModuleSqlHistory {

  private ModuleSqlHistory() {}

  static boolean permits(String type, String version, ToolCall call, JsonNode approved, JsonNode prepared,
      SqlHistoryPolicy policy) {
    boolean jdbc = "oracle".equals(type) || "sqlserver".equals(type);
    if (!jdbc && !"clickhouse".equals(type) && !"duckdb".equals(type) && !"h2".equals(type)) {
      return true;
    }
    if (call.template() != null) {
      JsonNode binding = call.template().binding();
      return jdbc && binding != null && permitsSql(type, binding.path("sql"), policy)
          && permitsSql(type, binding.path("jdbc"), policy) && permitsRetained(type, approved, policy)
          && permitsRetained(type, prepared, policy);
    }
    if (type.equals("clickhouse") && call.tool().equals("clickhouse_running_queries")) {
      // Before 2.0.2 this tool read the whole server's process list.
      return Semver.parse(version).compareTo(Semver.parse("2.0.2")) >= 0;
    }
    boolean raw = switch (type) {
      case "oracle", "sqlserver" -> call.tool().equals("sql_query") || call.tool().equals("sql_execute")
          || call.tool().equals("sql_explain");
      case "clickhouse" -> call.tool().equals("clickhouse_query") || call.tool().equals("clickhouse_explain");
      case "duckdb" -> call.tool().equals("duckdb_query") || call.tool().equals("duckdb_execute");
      case "h2" -> call.tool().equals("h2_query") || call.tool().equals("h2_execute");
      default -> false;
    };
    if (!raw) {
      // Other shipped operations use typed metadata, table names, row values or opaque handles.
      return !call.arguments().has("sql");
    }
    return permitsSql(type, call.arguments().path("sql"), policy) && permitsRetained(type, approved, policy)
        && permitsRetained(type, prepared, policy);
  }

  private static boolean permitsRetained(String type, JsonNode payload, SqlHistoryPolicy policy) {
    if (payload == null || payload.isNull()) {
      return true;
    }
    if (!payload.isObject()) {
      return false;
    }
    if (payload.has("sql") && !permitsSql(type, payload.get("sql"), policy)
        || payload.has("jdbc") && !permitsSql(type, payload.get("jdbc"), policy)) {
      return false;
    }
    JsonNode args = payload.get("arguments");
    return args == null || args.isObject() && (!args.has("sql") || permitsSql(type, args.get("sql"), policy));
  }

  private static boolean permitsSql(String type, JsonNode sql, SqlHistoryPolicy policy) {
    return policy != null && sql.isString() && !sql.asString().isBlank() && policy.permits(type, sql.asString());
  }
}
