package gaterook.plugins.rabbitmq;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.ToolCall;
import com.rabbitmq.client.AMQP;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

class RedriveTest {
  private final RabbitMqConnector connector = new RabbitMqConnector();
  private final TestCalls.Secrets secrets = new TestCalls.Secrets();
  private final ConnectionConfig cfg = TestCalls.local(15672);
  private final ToolCall call = TestCalls.call(Redrive.TOOL, """
      {"source":"orders.dlq","destination":"orders","count":3,"delivery":"at-least-once (duplicates possible)"}
      """);

  private ObjectNode enable() {
    return ((ObjectNode) cfg.config().path("options")).putObject("redrive")
        .put("source", "orders.dlq").put("destination", "orders");
  }

  @Test
  void requiresActualHumanApprovalAndPreservesDuplicateWarningInTheExactArguments() {
    enable();
    var preview = connector.describeAction(call, cfg);
    assertThat(preview.warnings()).anyMatch(w -> w.contains("Duplicate deliveries"));
    assertThat(preview.payload().at("/arguments/delivery").asString()).contains("duplicates possible");
    var bypass = new TestCalls.Context(true) {
      @Override public Optional<String> approvalId() { return Optional.empty(); }
      @Override public Optional<JsonNode> approvedPayload() { return Optional.of(preview.payload()); }
    };
    assertThatThrownBy(() -> connector.execute(call, cfg, secrets, bypass)).hasMessageContaining("person");
    assertThatThrownBy(() -> connector.execute(call, cfg, secrets, new TestCalls.Context(false)))
        .hasMessageContaining("approved");
    assertThat(secrets.asked).isEmpty();
  }

  @Test
  void rejectsDisabledOrAlteredRoutesAndUnacknowledgedOrOutOfBoundsTransfersBeforeIO() {
    var human = new TestCalls.Context(true);
    assertThatThrownBy(() -> connector.execute(call, cfg, secrets, human)).hasMessageContaining("owner");
    enable();
    call.arguments().put("vhost", "other");
    assertThatThrownBy(() -> connector.execute(call, cfg, secrets, human)).hasMessageContaining("acknowledgement");
    call.arguments().remove("vhost");
    call.arguments().put("delivery", "exactly once");
    assertThatThrownBy(() -> connector.execute(call, cfg, secrets, human)).hasMessageContaining("duplicates possible");
    call.arguments().put("delivery", Redrive.DELIVERY).put("destination", "elsewhere");
    assertThatThrownBy(() -> connector.execute(call, cfg, secrets, human)).hasMessageContaining("owner");
    call.arguments().put("destination", "orders.dlq");
    assertThatThrownBy(() -> connector.execute(call, cfg, secrets, human)).hasMessageContaining("owner");
    call.arguments().put("destination", "orders").put("count", 21);
    assertThatThrownBy(() -> connector.execute(call, cfg, secrets, human)).hasMessageContaining("count");
    assertThat(secrets.asked).isEmpty();
  }

  @Test
  void checksAnyExplicitApprovalPayloadAgainstTheCurrentRouteAndCount() {
    ObjectNode route = enable();
    JsonNode payload = connector.describeAction(call, cfg).payload();
    var approved = new TestCalls.Context(true) {
      @Override public Optional<JsonNode> approvedPayload() { return Optional.of(payload); }
    };
    call.arguments().put("count", 4);
    assertThatThrownBy(() -> connector.execute(call, cfg, secrets, approved)).hasMessageContaining("does not match");
    call.arguments().put("count", 3);
    route.put("destinationGeneration", "replacement");
    assertThatThrownBy(() -> connector.execute(call, cfg, secrets, approved)).hasMessageContaining("does not match");
    assertThat(secrets.asked).isEmpty();
  }

  @Test
  void refusesMessagePropertiesThatCanSteerThePublishOrChangeTheOriginalIdentityOrExpiry() {
    for (String header : new String[]{"CC", "BCC"}) {
      var properties = new AMQP.BasicProperties.Builder().headers(Map.of(header, "extra")).build();
      assertThatThrownBy(() -> AmqpRedrive.validateProperties(properties, "operator")).hasMessageContaining("routing");
    }
    var expires = new AMQP.BasicProperties.Builder().expiration("500").build();
    assertThatThrownBy(() -> AmqpRedrive.validateProperties(expires, "operator")).hasMessageContaining("expiration");
    var differentUser = new AMQP.BasicProperties.Builder().userId("other").build();
    assertThatThrownBy(() -> AmqpRedrive.validateProperties(differentUser, "operator")).hasMessageContaining("user");
  }

  @Test
  void checksEffectivePoliciesAsWellAsDeclarationArguments() throws Exception {
    var queue = Manifests.JSON.createObjectNode().put("policy", "applied");
    queue.putObject("arguments").put("x-delivery-limit", -1);
    assertThatThrownBy(() -> Redrive.requireSafeDestination(queue)).hasMessageContaining("verified");
    var effective = queue.putObject("effective_policy_definition");
    effective.put("message-ttl", 0);
    assertThatThrownBy(() -> Redrive.requireSafeDestination(queue)).hasMessageContaining("expiry");
    effective.put("message-ttl", 30000).put("max-length-bytes", 10000);
    assertThatThrownBy(() -> Redrive.requireSafeDestination(queue)).hasMessageContaining("evict");
    effective.put("overflow", "reject-publish-dlx");
    assertThatThrownBy(() -> Redrive.requireSafeDestination(queue)).hasMessageContaining("reroute");
    effective.put("overflow", "reject-publish");
    Redrive.requireSafeDestination(queue);
    effective.put("delivery-limit", 20);
    assertThatThrownBy(() -> Redrive.requireUnboundedRedelivery(queue)).hasMessageContaining("unlimited");
  }
}
