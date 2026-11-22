package com.gaterook.e2e.builtin;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.connector.api.ApiVersion;
import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.Connector;
import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.connector.api.ConnectorManifest.Kind;
import com.gaterook.connector.api.Env;
import com.gaterook.connector.api.ToolDefinition;
import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.connectors.support.BuiltIn;
import com.gaterook.e2e.ConnectorDelivery;
import com.networknt.schema.Schema;
import com.networknt.schema.SchemaLocation;
import com.networknt.schema.SchemaRegistry;
import com.networknt.schema.SpecificationVersion;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.context.annotation.ImportCandidates;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * The built-in connector catalog against the kit's demo world: every connector module
 * registers through its own {@code AutoConfiguration.imports}, exactly as the assembled core loads them, and the
 * numbers every screen shows hold.
 */
class BuiltInConnectorCatalogTest {

  /** Current built-in tool counts used by the runtime connector catalog. */
  private static final Map<String, Integer> TOOLS_PER_CONNECTOR = orderedMap(
      "PostgreSQL", 10, "MySQL", 10, "Oracle Database", 10, "SQL Server", 10, "SQLite", 10, "MongoDB", 16, "Redis", 25,
      "Amazon DynamoDB", 11, "Google BigQuery", 12, "Google Cloud Spanner", 6, "Snowflake", 9, "Amazon Redshift", 8,
      "Databricks SQL", 10, "Trino / Presto", 9, "Amazon Athena", 9, "Cloud Firestore", 11,
      "Firebase Realtime Database", 3, "Azure Cosmos DB", 10, "Apache Cassandra", 5, "Neo4j", 5, "Prometheus", 12,
      "Alertmanager", 6, "InfluxDB", 7, "Pinecone", 9, "Qdrant", 9, "Milvus", 8, "Weaviate", 8, "Chroma", 9,
      "Algolia", 12, "Meilisearch", 10, "Typesense", 11, "Azure AI Search", 11, "SSH", 13, "Logs", 9,
      "SSH log files", 3, "Kubernetes", 13, "GCP", 9, "AWS", 5, "Azure", 16, "Cloudflare", 21,
      "S3 object storage", 12, "HTTP API", 5, "GCP Cloud Logging", 5, "AWS CloudWatch", 6, "Azure Monitor Logs", 5,
      "Loki", 6, "OpenSearch", 5, "Elasticsearch", 5);

  /** The names of the connectors that connectors/delivery.json delivers as modules: absent without -Pall-bundled. */
  private static final Set<String> MODULE_DELIVERED_NAMES = Set.of("Apache Cassandra", "Neo4j");

  /**
   * The names of the bridge connectors of connectors/delivery.json: absent with -Dgateway.withoutBridge. They share
   * the SQL tools with the bundled dialects, so no tool leaves with them.
   */
  private static final Set<String> BRIDGE_NAMES = Set.of("Oracle Database", "SQL Server");

