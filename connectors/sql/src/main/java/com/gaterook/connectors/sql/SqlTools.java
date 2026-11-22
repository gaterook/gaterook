package com.gaterook.connectors.sql;

import com.gaterook.connector.api.ToolDefinition;
import com.gaterook.connector.api.ToolDefinition.Annotations;
import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.connector.api.ToolDefinition.Nature;
import com.gaterook.connector.api.ToolDefinition.ResultShape;
import com.gaterook.connectors.support.SchemaResources;
import java.util.List;

/**
 * The five tools all SQL dialects publish (report 04 §3, kit endpoint-detail). The connectors share names and
 * schemas on purpose: the core merges same-named tools of different types on one endpoint when the schemas are
 * equal up to the {@code connection} enum (ARCHITECTURE.md §5 step 4), and a dialect delivered as a module keeps the
 * compiled-in definition (docs/connector-delivery.md), so no text here names one dialect's behavior alone.
 */
final class SqlTools {

  static final String LIST_SCHEMAS = "sql_list_schemas";
  static final String DESCRIBE_TABLE = "sql_describe_table";
  static final String QUERY = "sql_query";
  static final String EXECUTE = "sql_execute";
  static final String EXPLAIN = "sql_explain";

  private SqlTools() {}

  static List<ToolDefinition> definitions(SchemaResources schemas) {
    return List.of(
        ToolDefinition.builder(LIST_SCHEMAS)
            .title("List schemas and tables")
            .description("List the schemas the connection user can see.")
            .inputSchema(schemas.load(LIST_SCHEMAS + ".input"))
            .outputSchema(schemas.load(LIST_SCHEMAS + ".output"))
            .annotations(Annotations.read())
            .nature(Nature.READ)
            .defaultMode(Mode.READ_ONLY, Mode.READ_ONLY)
            .resultShape(ResultShape.JSON)
            .build(),
        ToolDefinition.builder(DESCRIBE_TABLE)
            .title("Describe a table")
            .description("Columns, types, indexes and foreign keys of one table.")
            .inputSchema(schemas.load(DESCRIBE_TABLE + ".input"))
            .outputSchema(schemas.load(DESCRIBE_TABLE + ".output"))
            .annotations(Annotations.read())
            .nature(Nature.READ)
            .defaultMode(Mode.READ_ONLY, Mode.READ_ONLY)
            .resultShape(ResultShape.JSON)
            .build(),
        ToolDefinition.builder(QUERY)
            .title("Run a read-only SQL query")
            .description("Run one validated read query and roll back its transaction. SQL Server accepts SELECT with known built-in functions. PII columns come back masked.")
            .inputSchema(schemas.load(QUERY + ".input"))
            .outputSchema(schemas.load(QUERY + ".output"))
            .annotations(Annotations.read())
            .nature(Nature.READ)
            .defaultMode(Mode.READ_ONLY, Mode.READ_ONLY)
            .resultShape(ResultShape.TABLE)
            .build(),
        // No outputSchema: the answer may be an approval handle (report 01).
        ToolDefinition.builder(EXECUTE)
            .title("Change data (needs approval)")
            .description("INSERT, UPDATE or DELETE. You approve the exact statement.")
            .inputSchema(schemas.load(EXECUTE + ".input"))
            .annotations(Annotations.write(true))
            .nature(Nature.MUTATION)
            .defaultMode(Mode.APPROVAL, Mode.APPROVAL)
            .resultShape(ResultShape.JSON)
            .build(),
        ToolDefinition.builder(EXPLAIN)
            .title("Explain a read query")
            .description("Show the plan of one read query, checked as sql_query checks it: its operators, full table "
                + "scans, indexes used, estimated rows and cost, then the database's own plan. analyze runs the "
                + "query as sql_query would and rolls it back, adding actual rows and time; SQLite and Oracle plan "
                + "without running it and refuse analyze.")
            .inputSchema(schemas.load(EXPLAIN + ".input"))
            .outputSchema(schemas.load(EXPLAIN + ".output"))
            .annotations(Annotations.read())
            .nature(Nature.READ)
            .defaultMode(Mode.READ_ONLY, Mode.READ_ONLY)
            .resultShape(ResultShape.JSON)
            .build());
  }
}
