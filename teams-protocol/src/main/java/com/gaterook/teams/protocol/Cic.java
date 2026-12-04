package com.gaterook.teams.protocol;

import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Instant;
import java.util.Arrays;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Client instance claims (docs/teams.md §4): what an identity provider's ID token commits to through its {@code nonce}.
 * The nonce is the base64url SHA-256 of the canonical cic, so the provider signs the device key without knowing it.
 */
public final class Cic {

  private static final Set<String> MEMBERS = Set.of("v", "typ", "purpose", "device", "ctx", "iat", "rnd");

  /** What a device certificate is for. */
  public enum Purpose {
    ENROLL("enroll"),
    ACCEPT("accept"),
    RECONFIRM("reconfirm");

    private final String wire;

    Purpose(String wire) {
      this.wire = wire;
    }

    public String wire() {
      return wire;
    }

    static Purpose fromWire(String wire) {
      return Arrays.stream(values()).filter(p -> p.wire.equals(wire)).findFirst()
          .orElseThrow(() -> new ProtocolException("unsupported", "Unknown certificate purpose"));
    }
  }

  /** A parsed cic. */
  public record Parsed(Purpose purpose, ECPublicKey device, String ctx, Instant issuedAt) {}

  private Cic() {}

  /** A new cic for {@code device}, with 32 fresh random bytes. {@code ctx} binds it to a challenge or a request. */
  public static ObjectNode create(Purpose purpose, ECPublicKey device, String ctx, Instant now, SecureRandom random) {
    if (ctx == null || ctx.isEmpty() || ctx.length() > 128) {
      throw new IllegalArgumentException("A cic needs a context of 1 to 128 characters");
    }
    byte[] rnd = new byte[32];
    random.nextBytes(rnd);
    ObjectNode cic = TeamsJson.object();
    cic.put("v", 1);
    cic.put("typ", "gaterook.cic");
    cic.put("purpose", purpose.wire());
    cic.set("device", EcKeys.jwk(device));
    cic.put("ctx", ctx);
    cic.put("iat", now.getEpochSecond());
    cic.put("rnd", B64.encode(rnd));
    return cic;
  }

  /** The {@code nonce} an authorization request carries for this cic. */
  public static String nonce(JsonNode cic) {
    return B64.encode(Hashes.sha256(Jcs.bytes(cic)));
  }

  /** Reads a cic strictly. */
  public static Parsed parse(JsonNode cic) {
    TeamsJson.onlyMembers(cic, MEMBERS, "The client instance claims");
    if (TeamsJson.integer(cic, "v", "The client instance claims") != 1
        || !"gaterook.cic".equals(TeamsJson.text(cic, "typ", 32, "The client instance claims"))) {
      throw new ProtocolException("unsupported", "The client instance claims have an unknown version");
    }
    Purpose purpose = Purpose.fromWire(TeamsJson.text(cic, "purpose", 16, "The client instance claims"));
    ECPublicKey device = EcKeys.fromJwk(cic.get("device"));
    String ctx = TeamsJson.text(cic, "ctx", 128, "The client instance claims");
    long iat = TeamsJson.integer(cic, "iat", "The client instance claims");
    if (iat <= 0) {
      throw new ProtocolException("malformed", "The client instance claims have no issue time");
    }
    B64.decodeExact(TeamsJson.text(cic, "rnd", 64, "The client instance claims"), 32, "The cic's random value");
    return new Parsed(purpose, device, ctx, Instant.ofEpochSecond(iat));
  }
}