  /** Current default modes for the connection types in the demo world's {@code dev} endpoint. */
  private static final Map<String, Map<String, Mode>> DEV_ENDPOINT = Map.of(
      "postgres", Map.ofEntries(
          Map.entry("sql_list_schemas", Mode.READ_ONLY),
          Map.entry("sql_describe_table", Mode.READ_ONLY),
          Map.entry("sql_query", Mode.READ_ONLY),
          Map.entry("sql_execute", Mode.APPROVAL),
          Map.entry("sql_explain", Mode.READ_ONLY),
          Map.entry("sql_list_objects", Mode.READ_ONLY),
          Map.entry("sql_describe_object", Mode.READ_ONLY),
          Map.entry("sql_activity", Mode.READ_ONLY),
          Map.entry("sql_top_queries", Mode.READ_ONLY),
          Map.entry("sql_cancel_query", Mode.APPROVAL)),
      "mongodb", Map.ofEntries(
          Map.entry("mongo_find", Mode.READ_ONLY),
          Map.entry("mongo_aggregate", Mode.READ_ONLY),
          Map.entry("mongo_count", Mode.READ_ONLY),
          Map.entry("mongo_explain", Mode.READ_ONLY),
          Map.entry("mongo_insert", Mode.APPROVAL),
          Map.entry("mongo_update", Mode.APPROVAL),
          Map.entry("mongo_update_many", Mode.APPROVAL),
          Map.entry("mongo_delete", Mode.APPROVAL),
          Map.entry("mongo_delete_many", Mode.APPROVAL),
          Map.entry("mongo_create_index", Mode.APPROVAL),
          Map.entry("mongo_drop_index", Mode.APPROVAL),
          Map.entry("mongo_drop_collection", Mode.APPROVAL),
          Map.entry("mongo_collection_stats", Mode.READ_ONLY),
          Map.entry("mongo_database_stats", Mode.READ_ONLY),
          Map.entry("mongo_create_collection", Mode.APPROVAL),
          Map.entry("mongo_rename_collection", Mode.APPROVAL)),
      "redis", Map.ofEntries(
          Map.entry("redis_get", Mode.READ_ONLY),
          Map.entry("redis_scan", Mode.READ_ONLY),
          Map.entry("redis_info", Mode.READ_ONLY),
          Map.entry("redis_set", Mode.APPROVAL),
          Map.entry("redis_hset", Mode.APPROVAL),
          Map.entry("redis_lpush", Mode.APPROVAL),
          Map.entry("redis_rpush", Mode.APPROVAL),
          Map.entry("redis_sadd", Mode.APPROVAL),
          Map.entry("redis_zadd", Mode.APPROVAL),
          Map.entry("redis_del", Mode.APPROVAL),
          Map.entry("redis_expire", Mode.APPROVAL),
          Map.entry("redis_hdel", Mode.APPROVAL),
          Map.entry("redis_srem", Mode.APPROVAL),
          Map.entry("redis_zrem", Mode.APPROVAL),
          Map.entry("redis_lpop", Mode.APPROVAL),
          Map.entry("redis_rpop", Mode.APPROVAL),
          Map.entry("redis_incrby", Mode.APPROVAL),
          Map.entry("redis_publish", Mode.APPROVAL),
          Map.entry("redis_xadd", Mode.APPROVAL),
          Map.entry("redis_json_get", Mode.READ_ONLY),
          Map.entry("redis_search_info", Mode.READ_ONLY),
          Map.entry("redis_search", Mode.READ_ONLY),
          Map.entry("redis_stream_groups", Mode.READ_ONLY),
          Map.entry("redis_stream_pending", Mode.READ_ONLY),
          Map.entry("redis_rename", Mode.APPROVAL)),
      "ssh", Map.ofEntries(
          Map.entry("ssh_run", Mode.READ_ONLY),
          Map.entry("ssh_exec", Mode.APPROVAL),
          Map.entry("ssh_docker_ps", Mode.READ_ONLY),
          Map.entry("ssh_docker_logs", Mode.READ_ONLY),
          Map.entry("ssh_docker_inspect", Mode.READ_ONLY),
          Map.entry("ssh_docker_action", Mode.APPROVAL),
          Map.entry("ssh_list_dir", Mode.READ_ONLY),
          Map.entry("ssh_read_file", Mode.APPROVAL),
          Map.entry("ssh_write_file", Mode.APPROVAL),
          Map.entry("ssh_host_status", Mode.READ_ONLY),
          Map.entry("ssh_systemd_status", Mode.READ_ONLY),
          Map.entry("ssh_systemd_journal", Mode.APPROVAL),
          Map.entry("ssh_systemd_restart", Mode.APPROVAL)),
      "logs", Map.ofEntries(
          Map.entry("logs_search", Mode.READ_ONLY),
          Map.entry("logs_tail", Mode.READ_ONLY),
          Map.entry("logs_fields", Mode.READ_ONLY),
          Map.entry("logs_field_values", Mode.READ_ONLY),
          Map.entry("logs_context", Mode.READ_ONLY),
          Map.entry("logs_patterns", Mode.READ_ONLY)),
      "kubernetes", Map.ofEntries(
          Map.entry("k8s_get", Mode.READ_ONLY),
          Map.entry("k8s_logs", Mode.READ_ONLY),
          Map.entry("k8s_top", Mode.READ_ONLY),
          Map.entry("k8s_rollout_history", Mode.READ_ONLY),
          Map.entry("k8s_rollout_restart", Mode.APPROVAL),
          Map.entry("k8s_rollout_undo", Mode.APPROVAL),
          Map.entry("k8s_scale", Mode.APPROVAL),
          Map.entry("k8s_apply", Mode.APPROVAL),
          Map.entry("k8s_delete", Mode.APPROVAL),
          Map.entry("k8s_exec", Mode.APPROVAL),
          Map.entry("k8s_api_resources", Mode.READ_ONLY),
          Map.entry("k8s_patch", Mode.APPROVAL),
          Map.entry("k8s_job_from_cronjob", Mode.APPROVAL)),
      "aws", Map.of("aws_describe", Mode.READ_ONLY, "aws_metrics", Mode.READ_ONLY, "aws_api_read", Mode.READ_ONLY,
          "aws_api_change", Mode.APPROVAL, "aws_lambda_invoke", Mode.APPROVAL),
      "http", Map.of("http_get", Mode.OFF, "http_request", Mode.APPROVAL));

