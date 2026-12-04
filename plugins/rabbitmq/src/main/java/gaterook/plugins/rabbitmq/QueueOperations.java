package gaterook.plugins.rabbitmq;

import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.ExecContext;
import com.gaterook.connector.api.Limits;
import com.gaterook.connector.api.ToolCall;
import com.gaterook.connector.api.ToolResult;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/** Bounded queue operations through the connection's HTTP management API and fixed virtual host. */
final class QueueOperations {

  static final String PEEK = "rabbitmq_peek";
  static final String PURGE = "rabbitmq_purge_queue";
  static final String DECLARE = "rabbitmq_declare_test_queue";
  static final String DELETE = "rabbitmq_delete_test_queue";
  static final Set<String> TOOLS = Set.of(PEEK, PURGE, DECLARE, DELETE);
  private static final Pattern TEST_NAME = Pattern.compile("gaterook-test-[a-z0-9][a-z0-9-]{0,79}");
  private static final JsonNodeFactory F = JsonNodeFactory.instance;

  private QueueOperations() {}

  record Request(String tool, String method, String path, ObjectNode body, ObjectNode payload, String summary) {}

  static Request plan(ToolCall call, ConnectionConfig cfg, RabbitConfig config, Limits limits) throws ConnectorException {
    String name = call.string("queue");
    if (name == null || name.isBlank() || name.equals(".") || name.equals("..")
        || name.getBytes(StandardCharsets.UTF_8).length > 255 || name.chars().anyMatch(Character::isISOControl)) {
      throw ConnectorException.badInput("queue must be one exact queue name of at most 255 bytes.");
    }
    // One path segment after encoding; the management API decodes it exactly once. A dot segment in the vhost
    // can be normalized by an intermediary before RabbitMQ receives it.
    if (config.vhost().equals(".") || config.vhost().equals("..")) {
      throw ConnectorException.badInput("This virtual host cannot be addressed safely through the management API.");
    }
    String method;
    String path = "/api/queues/" + config.vhostSegment() + "/" + RabbitConfig.segment(name);
    ObjectNode body = null;
    String summary;
    switch (call.tool()) {
      case PEEK -> {
        int count = number(call, "count", 5, 1, 20);
        int truncate = number(call, "payloadBytes", 512, 0, 4096);
        if (limits != null && (count > limits.maxRows() || (long) count * truncate > limits.maxResponseBytes())) {
          throw ConnectorException.badInput("The requested sample exceeds the endpoint's row or response limit.");
        }
        method = "POST";
        path += "/get";
        body = F.objectNode().put("count", count).put("ackmode", "ack_requeue_true").put("encoding", "auto")
            .put("truncate", truncate);
        summary = "Inspect and requeue up to " + count + " deliveries from " + name;
      }
      case PURGE -> {
        method = "DELETE";
        path += "/contents";
        summary = "Purge all ready messages in " + name;
      }
      case DECLARE, DELETE -> {
        if (!TEST_NAME.matcher(name).matches()) {
          throw ConnectorException.badInput("Test queue names must start with gaterook-test- and contain lowercase letters, digits or hyphens.");
        }
        if (DECLARE.equals(call.tool())) {
          method = "PUT";
          body = F.objectNode().put("durable", false).put("auto_delete", false);
          body.putObject("arguments").put("x-expires", 3600000).put("x-message-ttl", 3600000).put("x-max-length", 1000);
          summary = "Declare expiring test queue " + name;
        } else {
          method = "DELETE";
          path += "?if-empty=true&if-unused=true";
          summary = "Delete empty, unused test queue " + name;
        }
      }
      default -> throw ConnectorException.badInput("Unknown queue operation.");
    }
    ObjectNode payload = F.objectNode().put("tool", call.tool()).put("connection", cfg.id()).put("version", cfg.version())
        .put("method", method).put("url", config.uri(path).toString());
    if (body != null) payload.set("body", body.deepCopy());
    // A host transmits JSON. Normalize integer widths such as the connection version before comparing approvals.
    ObjectNode canonical = (ObjectNode) Manifests.JSON.readTree(payload.toString());
    return new Request(call.tool(), method, path, body, canonical, summary);
  }

  private static int number(ToolCall call, String field, int fallback, int min, int max) throws ConnectorException {
    JsonNode n = call.arguments().get(field);
    if (n == null) return fallback;
    if (!n.isIntegralNumber() || !n.canConvertToInt() || n.asInt() < min || n.asInt() > max) {
      throw ConnectorException.badInput(field + " must be between " + min + " and " + max + ".");
    }
    return n.asInt();
  }

  static ToolResult execute(Request request, RabbitClient rabbit, ExecContext ctx) throws ConnectorException {
    RabbitClient.Response reply = rabbit.change(request.method(), request.path(), request.body());
    if (!reply.ok()) return RabbitMqConnector.failure(reply, request.summary());
    ObjectNode out = F.objectNode().put("operation", request.tool()).put("vhost", rabbit.config().vhost());
    if (!PEEK.equals(request.tool())) {
      return ToolResult.json(out.put("status", "completed"), request.summary() + " completed.");
    }
    if (reply.json() == null || !reply.json().isArray()) {
      throw ConnectorException.outcomeUnknown("RabbitMQ returned an invalid delivery list. Check the queue before retrying.", null);
    }
    int count = request.body().path("count").asInt();
    int bytes = request.body().path("truncate").asInt();
    long used = 256;
    boolean cut = reply.json().size() > count;
    var deliveries = out.putArray("messages");
    for (JsonNode msg : reply.json()) {
      if (deliveries.size() >= count) break;
      ObjectNode item = F.objectNode().put("redelivered", msg.path("redelivered").asBoolean())
          .put("payloadBytes", msg.path("payload_bytes").asLong());
      String payload = msg.path("payload").asString("");
      if ("string".equals(msg.path("payload_encoding").asString()) && payload.getBytes(StandardCharsets.UTF_8).length <= bytes) {
        item.put("payload", payload);
      } else {
        item.put("payloadOmitted", true);
      }
      if (msg.path("payload_bytes").asLong() > bytes) item.put("payloadTruncated", true);
      used += item.toString().getBytes(StandardCharsets.UTF_8).length + 1L;
      if (used > ctx.limits().maxResponseBytes()) {
        cut = true;
        break;
      }
      deliveries.add(item);
    }
    ToolResult result = ToolResult.json(out.put("truncated", cut), deliveries.size() + " deliveries inspected with requeue.");
    return cut ? result.truncated("size_limit") : result;
  }
}
