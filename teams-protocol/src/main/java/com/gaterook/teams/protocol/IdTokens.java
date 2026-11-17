package com.gaterook.teams.protocol;

import java.math.BigInteger;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.Signature;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.RSAPublicKeySpec;
import java.util.HashMap;
import java.util.Map;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Identity providers' ID tokens: compact JWTs signed with RS256, the algorithm Google and Microsoft use. Parsing reads
 * the header and claims within bounds; verification takes the key from the provider's own published key set, which
 * the verifier fetches itself (never from the Team Service).
 */
public final class IdTokens {

  /** Largest ID token accepted. */
  public static final int MAX_CHARS = 8 * 1024;

  /** A parsed, not yet verified, ID token. */
  public record Parsed(String kid, ObjectNode claims, String signingInput, byte[] signature, String raw) {}

  /** The published signing keys of a provider, as the verifier fetched them. */
  @FunctionalInterface
  public interface KeySource {
    /** The RSA key with {@code kid} from the key set at {@code jwksUri}, or {@code null} when it isn't published. */
    RSAPublicKey key(URI jwksUri, String kid);
  }

  private IdTokens() {}

  public static Parsed parse(String token) {
    if (token == null || token.isEmpty() || token.length() > MAX_CHARS) {
      throw new ProtocolException("malformed", "The ID token is missing or too large");
    }
    String[] parts = token.split("\\.", -1);
    if (parts.length != 3 || parts[0].isEmpty() || parts[1].isEmpty() || parts[2].isEmpty()) {
      throw new ProtocolException("malformed", "The ID token is not a compact JWT");
    }
    ObjectNode header = TeamsJson.parseObject(B64.decode(parts[0], 2048, "The ID token header"), 2048,
        "The ID token header");
    if (!"RS256".equals(TeamsJson.text(header, "alg", 16, "The ID token header"))) {
      throw new ProtocolException("unsupported", "The ID token isn't signed with RS256");
    }
    String kid = TeamsJson.text(header, "kid", 128, "The ID token header");
    ObjectNode claims = TeamsJson.parseObject(B64.decode(parts[1], MAX_CHARS, "The ID token claims"), MAX_CHARS,
        "The ID token claims");
    byte[] signature = B64.decode(parts[2], 1024, "The ID token signature");
    return new Parsed(kid, claims, parts[0] + "." + parts[1], signature, token);
  }

  /** Verifies the RS256 signature with a key of at least 2048 bits. */
  public static void verify(Parsed token, RSAPublicKey key) {
    if (key == null || key.getModulus().bitLength() < 2048) {
      throw new ProtocolException("bad-signature", "The identity provider's key is missing or too short");
    }
    try {
      Signature s = Signature.getInstance("SHA256withRSA");
      s.initVerify(key);
      s.update(token.signingInput().getBytes(StandardCharsets.US_ASCII));
      if (!s.verify(token.signature())) {
        throw new ProtocolException("bad-signature", "The ID token's signature doesn't verify");
      }
    } catch (GeneralSecurityException e) {
      throw new ProtocolException("bad-signature", "The ID token's signature doesn't verify");
    }
  }

  /** Reads the RSA signing keys of a JWKS document: at most 32 keys, 2048 bits or more, by {@code kid}. */
  public static Map<String, RSAPublicKey> parseKeySet(byte[] jwks) {
    ObjectNode doc = TeamsJson.parseObject(jwks, 64 * 1024, "The identity provider's key set");
    JsonNode keys = doc.get("keys");
    if (keys == null || !keys.isArray() || keys.size() > 32) {
      throw new ProtocolException("malformed", "The identity provider's key set has no usable key list");
    }
    Map<String, RSAPublicKey> out = new HashMap<>();
    for (JsonNode k : keys) {
      if (!k.isObject() || !"RSA".equals(k.path("kty").asString(""))) {
        continue;
      }
      String use = k.path("use").asString("sig");
      String kid = k.path("kid").asString("");
      if (!"sig".equals(use) || kid.isEmpty() || kid.length() > 128) {
        continue;
      }
      try {
        BigInteger n = new BigInteger(1, B64.decode(k.path("n").asString(""), 1024, "A key's modulus"));
        BigInteger e = new BigInteger(1, B64.decode(k.path("e").asString(""), 8, "A key's exponent"));
        if (n.bitLength() < 2048 || e.compareTo(BigInteger.valueOf(3)) < 0 || !e.testBit(0)) {
          continue;
        }
        out.put(kid, (RSAPublicKey) KeyFactory.getInstance("RSA").generatePublic(new RSAPublicKeySpec(n, e)));
      } catch (ProtocolException | GeneralSecurityException ignored) {
        // A key that can't be read is not a key of this set.
      }
    }
    return out;
  }
}