  /** Names a tool of each built-in family must start with; reserved for them against plugins and MCP servers. */
  private static final Map<String, String> TOOL_PREFIX = orderedMap("postgres", "sql_", "mysql", "sql_", "oracle", "sql_", "sqlserver", "sql_", "sqlite", "sql_",
      "mongodb", "mongo_", "redis", "redis_", "dynamodb", "dynamodb_", "bigquery", "bigquery_", "spanner", "spanner_", "snowflake", "snowflake_", "redshift", "redshift_", "databricks", "databricks_", "trino", "trino_", "athena", "athena_", "firestore", "firestore_", "firebase-rtdb", "rtdb_", "cosmosdb", "cosmosdb_", "cassandra", "cassandra_", "neo4j", "neo4j_", "prometheus", "prometheus_", "alertmanager", "alertmanager_", "influxdb", "influxdb_", "pinecone", "vector_", "qdrant", "vector_", "milvus", "vector_", "weaviate", "vector_", "chroma", "vector_", "algolia", "search_", "meilisearch", "search_", "typesense", "search_", "azure-ai-search", "search_", "ssh", "ssh_", "ssh-logs", "ssh_logs_", "logs", "logs_",
      "kubernetes", "k8s_", "gcp", "gcp_", "aws", "aws_", "azure", "azure_", "cloudflare", "cloudflare_", "s3", "s3_", "http", "http_",
      "gcp-logging", "gcp_logging_", "cloudwatch", "cloudwatch_logs_", "azure-monitor", "azure_logs_", "loki", "loki_", "opensearch", "opensearch_",
      "elasticsearch", "elasticsearch_");

  /** Property names that hold credentials: a connection form must never show them back (ARCHITECTURE.md §9). */
  private static final Set<String> SECRET_PROPERTIES = Set.of("password", "passphrase", "privateKey", "token",
      "secret", "apiKey", "secretAccessKey", "serviceAccountKey", "kubeconfig", "secretRef", "accountKey", "clientSecret");

  private static List<Connector> connectors;
  private static Map<String, ConnectorManifest> byId;

  @BeforeAll
  static void loadConnectorModules() {
    ClassLoader classLoader = BuiltInConnectorCatalogTest.class.getClassLoader();
    List<String> imports = ImportCandidates.load(AutoConfiguration.class, classLoader).getCandidates().stream()
        .filter(name -> name.startsWith("com.gaterook.connectors."))
        .toList();
    List<Class<?>> configurations = new ArrayList<>();
    for (String name : imports) {
      try {
        configurations.add(Class.forName(name));
      } catch (ClassNotFoundException e) {
        throw new AssertionError("AutoConfiguration.imports names a missing class " + name, e);
      }
    }
    List<Connector> found = new ArrayList<>();
    new ApplicationContextRunner()
        .withConfiguration(AutoConfigurations.of(configurations.toArray(Class<?>[]::new)))
        .run(ctx -> found.addAll(ctx.getBeansOfType(Connector.class).values()));
    connectors = List.copyOf(found);
    byId = connectors.stream().map(Connector::manifest)
        .collect(Collectors.toMap(ConnectorManifest::id, Function.identity()));
  }

