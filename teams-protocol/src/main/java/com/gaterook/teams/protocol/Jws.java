package com.gaterook.teams.protocol;

import java.nio.charset.StandardCharsets;
import java.security.interfaces.ECPublicKey;
import java.util.Set;
import java.util.function.UnaryOperator;
import java.util.regex.Pattern;
import tools.jackson.databind.node.ObjectNode;

/**
 * The strict compact JWS profile of statements (docs/teams.md §11): ES256 only, a protected header with exactly {@code
 * alg}, {@code kid} and {@code typ}, nothing that names a key by URL or carries one ({@code jku}, {@code jwk}, {@code
 * x5u}, {@code x5c}) and no {@code crit}. The key always comes from the verifier's own pins, by {@code kid}.
 */
public final class Jws {

  private static final Set<String> HEADER = Set.of("alg", "kid", "typ");
  private static final Pattern TYP = Pattern.compile("gaterook-[a-z-]{2,40}\\+jws");

  /** A parsed, not yet verified, compact JWS. */
  public record Parsed(String kid, String typ, byte[] payload, String signingInput, byte[] signature) {}

  private Jws() {}

  public static String sign(DeviceKey key, String typ, byte[] payload) {
    return sign(key.id(), key::sign, typ, payload);
  }

  /**
   * Signs {@code payload} under {@code kid} with {@code signer}, which must make the 64-byte low-s ES256 signatures of
   * {@link EcKeys#sign}: for keys that aren't a device's, such as an organization's recovery key or the Team Service's
   * checkpoint key.
   */
  public static String sign(String kid, UnaryOperator<byte[]> signer, String typ, byte[] payload) {
    if (!TYP.matcher(typ).matches()) {
      throw new IllegalArgumentException("Not a statement type: " + typ);
    }
    if (kid == null || kid.isEmpty() || kid.length() > 64) {
      throw new IllegalArgumentException("A key id has 1 to 64 characters");
    }
    ObjectNode header = TeamsJson.object();
    header.put("alg", "ES256");
    header.put("kid", kid);
    header.put("typ", typ);
    String input = B64.encode(Jcs.bytes(header)) + "." + B64.encode(payload);
    return input + "." + B64.encode(signer.apply(input.getBytes(StandardCharsets.US_ASCII)));
  }

  /** Parses a compact JWS of at most {@code maxChars} characters under this profile. */
  public static Parsed parse(String jws, int maxChars) {
    if (jws == null || jws.isEmpty()) {
      throw new ProtocolException("malformed", "The statement is empty");
    }
    if (jws.length() > maxChars) {
      throw new ProtocolException("too-large", "The statement is too large");
    }
    int first = jws.indexOf('.');
    int second = first < 0 ? -1 : jws.indexOf('.', first + 1);
    if (first <= 0 || second <= first + 1 || second == jws.length() - 1 || jws.indexOf('.', second + 1) >= 0) {
      throw new ProtocolException("malformed", "The statement is not a compact JWS");
    }
    String headerPart = jws.substring(0, first);
    String payloadPart = jws.substring(first + 1, second);
    String signaturePart = jws.substring(second + 1);
    ObjectNode header = TeamsJson.parseCanonical(B64.decode(headerPart, 1024, "The statement header"), 1024,
        "The statement header");
    TeamsJson.onlyMembers(header, HEADER, "The statement header");
    if (!"ES256".equals(TeamsJson.text(header, "alg", 16, "The statement header"))) {
      throw new ProtocolException("unsupported", "The statement isn't signed with ES256");
    }
    String kid = TeamsJson.text(header, "kid", 64, "The statement header");
    String typ = TeamsJson.text(header, "typ", 64, "The statement header");
    if (!TYP.matcher(typ).matches()) {
      throw new ProtocolException("unsupported", "The statement has an unknown type");
    }
    byte[] payload = B64.decode(payloadPart, maxChars, "The statement payload");
    byte[] signature = B64.decodeExact(signaturePart, 64, "The statement signature");
    return new Parsed(kid, typ, payload, headerPart + "." + payloadPart, signature);
  }

  /** Verifies {@code parsed} with {@code key}; a {@link ProtocolException} when it doesn't hold. */
  public static void verify(Parsed parsed, ECPublicKey key) {
    if (!EcKeys.verify(key, parsed.signingInput().getBytes(StandardCharsets.US_ASCII), parsed.signature())) {
      throw new ProtocolException("bad-signature", "The statement's signature doesn't verify");
    }
  }
}
