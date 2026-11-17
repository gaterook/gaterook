package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.net.URI;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import org.junit.jupiter.api.Test;

class DpopTest {

  private static final SecureRandom RANDOM = new SecureRandom();
  private static final Instant NOW = Instant.ofEpochSecond(1_795_000_000L);
  private static final URI ME = URI.create("https://teams.gaterook.example/v1/me?x=1");

  private final DeviceKey device = DeviceKey.generate(RANDOM);

  @Test
  void aProofBindsMethodUrlTokenAndKey() {
    String proof = Dpop.create(device, "get", ME, "gts_token", null, NOW, RANDOM);
    Dpop.Proof p = Dpop.verify(proof, "GET", URI.create("https://teams.gaterook.example/v1/me"), "gts_token", null,
        NOW.plusSeconds(30));
    assertThat(p.jkt()).isEqualTo(device.id());
    assertThat(p.jti()).isNotBlank();

    assertThatThrownBy(() -> Dpop.verify(proof, "POST", ME, "gts_token", null, NOW))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("wrong-request");
    assertThatThrownBy(() -> Dpop.verify(proof, "GET", URI.create("https://teams.gaterook.example/v1/teams"),
        "gts_token", null, NOW)).isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> Dpop.verify(proof, "GET", ME, "gts_other", null, NOW))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("wrong-request");
    assertThatThrownBy(() -> Dpop.verify(proof, "GET", ME, "gts_token", null, NOW.plus(Duration.ofMinutes(6))))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("stale");
    assertThatThrownBy(() -> Dpop.verify(proof, "GET", ME, "gts_token", "server-nonce", NOW))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("use-dpop-nonce");
  }

  @Test
  void aProofFromTheFutureIsRefused() {
    String proof = Dpop.create(device, "POST", ME, null, null, NOW.plus(Duration.ofMinutes(2)), RANDOM);
    assertThatThrownBy(() -> Dpop.verify(proof, "POST", ME, null, null, NOW))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("stale");
  }

  @Test
  void htuDropsQueryAndDefaultPortAndMapsWebSocketSchemes() {
    assertThat(Dpop.htu(URI.create("wss://teams.gaterook.example:443/v1/events?after=3")))
        .isEqualTo("https://teams.gaterook.example/v1/events");
    assertThat(Dpop.htu(URI.create("http://127.0.0.1:8095/v1/me"))).isEqualTo("http://127.0.0.1:8095/v1/me");
  }
}