  @Test
  void everyConnectorModuleRegistersItsConnectorTypes() {
    // connectors/delivery.json is the list: every bundled type, the module-delivered ones only with -Pall-bundled.
    Set<String> expected = new java.util.LinkedHashSet<>(ConnectorDelivery.assembled());
    assertThat(byId.keySet()).containsExactlyInAnyOrderElementsOf(expected);
    assertThat(expected).contains("postgres", "mysql", "sqlite", "mongodb", "redis", "ssh", "kubernetes", "http",
        "mcp-server");
    assertThat(connectors).hasSize(byId.size());
  }

  @Test
  void builtInToolCountsMatchTheCatalog() {
    Map<String, Integer> counts = new LinkedHashMap<>();
    byId.values().stream()
        .filter(m -> m.kind() == Kind.BUILT_IN)
        .forEach(m -> counts.put(m.name(), m.tools().size()));

    Map<String, Integer> expected = new LinkedHashMap<>(TOOLS_PER_CONNECTOR);
    if (!ConnectorDelivery.inProcess()) {
      MODULE_DELIVERED_NAMES.forEach(expected::remove);
    }
    if (!ConnectorDelivery.bridged()) {
      BRIDGE_NAMES.forEach(expected::remove);
    }
    assertThat(counts).containsExactlyInAnyOrderEntriesOf(expected);
  }

  @Test
  void sshLogFilesExposeReadOnlyToolsAndShareSshCredentialPolicy() {
    ConnectorManifest logs = byId.get("ssh-logs");
    assertThat(logs.policySchema()).isEqualTo(byId.get("ssh").policySchema());
    assertThat(logs.tools()).extracting(ToolDefinition::name)
        .containsExactly("ssh_logs_list", "ssh_logs_read", "ssh_logs_search");
    assertThat(logs.tools()).allSatisfy(tool -> {
      assertThat(tool.nature()).isEqualTo(ToolDefinition.Nature.READ);
      assertThat(tool.defaultMode()).isEqualTo(Mode.READ_ONLY);
      assertThat(tool.prodDefaultMode()).isEqualTo(Mode.READ_ONLY);
      assertThat(tool.risk()).isEqualTo(new ToolDefinition.Risk(true, true, ToolDefinition.Egress.NONE));
    });
  }

  @Test
  void manifestsCarryTheBuildVersionAndTheApiVersion() {
    for (ConnectorManifest m : byId.values()) {
      assertThat(m.version()).as(m.id()).isEqualTo(BuiltIn.VERSION);
      assertThat(m.connectorApi()).as(m.id()).isEqualTo(ApiVersion.CURRENT);
      assertThat(m.group()).as(m.id())
          .isIn("Databases", "Remote access", "Logs", "Kubernetes", "Cloud", "HTTP and MCP");
      assertThat(m.description()).as(m.id()).isNotBlank().endsWith(".");
    }
  }

  @Test
  void externalMcpServersBringTheirOwnTools() {
    ConnectorManifest m = byId.get("mcp-server");

    assertThat(m.kind()).isEqualTo(Kind.MCP_SERVER);
    assertThat(m.dynamicTools()).isTrue();
    assertThat(m.tools()).isEmpty();
  }

