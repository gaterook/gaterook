package com.gaterook.core.platform;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.RowMacTest.TestKeys;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Base64;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** The handles connectors give agents: an agent carries one back, but can't read, edit or forge it. */
class SealedHandlesTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final Base64.Encoder B64 = Base64.getUrlEncoder().withoutPadding();

  private final MutableClock clock = new MutableClock(Instant.parse("2026-10-24T10:00:00Z"));
  private final TestKeys keys = new TestKeys("k");
  private final SealedHandles handles = new SealedHandles(keys, JSON, clock);

  /**
   * A cursor holds what its connector pages by: Firestore's order values of the last document, DynamoDB's
   * LastEvaluatedKey, Cassandra's paging state. The answer masks those values; the cursor must not hand them over.
   */
  @Test
  void theSealedTextHoldsNothingOfThePayload() {
    String value = "alice@example.com";
    JsonNode payload = JSON.readTree("{\"key\":{\"email\":\"" + value + "\"}}");
    String handle = handles.seal("dynamodb.query", payload, null);

    assertThat(handle).doesNotContain(value);
    for (String part : handle.split("\\.")) {
      assertThat(new String(Base64.getUrlDecoder().decode(part), StandardCharsets.ISO_8859_1))
          .doesNotContain(value).doesNotContain("email");
    }
    assertThat(handles.seal("dynamodb.query", payload, null)).as("equal payloads don't show").isNotEqualTo(handle);
    assertThat(handles.open("dynamodb.query", handle)).contains(payload);
  }

  @Test
  void aHandleOpensOnlyForItsPurposeUntilItExpires() {
    JsonNode payload = JSON.readTree("{\"offset\":200,\"query\":\"select 1\"}");
    String handle = handles.seal("cursor", payload, Duration.ofMinutes(10));

    assertThat(handle).as("the masker's entropy check knows this shape").matches("eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+");
    assertThat(handles.open("cursor", handle)).contains(payload);
    assertThat(handles.open("cursor", handles.seal("cursor", null, null)).orElseThrow().isNull()).isTrue();
    assertThat(handles.open("logs.page", handle)).as("another purpose").isEmpty();
    assertThat(new SealedHandles(new TestKeys("other"), JSON, clock).open("cursor", handle)).as("another key")
        .isEmpty();
    assertThat(handles.open("cursor", "not-a-handle")).isEmpty();
    assertThat(handles.open("cursor", "a.b.c")).isEmpty();
    assertThat(handles.open("cursor", null)).isEmpty();

    clock.now = clock.now.plus(Duration.ofMinutes(11));
    assertThat(handles.open("cursor", handle)).as("expired").isEmpty();

    String capped = handles.seal("cursor", payload, Duration.ofDays(30));
    clock.now = clock.now.plus(Duration.ofHours(25));
    assertThat(handles.open("cursor", capped)).as("a day at most").isEmpty();
    assertThatThrownBy(() -> handles.seal("Bad Purpose", payload, null)).isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void anEditedHandleDoesNotOpen() {
    String handle = handles.seal("cursor", JSON.readTree("{\"offset\":200}"), Duration.ofMinutes(10));
    int dot = handle.indexOf('.');
    String header = new String(Base64.getUrlDecoder().decode(handle.substring(0, dot)), StandardCharsets.UTF_8);
    String sealed = handle.substring(dot);

    String later = header.replaceFirst("\"x\":\\d+", "\"x\":9999999999");
    assertThat(handles.open("cursor", B64.encodeToString(later.getBytes(StandardCharsets.UTF_8)) + sealed))
        .as("a later expiry").isEmpty();
    String other = header.replace("\"cursor\"", "\"logs.page\"");
    assertThat(handles.open("logs.page", B64.encodeToString(other.getBytes(StandardCharsets.UTF_8)) + sealed))
        .as("another purpose written in").isEmpty();
    int at = dot + 8;
    String flipped = handle.substring(0, at) + (handle.charAt(at) == 'A' ? 'B' : 'A') + handle.substring(at + 1);
    assertThat(handles.open("cursor", flipped)).as("one character of the payload").isEmpty();

    // The earlier format, signed but readable, no longer opens.
    byte[] text = ("{\"p\":\"cursor\",\"x\":9999999999,\"d\":{\"offset\":0}}").getBytes(StandardCharsets.UTF_8);
    String signed = B64.encodeToString(text) + "." + B64.encodeToString(keys.mac(HmacKeys.Purpose.HANDLES, text));
    assertThat(handles.open("cursor", signed)).isEmpty();
  }

  @Test
  void aLockedCoreNeitherSealsNorOpens() {
    JsonNode payload = JSON.readTree("{\"offset\":200}");
    String handle = handles.seal("cursor", payload, null);

    keys.locked = true;
    assertThatThrownBy(() -> handles.seal("cursor", payload, null)).isInstanceOf(IllegalStateException.class);
    assertThat(handles.open("cursor", handle)).isEmpty();

    keys.locked = false;
    assertThat(handles.open("cursor", handle)).contains(payload);
  }

  static final class MutableClock extends Clock {

    volatile Instant now;

    MutableClock(Instant now) {
      this.now = now;
    }

    @Override
    public ZoneOffset getZone() {
      return ZoneOffset.UTC;
    }

    @Override
    public Clock withZone(java.time.ZoneId zone) {
      return this;
    }

    @Override
    public Instant instant() {
      return now;
    }
  }
}
