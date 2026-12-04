package com.gaterook.core.connectors.plugins;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.connector.api.ToolCall;
import com.gaterook.connectors.support.SqlHistoryPolicy;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

class ModuleSqlHistoryTest {

  private static final SqlHistoryPolicy POLICY = (dialect, sql) -> "SELECT 42".equals(sql);
  private static final ObjectNode GOOD = JsonNodeFactory.instance.objectNode().put("sql", "SELECT 42");
  private static final ObjectNode PRIVATE = JsonNodeFactory.instance.objectNode().put("sql", "SELECT private_history");

  @Test
  void everyRawSqlEntryChecksTheLiveAndStoredStatements() {
    for (String[] example : new String[][] {{"oracle", "sql_query"}, {"sqlserver", "sql_execute"},
        {"oracle", "sql_explain"}, {"duckdb", "duckdb_query"}, {"h2", "h2_execute"},
        {"clickhouse", "clickhouse_query"}, {"clickhouse", "clickhouse_explain"}}) {
      String type = example[0];
      var good = new ToolCall("id", example[1], "dev", GOOD, null);
      var hidden = new ToolCall("id", example[1], "dev", PRIVATE, null);
      assertThat(ModuleSqlHistory.permits(type, "2.0.1", good, null, null, POLICY)).as(type).isTrue();
      assertThat(ModuleSqlHistory.permits(type, "2.0.1", hidden, GOOD, null, POLICY)).as(type).isFalse();
      assertThat(ModuleSqlHistory.permits(type, "2.0.1", good, PRIVATE, null, POLICY)).as(type).isFalse();
      ObjectNode retained = JsonNodeFactory.instance.objectNode().set("arguments", PRIVATE);
      assertThat(ModuleSqlHistory.permits(type, "2.0.2", good, null, retained, POLICY)).as(type).isFalse();
      assertThat(ModuleSqlHistory.permits(type, "2.0.2", good, null, null, null)).as(type).isFalse();
    }
  }

  @Test
  void bothSqlTemplateRepresentationsAreCheckedAndLegacyProcessListsStayClosed() {
    ObjectNode binding = GOOD.deepCopy().put("jdbc", "SELECT 42");
    var template = new ToolCall("id", "my_report", "dev", JsonNodeFactory.instance.objectNode(),
        new ToolCall.TemplateBinding("template", 1, "report", binding));
    assertThat(ModuleSqlHistory.permits("oracle", "2.0.1", template, null, null, POLICY)).isTrue();
    binding.put("jdbc", "SELECT private_history");
    assertThat(ModuleSqlHistory.permits("oracle", "2.0.1", template, null, null, POLICY)).isFalse();
    binding.put("jdbc", "SELECT 42").put("sql", "SELECT private_history");
    assertThat(ModuleSqlHistory.permits("sqlserver", "2.0.2", template, null, null, POLICY)).isFalse();
    var list = new ToolCall("id", "clickhouse_running_queries", "dev", JsonNodeFactory.instance.objectNode(), null);
    assertThat(ModuleSqlHistory.permits("clickhouse", "2.0.1", list, null, null, POLICY)).isFalse();
    assertThat(ModuleSqlHistory.permits("clickhouse", "2.0.2", list, null, null, POLICY)).isTrue();
  }
}
