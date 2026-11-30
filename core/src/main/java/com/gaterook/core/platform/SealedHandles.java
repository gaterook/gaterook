package com.gaterook.core.platform;

import com.gaterook.connector.api.ExecContext;
import com.google.crypto.tink.Aead;
import com.google.crypto.tink.subtle.AesGcmJce;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.time.Clock;
import java.time.Duration;
import java.util.Arrays;
import java.util.Base64;
import java.util.Objects;
import java.util.Optional;
import java.util.regex.Pattern;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * Opaque handles connectors give agents (ARCHITECTURE.md §3 {@code ExecContext.handles()}): a cursor of
 * {@code logs_tail}, a scan cursor of Redis. {@code base64url(header).base64url(nonce, ciphertext, tag)}: the payload
 * is encrypted with AES-256-GCM under a key of the {@code handles/v1} purpose, and the header {@code {"p": purpose,
 * "x": expiry}} is its associated data. The agent can carry one back, but can't read, forge or edit one, nor reuse it
 * for another purpose or after it expired: a cursor holds the values it pages by (the last row's key or order
 * values), which the answer may mask. Connectors put their own short prefix in front ({@code lc1.}); the header starts
 * with {@code eyJ}, which is how the masker's entropy check recognises the gateway's own handles.
 */
public final class SealedHandles implements ExecContext.HandleCodec {

  /** Handles live at most this long, whatever a connector asks. */
  public static final Duration MAX_TTL = Duration.ofDays(1);

  private static final Pattern PURPOSE = Pattern.compile("[a-z][a-z0-9.-]{0,47}");
  private static final byte[] KEY_LABEL = "gaterook.handle-seal.v1".getBytes(StandardCharsets.US_ASCII);
  private static final Base64.Encoder ENCODER = Base64.getUrlEncoder().withoutPadding();
  private static final Base64.Decoder DECODER = Base64.getUrlDecoder();

  private final HmacKeys keys;
  private final JsonMapper json;
  private final Clock clock;

  public SealedHandles(HmacKeys keys, JsonMapper json, Clock clock) {
    this.keys = Objects.requireNonNull(keys, "keys");
    this.json = Objects.requireNonNull(json, "json");
    this.clock = Objects.requireNonNull(clock, "clock");
  }

  @Override
  public String seal(String purpose, JsonNode payload, Duration ttl) {
    checkPurpose(purpose);
    Duration life = ttl == null || ttl.isNegative() || ttl.isZero() || ttl.compareTo(MAX_TTL) > 0 ? MAX_TTL : ttl;
    ObjectNode header = json.createObjectNode();
    header.put("p", purpose);
    header.put("x", clock.instant().plus(life).getEpochSecond());
    byte[] head = json.writeValueAsBytes(header);
    try {
      byte[] sealed = aead().encrypt(json.writeValueAsBytes(payload == null ? json.nullNode() : payload), head);
      return ENCODER.encodeToString(head) + "." + ENCODER.encodeToString(sealed);
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("AES-GCM is missing", e);
    }
  }

  @Override
  public Optional<JsonNode> open(String purpose, String handle) {
    checkPurpose(purpose);
    if (handle == null || handle.length() > 16_384) {
      return Optional.empty();
    }
    int dot = handle.indexOf('.');
    if (dot <= 0 || dot != handle.lastIndexOf('.')) {
      return Optional.empty();
    }
    try {
      byte[] head = DECODER.decode(handle.substring(0, dot));
      byte[] payload = aead().decrypt(DECODER.decode(handle.substring(dot + 1)), head);
      JsonNode header = json.readTree(head);
      if (!purpose.equals(header.path("p").asString(null))
          || header.path("x").asLong(0) < clock.instant().getEpochSecond()) {
        return Optional.empty();
      }
      return Optional.of(json.readTree(payload));
    } catch (GeneralSecurityException | IllegalArgumentException | JacksonException | IllegalStateException e) {
      // Not base64, not sealed under this key, or a locked core: to the agent every bad handle looks the same.
      return Optional.empty();
    }
  }

  /** HmacKeys hands out MACs, never keys: the AES key is the MAC of a fixed label, as the team seal derives its own. */
  private Aead aead() throws GeneralSecurityException {
    byte[] key = keys.mac(HmacKeys.Purpose.HANDLES, KEY_LABEL);
    try {
      return new AesGcmJce(key);
    } finally {
      Arrays.fill(key, (byte) 0);
    }
  }

  private static void checkPurpose(String purpose) {
    if (purpose == null || !PURPOSE.matcher(purpose).matches()) {
      throw new IllegalArgumentException("Invalid handle purpose: " + purpose);
    }
  }
}
