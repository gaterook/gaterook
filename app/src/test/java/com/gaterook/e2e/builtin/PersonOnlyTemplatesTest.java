package com.gaterook.e2e.builtin;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.connectors.support.PersonOnly;
import com.gaterook.core.connections.ConnectionForms;
import com.gaterook.e2e.ConnectorDelivery;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import org.junit.jupiter.api.Test;

/**
 * The connectors' own tests ask {@link PersonOnly#covers} whether their Trust patch writes a marked setting; the import
 * refuses what the core lists in {@code personOnlyFields}. Both must name the same settings of every built-in schema.
 */
class PersonOnlyTemplatesTest {

  @Test
  void theConnectorsWalkAndTheImportsListNameTheSameSettings() {
    Map<String, Integer> marked = new TreeMap<>();
    for (ConnectorManifest manifest : BuiltInManifests.load().values()) {
      var templates = PersonOnly.templates(manifest.configSchema());
      assertThat(templates).as(manifest.id())
          .isEqualTo(ConnectionForms.personOnlyFields(manifest.configSchema()));
      templates.forEach(template -> assertThat(PersonOnly.covers(manifest.configSchema(),
          template.replace("*", "0"))).as(manifest.id() + " " + template).isTrue());
      if (!templates.isEmpty()) marked.put(manifest.id(), templates.size());
    }
    // The comparison found marks (schemas without any would otherwise make it pass for nothing), the trusted host keys
    // of the SSH tunnel (docs/ssh-tunnels.md) among them.
    assertThat(marked.keySet()).containsExactlyInAnyOrderElementsOf(ConnectorDelivery.present(List.of("alertmanager", "aws", "azure", "azure-ai-search", "azure-monitor", "cosmosdb", "http",
        "kubernetes", "logs", "sqlite",
        "ssh", "ssh-logs", "chroma", "dynamodb", "elasticsearch", "firebase-rtdb", "firestore", "influxdb", "loki",
        "meilisearch", "milvus", "mongodb",
        "mysql", "opensearch", "oracle", "postgres", "prometheus", "qdrant", "redis", "s3", "spanner", "sqlserver", "trino",
        "typesense", "weaviate")));
  }
}