  @Test
  void devEndpointUsesTheCurrentDefaultModes() {
    // Apply the billing-api override to the defaults of the eight connections, then count both core discovery tools.
    Map<Mode, Integer> modes = new EnumMap<>(Mode.class);
    DEV_ENDPOINT.forEach((type, expected) -> {
      Connector connector = connectors.stream().filter(c -> c.manifest().id().equals(type)).findFirst().orElseThrow();
      ObjectNode settings = JsonNodeFactory.instance.objectNode();
      if (type.equals("logs")) {
        settings.put("backend", "loki");
      }
      ConnectionConfig config = new ConnectionConfig(type, type, type, Env.DEV, 1, settings, Set.of(), null);
      Map<String, Mode> defaults = connector.previewTools(config).stream()
          .collect(Collectors.toMap(ToolDefinition::name, ToolDefinition::defaultMode));
      assertThat(defaults.keySet()).as(type).containsExactlyInAnyOrderElementsOf(expected.keySet());
      expected.forEach((tool, mode) -> {
        Mode initial = defaults.get(tool);
        if (tool.equals("http_get")) {
          assertThat(initial).as("http_get before the Setup change of 10:40").isEqualTo(Mode.READ_ONLY);
          initial = Mode.OFF;
        }
        assertThat(initial).as(type + " " + tool).isEqualTo(mode);
        modes.merge(initial, 1, Integer::sum);
      });
    });
    modes.merge(Mode.READ_ONLY, 2, Integer::sum);

    assertThat(modes).containsExactlyInAnyOrderEntriesOf(
        Map.of(Mode.READ_ONLY, 45, Mode.APPROVAL, 46, Mode.OFF, 1));
  }

  @Test
  void toolNamesAreReservedPerFamilyAndLegacyAliasesRetainTheirDefinitions() {
    Map<String, ToolDefinition> seen = new HashMap<>();
    for (ConnectorManifest m : byId.values()) {
      for (ToolDefinition t : m.tools()) {
        String prefix = m.id().equals("logs") && t.name().startsWith("opensearch_")
            ? "opensearch_" : (m.id().equals("gcp") || m.id().equals("azure")) && t.name().startsWith("logs_")
            ? "logs_" : TOOL_PREFIX.get(m.id());
        assertThat(t.name()).as(m.id()).matches("^[a-z][a-z0-9_]{0,63}$").startsWith(prefix);
        ToolDefinition earlier = seen.putIfAbsent(t.name(), t);
        if (earlier != null) {
          // SQL, the vector databases, the search engines and the retained legacy cloud log/OpenSearch aliases share
          // identical definitions.
          assertThat(t.name()).matches("^(sql_|vector_|search_|logs_|opensearch_).*");
          assertThat(t).isEqualTo(earlier);
        }
      }
    }
    // 338 with every connector; the tools of a module-delivered one are its own (no shared family).
    int absent = ConnectorDelivery.inProcess() ? 0
        : MODULE_DELIVERED_NAMES.stream().mapToInt(TOOLS_PER_CONNECTOR::get).sum();
    assertThat(seen).hasSize(338 - absent);
  }

  @Test
  void sensitiveMutationsRequireHumanApprovalOnEveryOfferingManifest() {
    Set<String> expected = Set.of("athena_job_cancel", "azure_appconfig_change", "azure_queue_send",
        "azure_servicebus_send", "azure_table_change", "bigquery_job_cancel", "cloudflare_queue_send",
        "cosmosdb_create_container", "cosmosdb_delete_container", "databricks_job_cancel", "databricks_warehouse_action",
        "dynamodb_create_table", "dynamodb_delete_table", "dynamodb_update_ttl", "firestore_create_index",
        "firestore_delete_index", "gcp_invoke", "gcp_storage_change", "influxdb_create_database", "influxdb_delete",
        "k8s_job_from_cronjob", "k8s_patch", "mongo_create_collection", "mongo_rename_collection", "redis_rename",
        "redshift_job_cancel", "search_change_shared_relevance", "search_update_relevance", "snowflake_job_cancel", "spanner_batch_dml", "sql_cancel_query",
        "ssh_systemd_restart", "trino_job_cancel", "vector_update_metadata");
    Set<String> seen = new java.util.HashSet<>();
    for (ConnectorManifest manifest : byId.values()) {
      for (ToolDefinition tool : manifest.tools()) {
        if (expected.contains(tool.name())) {
          assertThat(tool.requiresHumanApproval()).as("%s/%s", manifest.id(), tool.name()).isTrue();
          seen.add(tool.name());
        }
      }
    }
    assertThat(seen).isNotEmpty().isEqualTo(expected);
  }

