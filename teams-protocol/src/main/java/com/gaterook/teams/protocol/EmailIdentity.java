package com.gaterook.teams.protocol;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.time.Instant;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Email identities (docs/teams.md §3): what the Team Service signs when somebody typed the code it mailed to their
 * address on the computer that asked for it. It travels in a device certificate like an identity provider's ID token,
 * as a compact JWS whose {@code nonce} commits to the device key through the cic, so the rest of a certificate is
 * checked exactly as Google's or Microsoft's.
 *
 * <p>The token is signed with ES256 by the service's email-identity key, which every build pins by its RFC 7638
 * thumbprint: the key comes from the verifier's pins ({@link Keys}), never from the token or a key set the token
 * names. Both parts are canonical JSON with exactly the members below, so a token has one spelling.
 *
 * <p>Such an identity vouches for one address at a public mail domain no other sign-in vouches for ({@link
 * MailDomains#emailCode}). Its account key is derived from the address ({@link #accountKey}), so every verifier
 * recomputes it and one address is one account. It names no organization: the person is external everywhere.
 */
public final class EmailIdentity {

  /** The provider id of email identities, and the prefix of their account keys. */
  public static final String PROVIDER = "email";

  /** The audience of every email identity the Team Service signs: GateRook. */
  public static final String AUDIENCE = "gaterook";

  /** The {@code typ} of an email identity token. */
  public static final String TYP = "gaterook-email-identity+jwt";

  /** How long a token is offered for, from its {@code iat}: it is good for one certificate made right away. */
  public static final Duration LIFETIME = Duration.ofMinutes(10);

  /** Largest token accepted. */
  public static final int MAX_CHARS = 2048;

  private static final Set<String> HEADER = Set.of("alg", "kid", "typ");
  private static final Set<String> CLAIMS = Set.of("iss", "aud", "sub", "email", "email_verified", "nonce", "iat",
      "exp");
  private static final byte[] SUBJECT_LABEL = "gaterook-email-account/1".getBytes(StandardCharsets.US_ASCII);

  /** The email-identity keys this verifier pins, by key id (the RFC 7638 thumbprint). */
  @FunctionalInterface
  public interface Keys {
    /** The pinned key with {@code kid}, or {@code null} when this verifier pins none by that id. */
    ECPublicKey key(String kid);
  }

  private EmailIdentity() {}

  /**
   * The subject of the identity of {@code address}, an address in its canonical form ({@link Addresses#normalize}):
   * the base64url SHA-256 of a fixed label, a zero byte and the address, 43 characters.
   */
  public static String subject(String address) {
    if (!Addresses.isCanonical(address)) {
      throw new IllegalArgumentException("An email identity is of an address in its canonical form");
    }
    ByteArrayOutputStream input = new ByteArrayOutputStream();
    input.writeBytes(SUBJECT_LABEL);
    input.write(0);
    input.writeBytes(address.getBytes(StandardCharsets.US_ASCII));
    return B64.encode(Hashes.sha256(input.toByteArray()));
  }

  /** The account key of the email identity of {@code address}: {@code email:} and its {@link #subject}. */
  public static String accountKey(String address) {
    return PROVIDER + ":" + subject(address);
  }

  /** Whether {@code address}, in its canonical form, is one an email code may vouch for. */
  public static boolean offeredFor(String address) {
    return Addresses.isCanonical(address)
        && MailDomains.emailCode(address.substring(address.indexOf('@') + 1));
  }

  /**
   * Signs the identity of {@code address} for the device whose cic gave {@code nonce}: the Team Service's side, once
   * the code it mailed came back from that device.
   *
   * @param key      the email-identity key; its id is the thumbprint of its public key
   * @param issuer   the issuer every verifier expects, the Team Service's
   * @param audience the audience every verifier expects
   */
  public static String sign(OrgSigner key, String issuer, String audience, String address, String nonce,
      Instant issuedAt) {
    if (!offeredFor(address)) {
      throw new IllegalArgumentException("An email code doesn't vouch for addresses at this domain");
    }
    if (nonce == null || nonce.isEmpty() || nonce.length() > 64) {
      throw new IllegalArgumentException("An email identity names the nonce of one device's claims");
    }
    if (!EcKeys.thumbprint(key.publicKey()).equals(key.id())) {
      throw new IllegalArgumentException("The key's id is not its thumbprint");
    }
    ObjectNode header = TeamsJson.object();
    header.put("alg", "ES256");
    header.put("kid", key.id());
    header.put("typ", TYP);
    ObjectNode claims = TeamsJson.object();
    claims.put("iss", issuer);
    claims.put("aud", audience);
    claims.put("sub", subject(address));
    claims.put("email", address);
    claims.put("email_verified", true);
    claims.put("nonce", nonce);
    claims.put("iat", issuedAt.getEpochSecond());
    claims.put("exp", issuedAt.plus(LIFETIME).getEpochSecond());
    String input = B64.encode(Jcs.bytes(header)) + "." + B64.encode(Jcs.bytes(claims));
    return input + "." + B64.encode(key.sign(input.getBytes(StandardCharsets.US_ASCII)));
  }

  /**
   * Verifies the signature of an email identity token with a pinned key: ES256 in its one spelling, a header of
   * exactly {@code alg}, {@code kid} and {@code typ}, both parts canonical JSON, and a key whose thumbprint is the
   * {@code kid}.
   */
  static void verifySignature(IdTokens.Parsed token, Keys keys) {
    if (token.raw().length() > MAX_CHARS) {
      throw new ProtocolException("too-large", "The email identity is too large");
    }
    if (!"ES256".equals(token.alg())) {
      throw new ProtocolException("unsupported", "The email identity isn't signed with ES256");
    }
    TeamsJson.onlyMembers(token.header(), HEADER, "The email identity's header");
    if (!TYP.equals(token.typ())) {
      throw new ProtocolException("wrong-type", "The token is not an email identity");
    }
    String[] parts = token.raw().split("\\.", -1);
    TeamsJson.parseCanonical(B64.decode(parts[0], 1024, "The email identity's header"), 1024,
        "The email identity's header");
    TeamsJson.parseCanonical(B64.decode(parts[1], MAX_CHARS, "The email identity's claims"), MAX_CHARS,
        "The email identity's claims");
    ECPublicKey key = keys == null ? null : keys.key(token.kid());
    if (key == null || !EcKeys.thumbprint(key).equals(token.kid())) {
      throw new ProtocolException("unknown-key", "This GateRook doesn't trust the key that signed this email "
          + "identity");
    }
    if (token.signature().length != 64 || !EcKeys.verify(key,
        token.signingInput().getBytes(StandardCharsets.US_ASCII), token.signature())) {
      throw new ProtocolException("bad-signature", "The email identity's signature doesn't verify");
    }
  }

  /**
   * The identity verified claims name: the issuer and audience this verifier expects, a canonical address at a domain
   * an email code vouches for, {@code email_verified} true, the subject of that address, and an issue time.
   */
  static VerifiedIdentity identity(ObjectNode claims, String issuer, String audience) {
    TeamsJson.onlyMembers(claims, CLAIMS, "The email identity");
    if (!issuer.equals(TeamsJson.text(claims, "iss", 200, "The email identity"))) {
      throw new ProtocolException("wrong-issuer", "The email identity comes from another issuer");
    }
    JsonNode aud = claims.get("aud");
    if (aud == null || !aud.isString() || !audience.equals(aud.stringValue())) {
      throw new ProtocolException("wrong-audience", "The email identity was not issued to GateRook");
    }
    String email = TeamsJson.text(claims, "email", 320, "The email identity");
    if (!Addresses.isCanonical(email)) {
      throw new ProtocolException("malformed", "The email identity's address is not in its canonical form");
    }
    if (!offeredFor(email)) {
      throw new ProtocolException("not-allowed", "An email code doesn't vouch for addresses at this domain");
    }
    JsonNode verified = claims.get("email_verified");
    if (verified == null || !verified.isBoolean() || !verified.booleanValue()) {
      throw new ProtocolException("malformed", "The email identity doesn't vouch for its address");
    }
    if (!subject(email).equals(TeamsJson.text(claims, "sub", 64, "The email identity"))) {
      throw new ProtocolException("malformed", "The email identity's subject is not its address's");
    }
    TeamsJson.text(claims, "nonce", 64, "The email identity");
    Instant issuedAt = IdentityProvider.Claims.issuedAt(claims);
    long exp = TeamsJson.integer(claims, "exp", "The email identity");
    if (exp <= issuedAt.getEpochSecond()) {
      throw new ProtocolException("malformed", "The email identity expires before it was issued");
    }
    return new VerifiedIdentity(PROVIDER, accountKey(email), null, email, true, null, null, false, issuedAt);
  }
}
