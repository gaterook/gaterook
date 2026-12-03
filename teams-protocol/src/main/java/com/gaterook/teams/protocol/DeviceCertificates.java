package com.gaterook.teams.protocol;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.interfaces.ECPublicKey;
import java.security.interfaces.RSAPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Device certificates (docs/teams.md §4): an identity provider's ID token whose nonce commits to a cic, plus the
 * device's own signature over both. A peer verifies one with the provider's published keys, which it fetches itself, so
 * the Team Service can't bind a key of its choosing to a person.
 */
public final class DeviceCertificates {

  private static final Set<String> MEMBERS = Set.of("idToken", "cic", "sig");
  private static final byte[] LABEL = "gaterook.device-certificate.v1".getBytes(StandardCharsets.US_ASCII);

  /** How far apart the token's {@code iat} and the cic's may be for {@code accept} and {@code reconfirm}. */
  public static final Duration SAME_MOMENT = Duration.ofMinutes(10);

  /** How far a token's {@code iat} may lie in the verifier's future. */
  public static final Duration CLOCK_SKEW = Duration.ofMinutes(5);

  /** A certificate as it travels. */
  public record Certificate(String idToken, ObjectNode cic, byte[] signature) {

    public ObjectNode toJson() {
      ObjectNode json = TeamsJson.object();
      json.put("idToken", idToken);
      json.set("cic", cic.deepCopy());
      json.put("sig", B64.encode(signature));
      return json;
    }

    public static Certificate fromJson(JsonNode json) {
      TeamsJson.onlyMembers(json, MEMBERS, "The device certificate");
      JsonNode cic = json.get("cic");
      if (cic == null || !cic.isObject()) {
        throw new ProtocolException("malformed", "The device certificate has no client instance claims");
      }
      if (Jcs.bytes(cic).length > 2048) {
        throw new ProtocolException("too-large", "The client instance claims are too large");
      }
      return new Certificate(TeamsJson.text(json, "idToken", IdTokens.MAX_CHARS, "The device certificate"),
          (ObjectNode) cic, B64.decodeExact(TeamsJson.text(json, "sig", 128, "The device certificate"), 64,
              "The device certificate's signature"));
    }

    /** The certificate's hash, which statements name (base64url SHA-256 of its canonical JSON). */
    public String hash() {
      return B64.encode(Hashes.sha256(Jcs.bytes(toJson())));
    }
  }

  /** A certificate whose every check passed. */
  public record Verified(VerifiedIdentity identity, String deviceId, ECPublicKey deviceKey, Cic.Purpose purpose,
      String ctx, Instant cicIssuedAt, String hash) {}

  /**
   * What a verifier requires of a certificate besides its signatures. A certificate made to accept a request or to
   * reconfirm an account is only good for that request and for a while, so both name a context and an age; a
   * counterpart reading another device's reconfirmation checks its age only ({@link #reconfirmed}).
   */
  public record Expectation(Cic.Purpose purpose, String ctx, Duration maxAge) {

    public Expectation {
      if (purpose == null) {
        throw new IllegalArgumentException("An expectation names a purpose");
      }
      boolean reconfirmedByAge = purpose == Cic.Purpose.RECONFIRM && ctx == null && maxAge != null;
      if (purpose != Cic.Purpose.ENROLL && !reconfirmedByAge && (ctx == null || ctx.isEmpty() || maxAge == null)) {
        throw new IllegalArgumentException("An " + purpose.wire() + " certificate is checked against its context "
            + "and age");
      }
    }

    /** An enrollment certificate, whatever its context and age: it proves a binding, not a moment. */
    public static Expectation of(Cic.Purpose purpose) {
      return new Expectation(purpose, null, null);
    }

    /**
     * Another device's reconfirmation, as its counterpart reads it: the context is a challenge of the Team Service's
     * that only that device and the service saw, so it is the age that counts, at most {@code maxAge}.
     */
    public static Expectation reconfirmed(Duration maxAge) {
      return new Expectation(Cic.Purpose.RECONFIRM, null, maxAge);
    }
  }