  @Test
  void toolDefinitionsKeepTheSafetyRules() {
    for (ConnectorManifest m : byId.values()) {
      for (ToolDefinition t : m.tools()) {
        String name = m.id() + " " + t.name();
        assertThat(t.annotations().readOnlyHint()).as(name).isNotNull();
        assertThat(t.annotations().destructiveHint()).as(name).isNotNull();
        assertThat(t.annotations().idempotentHint()).as(name).isNotNull();
        assertThat(t.annotations().openWorldHint()).as(name).isNotNull();
        assertThat(t.title()).as(name).isNotBlank().isNotEqualTo(t.name());
        assertThat(t.description()).as(name).isNotBlank();
        if (t.mutating()) {
          assertThat(t.outputSchema()).as(name + ": may answer with an approval handle").isNull();
          assertThat(t.annotations().readOnlyHint()).as(name).isFalse();
        }
        if (Boolean.TRUE.equals(t.annotations().destructiveHint())) {
          assertThat(t.readOnlyModeAllowed()).as(name).isFalse();
          assertThat(List.of(t.defaultMode(), t.prodDefaultMode())).as(name).doesNotContain(Mode.READ_ONLY);
        }
        JsonNode input = t.inputSchema();
        assertThat(input.path("type").asString()).as(name).isEqualTo("object");
        assertThat(input.path("additionalProperties").asBoolean(true)).as(name + " closed input").isFalse();
        assertThat(input.at("/properties/connection")).as(name + " connection placeholder")
            .isEqualTo(JsonNodeFactory.instance.objectNode().put("type", "string"));
      }
    }
  }

  /**
   * The core shows an agent's {@code note} to the approver as unverified, but only a tool whose input schema declares
   * it can receive one: every tool that may wait for approval declares it, and says that it is unverified.
   */
  @Test
  void everyToolThatMayWaitForApprovalTakesANote() {
    for (ConnectorManifest m : byId.values()) {
      for (ToolDefinition t : m.tools()) {
        if (!t.mutating()) {
          continue;
        }
        JsonNode note = t.inputSchema().at("/properties/note");
        assertThat(note.path("type").asString()).as(m.id() + " " + t.name()).isEqualTo("string");
        assertThat(note.path("maxLength").asInt()).as(m.id() + " " + t.name()).isEqualTo(500);
        assertThat(note.path("description").asString()).as(m.id() + " " + t.name())
            .endsWith("Shown to the approver as unverified.");
      }
    }
  }

  /** Connectors without credentials: a SQLite file's own permissions decide what GateRook may do with it. */
  private static final Set<String> WITHOUT_SECRETS = Set.of("sqlite");

  @Test
  void connectionFormsKeepSecretsWriteOnly() {
    for (ConnectorManifest m : byId.values()) {
      List<String> secrets = new ArrayList<>();
      collectSecretProperties(m.configSchema(), "", secrets, m.id());
      if (WITHOUT_SECRETS.contains(m.id())) {
        assertThat(secrets).as(m.id() + " has no credentials").isEmpty();
        continue;
      }
      assertThat(secrets).as(m.id() + " has secret fields").isNotEmpty();
    }
  }

  @Test
  void everySchemaIsValidJsonSchema2020() {
    SchemaRegistry registry = SchemaRegistry.withDefaultDialect(SpecificationVersion.DRAFT_2020_12);
    Schema metaSchema = registry.getSchema(SchemaLocation.of("https://json-schema.org/draft/2020-12/schema"));
    Map<String, JsonNode> schemas = new LinkedHashMap<>();
    for (ConnectorManifest m : byId.values()) {
      schemas.put(m.id() + " config", m.configSchema());
      if (m.policySchema() != null) {
        schemas.put(m.id() + " policy", m.policySchema());
      }
      for (ToolDefinition t : m.tools()) {
        schemas.put(m.id() + " " + t.name() + " input", t.inputSchema());
        if (t.outputSchema() != null) {
          schemas.put(m.id() + " " + t.name() + " output", t.outputSchema());
        }
      }
    }
    schemas.forEach((name, schema) -> {
      assertThat(metaSchema.validate(schema)).as(name).isEmpty();
      // Compiling resolves every $ref; a dangling one throws here rather than on a user's first call.
      SchemaLocation location = SchemaLocation.of("urn:mcp-gateway:test:" + name.replace(' ', ':'));
      Schema compiled = registry.getSchema(location, schema);
      compiled.initializeValidators();
      compiled.validate(JsonNodeFactory.instance.objectNode());
    });
    assertThat(schemas).hasSizeGreaterThan(40);
  }

