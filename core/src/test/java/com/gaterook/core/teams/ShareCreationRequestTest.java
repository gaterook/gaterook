package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class ShareCreationRequestTest {
  private final JsonMapper json = JsonMapper.builder().build();

  @Test
  void omittingHostExchangeKeepsCredentialDelegationOff() {
    var body = json.createObjectNode();
    body.put("endpoint", "reports");
    body.put("mode", "remote");
    assertThat(json.treeToValue(body, Shares.Create.class).hostExchange()).isFalse();
    body.putNull("hostExchange");
    assertThat(json.treeToValue(body, Shares.Create.class).hostExchange()).isFalse();
    body.put("hostExchange", false);
    assertThat(json.treeToValue(body, Shares.Create.class).hostExchange()).isFalse();
    body.put("hostExchange", true);
    assertThat(json.treeToValue(body, Shares.Create.class).hostExchange()).isTrue();
  }
}