  private DeviceCertificates() {}

  /** Signs {@code idToken} and {@code cic} with the device key the cic names. */
  public static Certificate create(DeviceKey key, String idToken, ObjectNode cic) {
    Cic.Parsed parsed = Cic.parse(cic);
    if (!EcKeys.thumbprint(parsed.device()).equals(key.id())) {
      throw new IllegalArgumentException("The cic names another device key");
    }
    return new Certificate(idToken, cic.deepCopy(), key.sign(signingInput(idToken, cic)));
  }

  /**
   * Verifies a certificate (docs/teams.md §4): the cic, the provider's issuer and audience rules, the token's signature
   * with the provider's own keys (an email identity's with a key this build pins), the nonce, the device's signature,
   * and for {@code accept} and {@code reconfirm} the freshness rules. The token's {@code exp} is deliberately ignored:
   * a certificate proves a binding at {@code iat}, it is not a session.
   */
  public static Verified verify(Certificate cert, List<IdentityProvider> providers, IdTokens.KeySource keys,
      Expectation expected, Clock clock) {
    Cic.Parsed cic = Cic.parse(cert.cic());
    if (cic.purpose() != expected.purpose()) {
      throw new ProtocolException("wrong-type", "The device certificate is for another purpose");
    }
    if (expected.ctx() != null && !expected.ctx().equals(cic.ctx())) {
      throw new ProtocolException("wrong-context", "The device certificate was made for another request");
    }
    IdTokens.Parsed token = IdTokens.parse(cert.idToken());
    String iss = TeamsJson.text(token.claims(), "iss", 200, "The ID token");
    IdentityProvider provider = providers.stream().filter(p -> p.issues(iss, token.claims())).findFirst()
        .orElseThrow(() -> new ProtocolException("wrong-issuer", "The ID token comes from an unknown issuer"));
    if (provider instanceof IdentityProvider.Email email) {
      email.verifySignature(token);
    } else {
      IdTokens.requireRs256(token);
      RSAPublicKey key = keys.key(provider.keySet(iss, token.claims()), token.kid());
      if (key == null) {
        throw new ProtocolException("unknown-key",
            "The identity provider no longer publishes the key that signed this certificate");
      }
      IdTokens.verify(token, key);
    }
    VerifiedIdentity identity = provider.identity(token.claims());
    String nonce = TeamsJson.text(token.claims(), "nonce", 128, "The ID token");
    if (!Hashes.same(nonce.getBytes(StandardCharsets.US_ASCII),
        Cic.nonce(cert.cic()).getBytes(StandardCharsets.US_ASCII))) {
      throw new ProtocolException("bad-nonce", "The ID token doesn't commit to this device key");
    }
    if (!EcKeys.verify(cic.device(), signingInput(cert.idToken(), cert.cic()), cert.signature())) {
      throw new ProtocolException("bad-signature", "The device didn't sign this certificate");
    }
    Instant now = clock.instant();
    if (identity.issuedAt().isAfter(now.plus(CLOCK_SKEW))) {
      throw new ProtocolException("stale", "The ID token was issued in the future");
    }
    if (cic.purpose() != Cic.Purpose.ENROLL
        && Duration.between(identity.issuedAt(), cic.issuedAt()).abs().compareTo(SAME_MOMENT) > 0) {
      throw new ProtocolException("stale", "The ID token and the device's claims were not made together");
    }
    if (expected.maxAge() != null && identity.issuedAt().isBefore(now.minus(expected.maxAge()))) {
      throw new ProtocolException("stale", "The device certificate is too old for this use");
    }
    return new Verified(identity, EcKeys.thumbprint(cic.device()), cic.device(), cic.purpose(), cic.ctx(),
        cic.issuedAt(), cert.hash());
  }

  static byte[] signingInput(String idToken, JsonNode cic) {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    out.writeBytes(LABEL);
    out.write(0);
    out.writeBytes(Hashes.sha256(idToken));
    out.writeBytes(Hashes.sha256(Jcs.bytes(cic)));
    return out.toByteArray();
  }
}