  /**
   * The SSH form declares each sign-in method's fields in its own branch (the renderer shows them only for it): the
   * branch still requires them, a field of another method that an older form stored stays valid, and an unknown key
   * is still refused.
   */
  @Test
  void sshCredentialsAreCheckedByTheirMethod() {
    SchemaRegistry registry = SchemaRegistry.withDefaultDialect(SpecificationVersion.DRAFT_2020_12);
    Schema ssh = registry.getSchema(SchemaLocation.of("urn:mcp-gateway:test:ssh"), byId.get("ssh").configSchema());
    Function<String, Integer> errors = credentials -> ssh.validate(tools.jackson.databind.json.JsonMapper.builder()
        .build().readTree("{\"connection\":{\"host\":\"10.20.0.14\",\"username\":\"gw\"},\"credentials\":"
            + credentials + "}")).size();
    assertThat(errors.apply("{\"method\":\"vaultSshCa\",\"vault\":{\"store\":\"vault\"}}")).isZero();
    assertThat(errors.apply("{\"method\":\"vaultSshCa\"}")).as("the Vault is required").isPositive();
    assertThat(errors.apply("{\"method\":\"vaultSshCa\",\"vault\":{}}")).as("and its store").isPositive();
    assertThat(errors.apply("{\"method\":\"privateKey\",\"privateKey\":\"pem\",\"vault\":{\"mount\":"
        + "\"ssh-client-signer\"}}")).as("vault's defaults an older form stored").isZero();
    assertThat(errors.apply("{\"method\":\"password\"}")).as("the password is required").isPositive();
    assertThat(errors.apply("{\"method\":\"password\",\"password\":\"pw\",\"token\":\"x\"}"))
        .as("unknown keys are refused").isPositive();
  }

  /** Walks a schema; every property named like a credential must be writeOnly. Collects the secret paths found. */
  private static void collectSecretProperties(JsonNode schema, String path, List<String> found, String connector) {
    if (schema == null || !schema.isContainer()) {
      return;
    }
    JsonNode properties = schema.get("properties");
    if (properties != null && properties.isObject()) {
      for (var entry : properties.properties()) {
        String child = path + "/" + entry.getKey();
        if (SECRET_PROPERTIES.contains(entry.getKey()) && entry.getValue().isObject()
            && !entry.getValue().has("$ref") && !entry.getValue().has("const")) {
          assertThat(entry.getValue().path("writeOnly").asBoolean(false))
              .as(connector + " " + child + " must be writeOnly").isTrue();
          // x-gateway-secret on the field (value | pem | binary) or on its object (login: user + password).
          boolean kindNamed = entry.getValue().path("x-gateway-secret").isString()
              || schema.path("x-gateway-secret").isString();
          assertThat(kindNamed).as(connector + " " + child + " names its secret kind").isTrue();
          found.add(child);
        }
      }
    }
    for (JsonNode value : schema) {
      collectSecretProperties(value, path, found, connector);
    }
  }

  @SuppressWarnings("unchecked")
  private static <K, V> Map<K, V> orderedMap(Object... keysAndValues) {
    Map<K, V> map = new LinkedHashMap<>();
    for (int i = 0; i < keysAndValues.length; i += 2) {
      map.put((K) keysAndValues[i], (V) keysAndValues[i + 1]);
    }
    return map;
  }
}
