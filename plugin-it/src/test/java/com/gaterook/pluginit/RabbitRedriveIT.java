package com.gaterook.pluginit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.Env;
import com.gaterook.connector.api.ToolCall;
import com.gaterook.plugin.protocol.GppJson;
import com.gaterook.plugin.protocol.Messages;
import com.gaterook.plugin.protocol.WireCodec;
import java.net.URI;
import java.net.InetAddress;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import mockwebserver3.Dispatcher;
import mockwebserver3.MockResponse;
import mockwebserver3.MockWebServer;
import mockwebserver3.RecordedRequest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** Opt-in disposable RabbitMQ on loopback. Only the fixture provisions topology; the real plugin gets a scoped account. */
@EnabledIfEnvironmentVariable(named = "GATEROOK_RABBITMQ_REDRIVE_IT", matches = "true")
class RabbitRedriveIT {
  private static final String GENERATION = "rabbitmq@0.5.0";
  private final HttpClient http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();
  private final String scope = "gaterook-it-" + UUID.randomUUID();
  private final String token = UUID.randomUUID().toString();
  @TempDir Path home;

  private Harness host;
  private final Duration timeout = Duration.ofSeconds(10);

  @BeforeEach
  void provision() throws Exception {
    api("PUT", "vhosts/" + scope, "{}");
    api("PUT", "users/" + scope, GppJson.object().put("password", token).put("tags", "management").toString());
    api("PUT", "permissions/" + scope + "/" + scope,
        "{\"configure\":\"(?!)\",\"write\":\"^amq[.]default$\",\"read\":\"^source$\"}");
    queue("source", "{\"x-queue-type\":\"classic\"}");
    queue("target", "{\"x-queue-type\":\"quorum\"}");
    host = Harness.start(GENERATION, Harness.pluginJar("rabbitmq", "gw-rabbitmq-0.5.0.jar"), home, true);
  }

  @AfterEach
  void removeFixture() throws Exception {
    if (host != null) host.close();
    try {
      api("DELETE", "vhosts/" + scope, null);
    } finally {
      api("DELETE", "users/" + scope, null);
    }
  }

  @Test
  void confirmsBeforeAcknowledgingAndRetainsSourceOnNegativeConfirm() throws Exception {
    publish("source", "first");
    publish("source", "second");
    var cfg = config(15672);
    var route = (ObjectNode) cfg.config().at("/options/redrive");
    assertThatThrownBy(() -> execute(cfg, false)).hasMessageContaining("approved");
    route.put("destinationGeneration", "a-different-incarnation");
    assertThatThrownBy(() -> execute(cfg, true)).hasMessageContaining("generation changed");
    route.remove("destinationGeneration");
    assertThat(WireCodec.result(execute(cfg, true)).structuredContent().path("acknowledged").asInt()).isEqualTo(1);
    var target = drain("target");
    assertThat(target).hasSize(1);
    assertThat(target.get(0).at("/properties/message_id").asString()).isEqualTo("first");
    assertThat(target.get(0).path("payload").asString()).isEqualTo("AAEC/w==");
    assertThat(target.get(0).at("/properties/headers/sample").asString()).isEqualTo("value");
    assertThat(target.get(0).at("/properties/delivery_mode").asInt()).isEqualTo(2);
    // A new approval uses the current named queue. This fixture rejects every new publish.
    api("DELETE", "queues/" + scope + "/target", null);
    queue("target", "{\"x-queue-type\":\"classic\",\"x-overflow\":\"reject-publish\",\"x-max-length\":0}");
    assertThatThrownBy(() -> execute(cfg, true)).hasMessageContaining("Check both queues");
    var source = drain("source");
    assertThat(source).hasSize(1);
    assertThat(source.get(0).at("/properties/message_id").asString()).isEqualTo("second");
    assertThat(host.logs().toString()).doesNotContain(token, "AAEC/w==");
  }

  @Test
  void aMandatoryReturnRetainsTheSourceWhenTheDestinationDisappears() throws Exception {
    publish("source", "unroutable");
    try (var proxy = failAtDestinationCheck(3, true)) {
      assertThatThrownBy(() -> execute(config(proxy.getPort()), true)).hasMessageContaining("Check both queues");
    }
    assertThat(drain("source").get(0).at("/properties/message_id").asString()).isEqualTo("unroutable");
  }

  @Test
  void anInterruptedRecheckAfterThePublishLeavesTheSameIdInBothQueues() throws Exception {
    publish("source", "ambiguous");
    try (var proxy = failAtDestinationCheck(4, false)) {
      assertThatThrownBy(() -> execute(config(proxy.getPort()), true)).hasMessageContaining("Check both queues");
    }
    assertThat(drain("source").get(0).at("/properties/message_id").asString()).isEqualTo("ambiguous");
    assertThat(drain("target").get(0).at("/properties/message_id").asString()).isEqualTo("ambiguous");
  }

  @Test
  void expiryAndDropHeadAtTheDestinationAreRefusedBeforeTakingTheSource() throws Exception {
    publish("source", "untouched");
    var cfg = config(15672);
    api("DELETE", "queues/" + scope + "/target", null);
    queue("target", "{\"x-message-ttl\":0}");
    assertThatThrownBy(() -> execute(cfg, true)).hasMessageContaining("expiry");
    api("DELETE", "queues/" + scope + "/target", null);
    queue("target", "{\"x-max-length\":1}");
    publish("target", "existing");
    assertThatThrownBy(() -> execute(cfg, true)).hasMessageContaining("evict");
    var source = drain("source").get(0);
    assertThat(source.path("redelivered").asBoolean()).isFalse();
    assertThat(source.at("/properties/message_id").asString()).isEqualTo("untouched");
    assertThat(drain("target").get(0).at("/properties/message_id").asString()).isEqualTo("existing");
  }

