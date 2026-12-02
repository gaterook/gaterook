package com.gaterook.core.platform;

import java.util.Base64;
import tools.jackson.databind.node.JsonNodeFactory;

/** Authenticated origin of a connector invocation. Never reconstructed from arguments or a client's display name. */
public record ConnectorCaller(Caller.Kind kind, String principalId, String endpointId) {
  public String scope(HmacKeys keys, String connectionId, long version) {
    if (kind == null || principalId == null || principalId.isBlank() || endpointId == null || endpointId.isBlank()
        || connectionId == null || connectionId.isBlank() || version < 1) {
      return null;
    }
    // A peer grant represents a remote share, and a manually distributed bearer token identifies no client.
    if (kind != Caller.Kind.BRIDGE && kind != Caller.Kind.OAUTH && kind != Caller.Kind.PLAYGROUND) {
      return null;
    }
    byte[] context = CanonicalJson.bytes(JsonNodeFactory.instance.arrayNode().add(kind.name()).add(principalId)
        .add(endpointId).add(connectionId).add(version));
    return Base64.getUrlEncoder().withoutPadding().encodeToString(keys.mac(HmacKeys.Purpose.CONNECTOR_CALLER, context));
  }
}
