package gaterook.plugins.rabbitmq;

import com.gaterook.connector.api.ActionPreview;
import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.Limits;
import com.gaterook.connector.api.ToolCall;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** A route granted by the owner, confined to one broker and virtual host. */
record Redrive(String source, String destination, int count, String sourceGeneration, String destinationGeneration,
    ObjectNode payload) {
  static final String TOOL = "rabbitmq_redrive";
  static final String DELIVERY = "at-least-once (duplicates possible)";
  static final String WARNING = "Duplicate deliveries are possible if RabbitMQ accepted the publish before the "
      + "source acknowledgement was recorded. Reconcile both queues before approving another call.";
  private static final Set<String> ARGUMENTS = Set.of("source", "destination", "count", "delivery", "note");

  static Redrive plan(ToolCall call, ConnectionConfig cfg, RabbitConfig broker, Limits limits) throws ConnectorException {
    JsonNode route = cfg.config().at("/options/redrive");
    if (!route.isObject()) throw ConnectorException.denied("The owner has not configured a redrive route.");
    ObjectNode args = call.arguments();
    if (!ARGUMENTS.containsAll(args.propertyNames()) || !args.path("delivery").isString()
        || !DELIVERY.equals(args.path("delivery").asString())) {
      throw ConnectorException.badInput("Redrive requires the exact delivery acknowledgement: " + DELIVERY + ".");
    }
    String source = name(args.path("source"));
    String destination = name(args.path("destination"));
    if (source.equals(destination) || !source.equals(name(route.path("source")))
        || !destination.equals(name(route.path("destination")))) {
      throw ConnectorException.denied("These queues are outside the owner's configured redrive route.");
    }
    if (broker.vhost().equals(".") || broker.vhost().equals("..")) {
      throw ConnectorException.badInput("This virtual host cannot be addressed safely.");
    }
    if (limits != null && limits.maxRequestBytes() < 1) {
      throw ConnectorException.badInput("This endpoint has no message transfer budget.");
    }
    JsonNode count = args.path("count");
    if (!count.isIntegralNumber() || !count.canConvertToInt() || count.intValue() < 1 || count.intValue() > 20
        || limits != null && count.intValue() > limits.maxRows()) {
      throw ConnectorException.badInput("Redrive count must be from 1 to 20 and within the endpoint row limit.");
    }
    JsonNode note = args.get("note");
    if (note != null && (!note.isString() || note.stringValue().length() > 1000)) {
      throw ConnectorException.badInput("The note can contain up to 1000 characters.");
    }
    ObjectNode payload = Manifests.JSON.createObjectNode().put("tool", TOOL).put("connection", cfg.id())
        .put("version", cfg.version()).put("host", broker.host()).put("vhost", broker.vhost())
        .put("port", broker.tls() ? 5671 : 5672).set("arguments", args.deepCopy());
    payload.set("route", route.deepCopy());
    return new Redrive(source, destination, count.intValue(), generation(route, "sourceGeneration"),
        generation(route, "destinationGeneration"), (ObjectNode) Manifests.JSON.readTree(payload.toString()));
  }

  private static String name(JsonNode node) throws ConnectorException {
    if (!node.isString()) throw ConnectorException.badInput("An exact queue name is required.");
    String name = node.stringValue();
    if (name.isBlank() || name.equals(".") || name.equals("..") || name.startsWith("amq.")
        || name.chars().anyMatch(Character::isISOControl) || name.getBytes(StandardCharsets.UTF_8).length > 255) {
      throw ConnectorException.badInput("An ordinary queue name of up to 255 bytes is required.");
    }
    return name;
  }

  private static String generation(JsonNode route, String key) throws ConnectorException {
    JsonNode pin = route.get(key);
    if (pin == null) return null;
    if (!pin.isString() || pin.stringValue().isBlank() || pin.stringValue().length() > 128
        || pin.stringValue().chars().anyMatch(Character::isISOControl)) {
      throw ConnectorException.badInput("A queue generation pin must contain 1 to 128 printable characters.");
    }
    return pin.stringValue();
  }

  String summary() {
    return "Redrive up to " + count + " messages from " + source + " to " + destination;
  }

  ActionPreview preview(String target) {
    return ActionPreview.of(ActionPreview.Kind.JSON, "json", payload.toString(), target, summary())
        .withWarnings(List.of(WARNING, "The route identifies the current queues by name in this virtual host. "
            + "Configured generation pins must also match.")).withPayload(payload);
  }

  record Queues(JsonNode source, JsonNode destination) {}

  Queues inspect(RabbitClient rabbit) throws ConnectorException {
    JsonNode from = queue(rabbit, source, sourceGeneration);
    if ("quorum".equals(from.path("type").asString())) requireUnboundedRedelivery(from);
    JsonNode to = queue(rabbit, destination, destinationGeneration);
    requireSafeDestination(to);
    return new Queues(from, to);
  }

  private static JsonNode queue(RabbitClient rabbit, String name, String pin) throws ConnectorException {
    RabbitConfig cfg = rabbit.config();
    var response = rabbit.get("/api/queues/" + cfg.vhostSegment() + "/" + RabbitConfig.segment(name));
    JsonNode q = response.json();
    if (!response.ok() || q == null || !q.isObject() || !name.equals(q.path("name").asString(""))
        || !cfg.vhost().equals(q.path("vhost").asString("")) || !q.path("durable").isBoolean()
        || !q.path("durable").asBoolean() || !q.path("auto_delete").isBoolean() || q.path("auto_delete").asBoolean()
        || !q.path("exclusive").isBoolean() || q.path("exclusive").asBoolean()
        || !Set.of("classic", "quorum").contains(q.path("type").asString("")) || !q.path("arguments").isObject()) {
      throw ConnectorException.denied("Cannot verify both durable, non-exclusive classic or quorum queues in the configured virtual host.");
    }
    JsonNode generation = q.at("/arguments/x-gaterook-generation");
    if (pin != null && (!generation.isString() || !pin.equals(generation.stringValue()))) {
      throw ConnectorException.denied("A queue generation changed. The owner must review the route.");
    }
    ObjectNode identity = Manifests.JSON.createObjectNode();
    for (String field : List.of("name", "vhost", "type", "durable", "auto_delete", "exclusive", "arguments",
        "policy", "operator_policy", "effective_policy_definition")) {
      if (q.has(field)) identity.set(field, q.get(field));
    }
    return identity;
  }

  private static void requireVisiblePolicy(JsonNode queue) throws ConnectorException {
    JsonNode policy = queue.path("effective_policy_definition");
    if ((!queue.path("policy").asString("").isBlank() || !queue.path("operator_policy").asString("").isBlank())
        && !policy.isObject()) {
      throw ConnectorException.denied("The effective queue policy could not be verified.");
    }
  }

  static void requireUnboundedRedelivery(JsonNode queue) throws ConnectorException {
    requireVisiblePolicy(queue);
    JsonNode limit = queue.at("/arguments/x-delivery-limit");
    JsonNode policy = queue.at("/effective_policy_definition/delivery-limit");
    if (!limit.isIntegralNumber() || !limit.canConvertToInt() || limit.intValue() != -1
        || !policy.isMissingNode() && (!policy.isIntegralNumber() || !policy.canConvertToInt() || policy.intValue() != -1)) {
      throw ConnectorException.denied("This quorum source needs an unlimited delivery limit (x-delivery-limit=-1) "
          + "so a connection failure cannot exhaust the last delivery. Review the source queue configuration.");
    }
  }

  static void requireSafeDestination(JsonNode queue) throws ConnectorException {
    JsonNode args = queue.path("arguments");
    JsonNode policy = queue.path("effective_policy_definition");
    requireVisiblePolicy(queue);
    for (JsonNode ttl : List.of(args.path("x-message-ttl"), policy.path("message-ttl"))) {
      if (!ttl.isMissingNode() && (!ttl.isIntegralNumber() || ttl.longValue() <= 0)) {
        throw ConnectorException.denied("The destination has an immediate or unverifiable message expiry.");
      }
    }
    boolean lengthLimit = args.has("x-max-length") || args.has("x-max-length-bytes")
        || policy.has("max-length") || policy.has("max-length-bytes");
    // Conflicting argument and policy values have broker/version-specific precedence. Require safe values in both.
    for (JsonNode overflow : List.of(args.path("x-overflow"), policy.path("overflow"))) {
      if (!overflow.isMissingNode() && !overflow.asString("").equals("reject-publish")
          && (lengthLimit || !overflow.asString("").equals("drop-head"))) {
        throw ConnectorException.denied("The destination can evict or reroute messages when full.");
      }
    }
    if (lengthLimit && !args.has("x-overflow") && !policy.has("overflow")) {
      throw ConnectorException.denied("The destination's length limit can evict messages when full.");
    }
  }

  void recheck(RabbitClient rabbit, Queues initial) throws ConnectorException {
    if (!initial.equals(inspect(rabbit))) throw ConnectorException.denied("The approved queue topology changed.");
  }
}
