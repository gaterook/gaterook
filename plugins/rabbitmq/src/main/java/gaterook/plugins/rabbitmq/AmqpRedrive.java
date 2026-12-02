package gaterook.plugins.rabbitmq;

import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.ExecContext;
import com.gaterook.connector.api.SecretResolver;
import com.gaterook.connector.api.ToolResult;
import com.rabbitmq.client.AMQP;
import com.rabbitmq.client.Channel;
import com.rabbitmq.client.Connection;
import com.rabbitmq.client.ConnectionFactory;
import com.rabbitmq.client.GetResponse;
import java.security.GeneralSecurityException;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.SSLContext;

/** A single non-recovering AMQP session. Each manual delivery stays unsettled until its publish is routed and confirmed. */
final class AmqpRedrive {
  private AmqpRedrive() {}

  static ToolResult run(Redrive plan, RabbitClient rabbit, SecretResolver secrets, ExecContext ctx)
      throws ConnectorException {
    if (!"socks5".equals(System.getProperty("gaterook.tcpGate"))) {
      throw ConnectorException.denied("Redrive requires a plugin host with the guarded TCP transport.");
    }
    Redrive.Queues initial = plan.inspect(rabbit);
    int completed = 0;
    boolean publishAttempted = false;
    Connection connection = null;
    Channel source = null;
    long outstanding = 0;
    try {
      RabbitConfig cfg = rabbit.config();
      connection = connect(cfg, secrets, ctx);
      Connection active = connection;
      ctx.onCancel(() -> active.abort(100));
      var overview = rabbit.get("/api/overview");
      String cluster = overview.ok() && overview.json() != null ? overview.json().path("cluster_name").asString("") : "";
      Object amqpCluster = connection.getServerProperties().get("cluster_name");
      if (cluster.isBlank() || amqpCluster == null || !cluster.equals(amqpCluster.toString())) {
        throw ConnectorException.denied("The management and AMQP listeners must report the same RabbitMQ cluster.");
      }
      source = connection.createChannel();
      Channel publisher = connection.createChannel();
      publisher.confirmSelect();
      AtomicBoolean returned = new AtomicBoolean();
      publisher.addReturnListener(message -> returned.set(true));
      while (completed < plan.count()) {
        timeLeft(cfg, ctx);
        plan.recheck(rabbit, initial);
        GetResponse message = source.basicGet(plan.source(), false);
        if (message == null) break;
        outstanding = message.getEnvelope().getDeliveryTag();
        AMQP.BasicProperties props = message.getProps();
        validateProperties(props, cfg.user());
        plan.recheck(rabbit, initial);
        timeLeft(cfg, ctx);
        publishAttempted = true;
        // The default exchange routes by exact queue name. Preserve message identity and make the copy persistent.
        publisher.basicPublish("", plan.destination(), true, props.builder().deliveryMode(2).build(), message.getBody());
        if (!publisher.waitForConfirms(timeLeft(cfg, ctx)) || returned.get()) {
          throw ConnectorException.outcomeUnknown("RabbitMQ did not confirm routing to the destination.", null);
        }
        plan.recheck(rabbit, initial);
        timeLeft(cfg, ctx);
        long acknowledged = outstanding;
        outstanding = 0;  // Once an ACK was attempted its outcome can be ambiguous.
        source.basicAck(acknowledged, false);
        // Wait for an ordered reply on the source channel before reporting that this acknowledgement completed.
        source.basicQos(1);
        completed++;
        publishAttempted = false;
      }
      return ToolResult.json(Manifests.JSON.createObjectNode().put("source", plan.source())
          .put("destination", plan.destination()).put("acknowledged", completed).put("delivery", Redrive.DELIVERY),
          completed + " messages accepted by the destination and acknowledged at the source.");
    } catch (Exception e) {
      if (e instanceof InterruptedException) Thread.currentThread().interrupt();
      if (publishAttempted || completed > 0) {
        throw ConnectorException.outcomeUnknown("Redrive stopped after " + completed + " confirmed source acknowledgements. "
            + "Additional delivery may have occurred. Check both queues for duplicates before a new approval.", null);
      }
      if (e instanceof ConnectorException refusal) throw refusal;
      if (e instanceof GeneralSecurityException) throw ConnectorException.denied("AMQP TLS could not be verified.");
      throw ConnectorException.resourceError("Redrive could not read the approved queue over AMQP. Check the broker, "
          + "permissions, deadline and maximum inbound message size.", null);
    } finally {
      // An explicit return avoids counting a failed delivery on RabbitMQ 4.3+. Connection closure is the fallback.
      if (outstanding != 0 && source != null && source.isOpen()) {
        try {
          source.basicNack(outstanding, false, true);
        } catch (Exception ignored) {
          // The non-recovering connection closes below, returning any unsettled delivery to the broker.
        }
      }
      if (connection != null) connection.abort(500);
    }
  }

  private static Connection connect(RabbitConfig cfg, SecretResolver secrets, ExecContext ctx) throws Exception {
    ConnectionFactory factory = new ConnectionFactory();
    factory.setHost(cfg.host());
    factory.setPort(cfg.tls() ? 5671 : 5672);
    factory.setVirtualHost(cfg.vhost());
    factory.setUsername(cfg.user());
    factory.setAutomaticRecoveryEnabled(false);
    factory.setTopologyRecoveryEnabled(false);
    int timeout = timeLeft(cfg, ctx);
    factory.setConnectionTimeout(timeout);
    factory.setHandshakeTimeout(timeout);
    factory.setChannelRpcTimeout(timeout);
    factory.setShutdownTimeout(500);
    factory.setMaxInboundMessageBodySize((int) Math.clamp(ctx.limits().maxRequestBytes(), 1, 1_048_576));
    if (cfg.tls()) {
      factory.useSslProtocol(SSLContext.getDefault());
      factory.enableHostnameVerification();
    }
    try (var password = secrets.secret(RabbitConfig.PASSWORD)) {
      factory.setPassword(password.unsafeString());
      return factory.newConnection("GateRook approved redrive");
    } finally {
      factory.setPassword("");
    }
  }

  static void validateProperties(AMQP.BasicProperties props, String user) throws ConnectorException {
    Map<String, Object> headers = props.getHeaders();
    if (headers != null && (headers.containsKey("CC") || headers.containsKey("BCC"))) {
      throw ConnectorException.denied("The message has additional routing destinations and cannot be redriven.");
    }
    if (props.getExpiration() != null) {
      throw ConnectorException.denied("The message has a per-message expiration which a redrive would restart.");
    }
    if (props.getUserId() != null && !user.equals(props.getUserId())) {
      throw ConnectorException.denied("The message was published with a different authenticated user ID.");
    }
  }

  private static int timeLeft(RabbitConfig cfg, ExecContext ctx) throws ConnectorException {
    long ms = Math.min(cfg.timeoutMs(), ctx.remaining().toMillis() - 100);
    if (ms <= 0 || ctx.cancelled()) throw ConnectorException.timeout("The redrive deadline elapsed.");
    return (int) ms;
  }
}
