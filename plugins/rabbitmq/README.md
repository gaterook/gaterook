# RabbitMQ redrive

`rabbitmq_redrive` moves up to 20 messages from one named dead-letter queue to one named destination in the connection's virtual host. Each call requires human approval, including on endpoints configured for Bypass. **Delivery is at least once. Duplicate deliveries are possible.** The approval identifies the connection, source, destination, count and delivery acknowledgement. Counts refer to the next ready messages at execution time.

## Configure the route

The connection owner can enable one route under `options.redrive` in the RabbitMQ connection. Connections without this setting can continue to use their existing tools. This connection enables redrive for an orders dead-letter queue.

```json
{
  "options": {
    "tls": true,
    "redrive": {"source": "orders.dlq", "destination": "orders"}
  }
}
```

Both queues must be durable, non-exclusive classic or quorum queues with automatic deletion disabled. For a quorum **source**, GateRook requires an existing `x-delivery-limit=-1` declaration and verifies that the effective policy allows unlimited redelivery. A connection failure could otherwise exhaust the only copy's last delivery attempt before the destination accepts it. A quorum destination can keep its normal delivery limit. A destination with immediate message expiry or a length limit that evicts or dead-letters messages is refused before any source message is taken. Positive destination TTLs and consumer acknowledgements govern normal retention after acceptance. [RabbitMQ quorum queue delivery limits](https://www.rabbitmq.com/docs/quorum-queues#poison-message-handling) · [RabbitMQ queue length limits](https://www.rabbitmq.com/docs/maxlength)

The route grants access to the current queues at those names. RabbitMQ routes to its default exchange by queue name and exposes no immutable instance identifier for an arbitrary queue. For installations that distinguish queue generations, the owner may specify `sourceGeneration` and `destinationGeneration`. Each value must match the corresponding queue's immutable `x-gaterook-generation` argument. Assign a new value when provisioning a replacement. GateRook rechecks queue metadata and pins before publishing and after confirmation. Queue replacement in the publication window can leave a copy at the newly named destination and the original unsettled. Coordinate administrative topology changes with a redrive when physical queue identity matters.

The plugin uses the same host, virtual host and account for the management API and AMQP. The management port grant is 15672. AMQP uses 5671 with TLS or 5672 without it. Both listeners must serve the same cluster. TLS validates the certificate and hostname against the runtime's trust store. Permit only the exact host and required private address range in the environment policy. The account needs management API visibility into the cluster and two queues, AMQP read access to the source and write access to the default exchange (`amq.default`). It needs no configure permission. RabbitMQ grants exchange writes at exchange scope. A dedicated virtual host limits the reach of the underlying credential. [RabbitMQ access control](https://www.rabbitmq.com/docs/access-control) · [Default exchange routing](https://www.rabbitmq.com/docs/exchanges#default-exchange)

## Approve and reconcile

This request moves up to three messages and acknowledges the duplicate-delivery semantics.

```json
{
  "source": "orders.dlq",
  "destination": "orders",
  "count": 3,
  "delivery": "at-least-once (duplicates possible)"
}
```

GateRook holds one source delivery at a time, publishes a persistent copy to the exact destination and checks both the publisher confirm and whether RabbitMQ returned it as unroutable. It acknowledges the source after both checks and a final topology check. The result reports the number acknowledged at the source. This confirms broker acceptance. Consumers may process the message immediately. The destination's retention policy can also expire it. Classic queue confirms in RabbitMQ 4.x may precede a disk flush. A quorum destination confirms after a majority of replicas accept the message. [RabbitMQ publisher confirms](https://www.rabbitmq.com/docs/confirms) · [Classic and quorum queue persistence](https://www.rabbitmq.com/blog/2025/01/17/how-are-the-messages-stored)

The plugin preserves the body and AMQP properties, including any message ID and application headers, and sets persistent delivery mode. RabbitMQ may manage or rewrite its own headers. A per-message expiration would restart on republish, an original authenticated user ID must match the connection user, and sender-selected `CC` or `BCC` headers would add other destinations. Such messages are returned to the source. Each body is bounded by the smaller of 1 MiB and the endpoint's request-size limit. GateRook returns no message content from this tool.

If the connection, confirmation or topology check fails after publication begins, GateRook reports `outcome_unknown` with the number already acknowledged. It does not retry. Check both queues and consumer records, using application message IDs when available, before approving another transfer. An interruption can leave the same message in both queues, and requeueing can change delivery order.
