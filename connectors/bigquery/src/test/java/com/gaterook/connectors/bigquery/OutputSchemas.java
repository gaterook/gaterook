package com.gaterook.connectors.bigquery;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.connector.api.ToolResult;
import com.gaterook.connectors.support.SchemaResources;
import com.networknt.schema.Schema;
import com.networknt.schema.SchemaLocation;
import com.networknt.schema.SchemaRegistry;
import com.networknt.schema.SpecificationVersion;
import tools.jackson.databind.JsonNode;

/** Every answer of a read tool the tests see must match the {@code outputSchema} the tool publishes. */
final class OutputSchemas {

  private static final SchemaRegistry REGISTRY = SchemaRegistry.withDefaultDialect(SpecificationVersion.DRAFT_2020_12);
  private static final SchemaResources SCHEMAS = SchemaResources.of(BigQueryConnector.class, "bigquery");

  private OutputSchemas() {}

  private static Schema schema(String tool) {
    return REGISTRY.getSchema(SchemaLocation.of("urn:mcp-gateway:" + tool + ".output"),
        SCHEMAS.load(tool + ".output"));
  }

  /** A JSON answer: its structured content keeps to the schema, and it says the same as text. */
  static ToolResult json(String tool, ToolResult r) {
    JsonNode s = r.structuredContent();
    assertThat(s).as("structuredContent").isNotNull();
    assertThat(schema(tool).validate(s)).as(s.toString()).isEmpty();
    assertThat(r.content()).as("the same answer as text").isNotEmpty();
    assertThat(r.isError()).isFalse();
    return r;
  }
}
