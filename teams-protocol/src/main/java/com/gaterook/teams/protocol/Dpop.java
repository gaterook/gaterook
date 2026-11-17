package com.gaterook.teams.protocol;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.time.Instant;
import java.util.Locale;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * DPoP proofs (RFC 9449) of device keys, which bind every Team Service request to the device that enrolled (spec
 * §7.5). Unlike statements, a proof carries its public key in the header, as the RFC requires; the verifier compares
 * the key's thumbprint with the token's confirmation, never trusts it by itself.
 */
public final class Dpop {

  public static final String TYP = "dpop+jwt";

  /** How old a proof may be. */
  public static final Duration MAX_AGE = Duration.ofMinutes(5);

  /** How far in the verifier's future a proof's {@code iat} may lie. */
  public static final Duration MAX_FUTURE = Duration.ofMinutes(1);

  private static final Set<String> HEADER = Set.of("typ", "alg", "jwk");
  private static final Set<String> CLAIMS = Set.of("jti", "htm", "htu", "iat", "ath", "nonce");

  /** A verified proof. */
  public record Proof(String jkt, String jti, Instant issuedAt) {}

  private Dpop() {}

  /**
   * A proof for one request. {@code accessToken} is {@code null} on the token endpoint; {@code nonce} is the server's
   * when it asked for one.
   */
  public static String create(DeviceKey key, String method, URI uri, String accessToken, String nonce, Instant now,
      SecureRandom random) {
    ObjectNode header = TeamsJson.object();
    header.put("typ", TYP);
    header.put("alg", "ES256");
    header.set("jwk", key.publicJwk());
    ObjectNode claims = TeamsJson.object();
    byte[] jti = new byte[16];
    random.nextBytes(jti);
    claims.put("jti", B64.encode(jti));
    claims.put("htm", method.toUpperCase(Locale.ROOT));
    claims.put("htu", htu(uri));
    claims.put("iat", now.getEpochSecond());
    if (accessToken != null) {
      claims.put("ath", B64.encode(Hashes.sha256(accessToken.getBytes(StandardCharsets.US_ASCII))));
    }
    if (nonce != null) {
      claims.put("nonce", nonce);
    }
    String input = B64.encode(Jcs.bytes(header)) + "." + B64.encode(Jcs.bytes(claims));
    return input + "." + B64.encode(key.sign(input.getBytes(StandardCharsets.US_ASCII)));
  }

  /**
   * Verifies a proof for {@code method} and {@code uri}. {@code accessToken} must match {@code ath} when given;
   * {@code nonce} must match when the server requires one. The caller checks the returned {@code jti} for replay over
   * the whole acceptance window and compares {@code jkt} with the token's confirmation.
   */
  public static Proof verify(String proof, String method, URI uri, String accessToken, String nonce, Instant now) {
    if (proof == null || proof.isEmpty() || proof.length() > 4096) {
      throw new ProtocolException("malformed", "The DPoP proof is missing or too large");
    }
    String[] parts = proof.split("\\.", -1);
    if (parts.length != 3) {
      throw new ProtocolException("malformed", "The DPoP proof is not a compact JWS");
    }
    ObjectNode header = TeamsJson.parseCanonical(B64.decode(parts[0], 1024, "The DPoP header"), 1024,
        "The DPoP header");
    TeamsJson.onlyMembers(header, HEADER, "The DPoP header");
    if (!TYP.equals(TeamsJson.text(header, "typ", 16, "The DPoP header"))
        || !"ES256".equals(TeamsJson.text(header, "alg", 16, "The DPoP header"))) {
      throw new ProtocolException("unsupported", "The DPoP proof is not an ES256 dpop+jwt");
    }
    ECPublicKey key = EcKeys.fromJwk(header.get("jwk"));
    byte[] signature = B64.decodeExact(parts[2], 64, "The DPoP signature");
    if (!EcKeys.verify(key, (parts[0] + "." + parts[1]).getBytes(StandardCharsets.US_ASCII), signature)) {
      throw new ProtocolException("bad-signature", "The DPoP proof's signature doesn't verify");
    }
    ObjectNode claims = TeamsJson.parseCanonical(B64.decode(parts[1], 2048, "The DPoP claims"), 2048,
        "The DPoP claims");
    TeamsJson.onlyMembers(claims, CLAIMS, "The DPoP claims");
    String jti = TeamsJson.text(claims, "jti", 64, "The DPoP claims");
    if (!method.toUpperCase(Locale.ROOT).equals(TeamsJson.text(claims, "htm", 16, "The DPoP claims"))) {
      throw new ProtocolException("wrong-request", "The DPoP proof is for another method");
    }
    if (!htu(uri).equals(TeamsJson.text(claims, "htu", 2048, "The DPoP claims"))) {
      throw new ProtocolException("wrong-request", "The DPoP proof is for another URL");
    }
    long issued = TeamsJson.integer(claims, "iat", "The DPoP claims");
    if (issued <= 0) {
      throw new ProtocolException("malformed", "The DPoP proof has no issue time");
    }
    Instant iat = Instant.ofEpochSecond(issued);
    if (iat.isBefore(now.minus(MAX_AGE)) || iat.isAfter(now.plus(MAX_FUTURE))) {
      throw new ProtocolException("stale", "The DPoP proof is too old or from the future");
    }
    JsonNode ath = claims.get("ath");
    if (accessToken != null) {
      String expected = B64.encode(Hashes.sha256(accessToken.getBytes(StandardCharsets.US_ASCII)));
      if (ath == null || !ath.isString() || !Hashes.same(expected.getBytes(StandardCharsets.US_ASCII),
          ath.stringValue().getBytes(StandardCharsets.US_ASCII))) {
        throw new ProtocolException("wrong-request", "The DPoP proof is for another access token");
      }
    }
    if (nonce != null && !nonce.equals(TeamsJson.optionalText(claims, "nonce", 256, "The DPoP claims"))) {
      throw new ProtocolException("use-dpop-nonce", "The DPoP proof lacks the server's current nonce");
    }
    return new Proof(EcKeys.thumbprint(key), jti, iat);
  }

  /** The {@code htu} of a URI: scheme, host, port and path, without query and fragment ({@code wss} as {@code https}). */
  public static String htu(URI uri) {
    if (uri == null || uri.getScheme() == null || uri.getHost() == null) {
      throw new ProtocolException("malformed", "The request URL has no scheme or host");
    }
    String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
    if ("wss".equals(scheme)) {
      scheme = "https";
    } else if ("ws".equals(scheme)) {
      scheme = "http";
    }
    String host = uri.getHost().toLowerCase(Locale.ROOT);
    int port = uri.getPort();
    boolean defaultPort = port == -1 || ("https".equals(scheme) && port == 443) || ("http".equals(scheme) && port == 80);
    String path = uri.getRawPath() == null || uri.getRawPath().isEmpty() ? "/" : uri.getRawPath();
    return scheme + "://" + host + (defaultPort ? "" : ":" + port) + path;
  }
}
