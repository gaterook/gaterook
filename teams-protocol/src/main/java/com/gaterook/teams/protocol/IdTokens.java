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
 * Identity providers' ID tokens: compact JWTs signed with RS256, the algorithm Google and Microsoft use, and the email
 * identity tokens of the Team Service ({@link EmailIdentity}), signed with ES256 under a key every build pins. Parsing
 * reads the header and claims within bounds and leaves the algorithm to the provider that issued the token: an RS256
 * token's key comes from the provider's own published key set, which the verifier fetches itself (never from the Team
 * Service), and an email identity's from the build's pins.
 */
public final class IdTokens {

  /** Largest ID token accepted. */
  public static final int MAX_CHARS = 8 * 1024;

  /**
   * A parsed, not yet verified, ID token.
   *
   * @param alg {@code RS256} or {@code ES256}
   * @param typ the header's {@code typ}, or {@code null} when it has none
   */
  public record Parsed(String alg, String kid, String typ, ObjectNode header, ObjectNode claims, String signingInput,
      byte[] signature, String raw) {}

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
    String alg = TeamsJson.text(header, "alg", 16, "The ID token header");
    if (!"RS256".equals(alg) && !"ES256".equals(alg)) {
      throw new ProtocolException("unsupported", "The ID token isn't signed with RS256 or ES256");
    }
    String kid = TeamsJson.text(header, "kid", 128, "The ID token header");
    // Only an email identity's type is checked (EmailIdentity); a provider's own typ, whatever it is, is no refusal.
    JsonNode typNode = header.get("typ");
    String typ = typNode != null && typNode.isString() && typNode.stringValue().length() <= 64
        ? typNode.stringValue() : null;
    ObjectNode claims = TeamsJson.parseObject(B64.decode(parts[1], MAX_CHARS, "The ID token claims"), MAX_CHARS,
        "The ID token claims");
    byte[] signature = B64.decode(parts[2], 1024, "The ID token signature");
    return new Parsed(alg, kid, typ, header, claims, parts[0] + "." + parts[1], signature, token);
  }

  /**
   * Refuses a token that isn't signed with RS256, the algorithm of Google's and Microsoft's ID tokens: before a key is
   * looked up for it, so a token of another kind that names their issuer makes nobody fetch a key set.
   */
  public static void requireRs256(Parsed token) {
    if (!"RS256".equals(token.alg())) {
      throw new ProtocolException("unsupported", "The ID token isn't signed with RS256");
    }
  }

  /** Verifies the RS256 signature with a key of at least 2048 bits. */
  public static void verify(Parsed token, RSAPublicKey key) {
    requireRs256(token);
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