  @Test
  void quorumSourcesRequireAnExplicitUnlimitedRedeliveryBudgetBeforeTakingAMessage() throws Exception {
    var cfg = config(15672);
    api("DELETE", "queues/" + scope + "/source", null);
    queue("source", "{\"x-queue-type\":\"quorum\"}");
    publish("source", "untouched");
    assertThatThrownBy(() -> execute(cfg, true)).hasMessageContaining("unlimited delivery limit");
    var source = drain("source").get(0);
    assertThat(source.path("redelivered").asBoolean()).isFalse();
    assertThat(source.at("/properties/message_id").asString()).isEqualTo("untouched");
    api("DELETE", "queues/" + scope + "/source", null);
    queue("source", "{\"x-queue-type\":\"quorum\",\"x-delivery-limit\":-1,\"x-gaterook-generation\":\"next-source\"}");
    ((ObjectNode) cfg.config().at("/options/redrive")).put("sourceGeneration", "next-source");
    publish("source", "movable");
    assertThat(WireCodec.result(execute(cfg, true)).structuredContent().path("acknowledged").asInt()).isEqualTo(1);
    assertThat(drain("target").get(0).at("/properties/message_id").asString()).isEqualTo("movable");
  }

  /** The AMQP path always goes to RabbitMQ. This fixture controls only when its real queue metadata is returned. */
  private MockWebServer failAtDestinationCheck(int failAt, boolean deleteDestination) throws Exception {
    var proxy = new MockWebServer();
    var checks = new AtomicInteger();
    proxy.setDispatcher(new Dispatcher() {
      @Override public MockResponse dispatch(RecordedRequest request) {
        try {
          String path = request.getTarget().substring("/api/".length());
          var info = api("GET", path, null);
          if (path.endsWith("/target") && checks.incrementAndGet() == failAt) {
            if (!deleteDestination) return new MockResponse.Builder().code(503).build();
            api("DELETE", path, null);
          }
          return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
              .body(info.toString()).build();
        } catch (Exception e) {
          throw new IllegalStateException(e);
        }
      }
    });
    proxy.start(InetAddress.getLoopbackAddress(), 0);
    return proxy;
  }

  private ConnectionConfig config(int port) {
    var c = GppJson.object().put("host", "127.0.0.1").put("port", port).put("vhost", scope).put("user", scope);
    c.putObject("options").putObject("redrive").put("source", "source").put("destination", "target");
    return new ConnectionConfig("c1", "local", "rabbitmq", Env.DEV, 1, c, Set.of("/password"), null);
  }

  private JsonNode execute(ConnectionConfig cfg, boolean approved) {
    var args = GppJson.object().put("source", "source").put("destination", "target").put("count", 1)
        .put("delivery", "at-least-once (duplicates possible)");
    var call = new ToolCall("tc-redrive", "rabbitmq_redrive", "local", args, null);
    var grant = new Messages.EgressGrant(List.of("127.0.0.1:" + cfg.integer("/port", 15672)),
        List.of("127.0.0.1/32"), List.of(7465, 7466), List.of("127.0.0.1:5672"));
    return host.execute(GENERATION, call, cfg, approved, null, grant, Map.of("/password", token), timeout);
  }

  private void queue(String name, String arguments) throws Exception {
    api("PUT", "queues/" + scope + "/" + name, "{\"durable\":true,\"auto_delete\":false,\"arguments\":" + arguments + "}");
  }

  private String publishBody(String queue, String id) {
    ObjectNode body = GppJson.object().put("routing_key", queue).put("payload_encoding", "base64")
        .put("payload", "AAEC/w==");
    body.putObject("properties").put("message_id", id).put("delivery_mode", 2).putObject("headers").put("sample", "value");
    return body.toString();
  }

  private void publish(String queue, String id) throws Exception {
    assertThat(api("POST", "exchanges/" + scope + "/amq.default/publish", publishBody(queue, id))
        .path("routed").asBoolean()).isTrue();
  }

  private JsonNode drain(String queue) throws Exception {
    return api("POST", "queues/" + scope + "/" + queue + "/get",
        "{\"count\":20,\"ackmode\":\"ack_requeue_false\",\"encoding\":\"base64\",\"truncate\":100}");
  }

  private JsonNode api(String method, String path, String body) throws Exception {
    String admin = System.getenv().getOrDefault("GATEROOK_RABBITMQ_REDRIVE_ADMIN", "fixture-admin");
    String password = System.getenv("GATEROOK_RABBITMQ_REDRIVE_ADMIN_PASSWORD");
    String auth = Base64.getEncoder().encodeToString((admin + ":" + password).getBytes(StandardCharsets.UTF_8));
    var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:15672/api/" + path))
        .timeout(Duration.ofSeconds(5)).header("Authorization", "Basic " + auth).header("Content-Type", "application/json")
        .method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
    var response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
    assertThat(response.statusCode()).as("%s %s", method, path).isBetween(200, 299);
    return response.body().isBlank() ? GppJson.object() : GppJson.MAPPER.readTree(response.body());
  }
}
