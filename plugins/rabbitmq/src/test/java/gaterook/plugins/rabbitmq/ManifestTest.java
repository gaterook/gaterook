package gaterook.plugins.rabbitmq;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.connector.api.ToolDefinition;
import com.gaterook.plugin.protocol.PluginManifest;
import com.gaterook.plugin.protocol.WireCodec;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Checks the unsigned RabbitMQ package as the gateway parses it, including the exact tool set and allowed ports. */
class ManifestTest {

  @Test
  void theManifestParsesAndTheCodeServesExactlyItsTools() throws Exception {
    PluginManifest manifest = PluginManifest.parse(TestCalls.manifest());
    assertThat(manifest.id()).isEqualTo("rabbitmq");
    assertThat(manifest.version()).isEqualTo("0.5.0");
    assertThat(manifest.name()).isEqualTo("RabbitMQ");
    assertThat(manifest.connectorClass()).isEqualTo(RabbitMqConnector.class.getName());
    Map<String, String> served = new LinkedHashMap<>();
    for (ToolDefinition t : new RabbitMqConnector(TestCalls.manifest()).manifest().tools()) {
      served.put(t.name(), WireCodec.definitionHash(t));
    }
    assertThat(served).isEqualTo(manifest.definitionHashes());
  }

  @Test
  void threeReadsAndSixMutationsDefaultToApproval() throws Exception {
    PluginManifest manifest = PluginManifest.parse(TestCalls.manifest());
    assertThat(manifest.tools()).extracting(ToolDefinition::name).containsExactly("rabbitmq_queues",
        "rabbitmq_consumers", "rabbitmq_dead_letters", "rabbitmq_publish", "rabbitmq_peek", "rabbitmq_purge_queue",
        "rabbitmq_declare_test_queue", "rabbitmq_delete_test_queue", "rabbitmq_redrive");
    for (ToolDefinition t : manifest.connectorManifest().tools()) {
      assertThat(t.defaultMode()).as(t.name()).isEqualTo(ToolDefinition.Mode.APPROVAL);
      assertThat(t.prodDefaultMode()).as(t.name()).isEqualTo(ToolDefinition.Mode.APPROVAL);
      boolean publish = !List.of("rabbitmq_queues","rabbitmq_consumers","rabbitmq_dead_letters").contains(t.name());
      assertThat(t.nature()).as(t.name()).isEqualTo(publish ? ToolDefinition.Nature.MUTATION
          : ToolDefinition.Nature.READ);
      assertThat(t.annotations().readOnlyHint()).as(t.name()).isEqualTo(!publish);
    }
    assertThat(manifest.access().tcp()).containsExactly("{connection.host}:5671", "{connection.host}:5672");
    assertThat(manifest.access().hosts()).containsExactly("{connection.host}:15672");
  }

  @Test
  void theConnectionFormIsHostPortVirtualHostUserAndPassword() throws Exception {
    PluginManifest manifest = PluginManifest.parse(TestCalls.manifest());
    List<String> shown = new ArrayList<>();
    for (var e : manifest.configSchema().path("properties").properties()) {
      if (!e.getValue().path("x-collapsed").asBoolean(false)) {
        shown.add(e.getValue().path("title").asString());
      }
    }
    assertThat(shown).containsExactly("Host", "Port", "Virtual host", "User", "Password");
  }
}
