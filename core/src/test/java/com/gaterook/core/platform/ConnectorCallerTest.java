package com.gaterook.core.platform;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.platform.Caller.Kind;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import org.junit.jupiter.api.Test;

class ConnectorCallerTest {
  private static final HmacKeys KEYS = (purpose, data) -> {
    assertThat(purpose).isEqualTo(HmacKeys.Purpose.CONNECTOR_CALLER);
    try {
      return MessageDigest.getInstance("SHA-256").digest(data);
    } catch (NoSuchAlgorithmException e) {
      throw new AssertionError(e);
    }
  };

  @Test
  void scopeIsStableAndBoundToTheAuthenticatedPrincipalEndpointAndConnectionRevision() {
    ConnectorCaller caller = new ConnectorCaller(Kind.BRIDGE, "grant", "endpoint");
    String scope = caller.scope(KEYS, "connection", 1);
    assertThat(scope).matches("[A-Za-z0-9_-]{43}").isEqualTo(caller.scope(KEYS, "connection", 1))
        .isNotEqualTo(caller.scope(KEYS, "connection", 2)).isNotEqualTo(caller.scope(KEYS, "other", 1))
        .isNotEqualTo(new ConnectorCaller(Kind.BRIDGE, "second", "endpoint").scope(KEYS, "connection", 1))
        .isNotEqualTo(new ConnectorCaller(Kind.OAUTH, "grant", "endpoint").scope(KEYS, "connection", 1))
        .isNotEqualTo(new ConnectorCaller(Kind.BRIDGE, "grant", "other").scope(KEYS, "connection", 1));
  }

  @Test
  void sharedAndUnidentifiedCallersGetNoScope() {
    for (Kind kind : new Kind[] {Kind.LOCAL_TOKEN, Kind.TEAM_PEER, null}) {
      assertThat(new ConnectorCaller(kind, "same", "endpoint").scope(KEYS, "connection", 1)).isNull();
    }
    assertThat(new ConnectorCaller(Kind.OAUTH, "", "endpoint").scope(KEYS, "connection", 1)).isNull();
  }
}
