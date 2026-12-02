package com.gaterook.teams.protocol;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.AlgorithmParameters;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECFieldFp;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPublicKeySpec;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * P-256 keys of devices: generation, ES256 signatures in the 64-byte JOSE form, public keys as JWKs, and RFC 7638
 * thumbprints, which are device ids. A public key read from JSON must lie on the curve; the JDK alone doesn't check
 * that when it builds a key from coordinates.
 */
public final class EcKeys {

  private static final int COORDINATE_BYTES = 32;
  private static final Set<String> JWK_MEMBERS = Set.of("kty", "crv", "x", "y");
  private static final ECParameterSpec P256 = p256();

  private EcKeys() {}

  public static KeyPair generate(SecureRandom random) {
    try {
      KeyPairGenerator g = KeyPairGenerator.getInstance("EC");
      g.initialize(new ECGenParameterSpec("secp256r1"), random);
      return g.generateKeyPair();
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("P-256 keys can't be generated", e);
    }
  }

  /** The public key as a JWK with exactly {@code kty}, {@code crv}, {@code x} and {@code y}. */
  public static ObjectNode jwk(ECPublicKey key) {
    ObjectNode jwk = TeamsJson.object();
    jwk.put("kty", "EC");
    jwk.put("crv", "P-256");
    jwk.put("x", B64.encode(unsigned(key.getW().getAffineX())));
    jwk.put("y", B64.encode(unsigned(key.getW().getAffineY())));
    return jwk;
  }

  /** Reads a P-256 public JWK strictly: nothing but the four members, both coordinates on the curve. */
  public static ECPublicKey fromJwk(JsonNode jwk) {
    TeamsJson.onlyMembers(jwk, JWK_MEMBERS, "The device key");
    if (!"EC".equals(TeamsJson.text(jwk, "kty", 8, "The device key"))
        || !"P-256".equals(TeamsJson.text(jwk, "crv", 16, "The device key"))) {
      throw new ProtocolException("unsupported", "The device key is not a P-256 key");
    }
    BigInteger x = new BigInteger(1, B64.decodeExact(TeamsJson.text(jwk, "x", 64, "The device key"),
        COORDINATE_BYTES, "The device key's x"));
    BigInteger y = new BigInteger(1, B64.decodeExact(TeamsJson.text(jwk, "y", 64, "The device key"),
        COORDINATE_BYTES, "The device key's y"));
    if (!onCurve(x, y)) {
      throw new ProtocolException("malformed", "The device key is not a point on P-256");
    }
    try {
      return (ECPublicKey) KeyFactory.getInstance("EC").generatePublic(new ECPublicKeySpec(new ECPoint(x, y), P256));
    } catch (GeneralSecurityException e) {
      throw new ProtocolException("malformed", "The device key can't be read");
    }
  }

  /** The RFC 7638 thumbprint of the key, base64url: the device id. */
  public static String thumbprint(ECPublicKey key) {
    String members = "{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\"" + B64.encode(unsigned(key.getW().getAffineX()))
        + "\",\"y\":\"" + B64.encode(unsigned(key.getW().getAffineY())) + "\"}";
    return B64.encode(Hashes.sha256(members.getBytes(StandardCharsets.UTF_8)));
  }

  /**
   * An ES256 signature in the 64-byte form JWS uses (r and s, 32 bytes each), with s in the lower half of the curve's
   * order: of the two signatures every (r, s) stands for, only that one is accepted, so a signed object has one
   * spelling and its hash can name it.
   */
  public static byte[] sign(PrivateKey key, byte[] data) {
    try {
      Signature s = Signature.getInstance("SHA256withECDSAinP1363Format");
      s.initSign(key);
      s.update(data);
      byte[] signature = s.sign();
      BigInteger order = P256.getOrder();
      BigInteger value = new BigInteger(1, signature, COORDINATE_BYTES, COORDINATE_BYTES);
      if (value.compareTo(order.shiftRight(1)) > 0) {
        System.arraycopy(unsigned(order.subtract(value)), 0, signature, COORDINATE_BYTES, COORDINATE_BYTES);
      }
      return signature;
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("The device key can't sign", e);
    }
  }

  /**
   * Whether {@code signature} is a valid ES256 signature of {@code data} by {@code key}, in the one spelling
   * {@link #sign} writes (s in the lower half of the order).
   */
  public static boolean verify(ECPublicKey key, byte[] data, byte[] signature) {
    if (key == null || signature == null || signature.length != 2 * COORDINATE_BYTES) {
      return false;
    }
    if (new BigInteger(1, signature, COORDINATE_BYTES, COORDINATE_BYTES).compareTo(P256.getOrder().shiftRight(1))
        > 0) {
      return false;
    }
    try {
      Signature s = Signature.getInstance("SHA256withECDSAinP1363Format");
      s.initVerify(key);
      s.update(data);
      return s.verify(signature);
    } catch (GeneralSecurityException | IllegalArgumentException e) {
      return false;
    }
  }

  /** Whether {@code key} uses the P-256 curve. */
  public static boolean isP256(ECPublicKey key) {
    ECParameterSpec p = key.getParams();
    return p.getCurve().equals(P256.getCurve()) && p.getGenerator().equals(P256.getGenerator())
        && p.getOrder().equals(P256.getOrder());
  }

  static boolean onCurve(BigInteger x, BigInteger y) {
    BigInteger p = ((ECFieldFp) P256.getCurve().getField()).getP();
    if (x.signum() < 0 || y.signum() < 0 || x.compareTo(p) >= 0 || y.compareTo(p) >= 0) {
      return false;
    }
    BigInteger left = y.multiply(y).mod(p);
    BigInteger right = x.multiply(x).multiply(x).add(P256.getCurve().getA().multiply(x)).add(P256.getCurve().getB())
        .mod(p);
    return left.equals(right);
  }

  private static byte[] unsigned(BigInteger value) {
    byte[] raw = value.toByteArray();
    if (raw.length == COORDINATE_BYTES) {
      return raw;
    }
    byte[] out = new byte[COORDINATE_BYTES];
    if (raw.length > COORDINATE_BYTES) {
      System.arraycopy(raw, raw.length - COORDINATE_BYTES, out, 0, COORDINATE_BYTES);
    } else {
      System.arraycopy(raw, 0, out, COORDINATE_BYTES - raw.length, raw.length);
    }
    return out;
  }

  private static ECParameterSpec p256() {
    try {
      AlgorithmParameters params = AlgorithmParameters.getInstance("EC");
      params.init(new ECGenParameterSpec("secp256r1"));
      return params.getParameterSpec(ECParameterSpec.class);
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("P-256 is missing", e);
    }
  }
}
