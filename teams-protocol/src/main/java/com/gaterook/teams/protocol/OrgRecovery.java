package com.gaterook.teams.protocol;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECPrivateKeySpec;
import java.util.Arrays;
import java.util.Locale;
import org.bouncycastle.asn1.x9.X9ECParameters;
import org.bouncycastle.crypto.ec.CustomNamedCurves;
import org.bouncycastle.math.ec.ECPoint;
import org.bouncycastle.math.ec.FixedPointCombMultiplier;
import tools.jackson.databind.node.ObjectNode;

/**
 * An organization's recovery code and the key it stands for (docs/teams.md §6). The code is 200 random bits written
 * as five groups of eight base32 characters. Earlier codes encode 128 bits and continue to derive the same keys.
 * The recovery key's P-256 private key is 48 bytes of HKDF-SHA256 output for the decoded bytes, with an empty salt and the info {@code
 * gaterook-org-recovery/1}, reduced modulo the group order; a result of zero is refused. Only the public key is
 * stored, in the root set, under the signer id {@code recovery:} followed by its RFC 7638 thumbprint.
 *
 * <p>Typing the code lets a computer sign root operations as the recovery signer. The derivation is fixed by test
 * vectors: changing it would leave every written-down code without a key.
 */
public final class OrgRecovery {

  /** The prefix of a recovery signer's id. */
  public static final String PREFIX = "recovery:";

  /** The random bytes a code stands for. */
  public static final int CODE_BYTES = 25;

  /** The characters of a code, without separators. */
  public static final int CODE_CHARS = 40;

  private static final byte[] INFO = "gaterook-org-recovery/1".getBytes(StandardCharsets.US_ASCII);
  private static final X9ECParameters P256 = CustomNamedCurves.getByName("secp256r1");

  private OrgRecovery() {}

  /** A new recovery code, as it is shown: five groups of eight characters. */
  public static String newCode(SecureRandom random) {
    byte[] bits = new byte[CODE_BYTES];
    while (true) {
      random.nextBytes(bits);
      if (scalar(bits).signum() != 0) {
        String code = format(Base32.encode(bits));
        Arrays.fill(bits, (byte) 0);
        return code;
      }
    }
  }

  /**
   * The code as GateRook writes it, from what a person typed: letters in either case, with spaces or dashes anywhere.
   * Anything that isn't a code (another length, a character outside the alphabet, a last character with bits beyond
   * the code's 128) is a {@link ProtocolException}.
   */
  public static String normalize(String typed) {
    return format(Base32.encode(bytes(typed)));
  }

  /** Whether {@code typed} is a recovery code. */
  public static boolean isCode(String typed) {
    try {
      bytes(typed);
      return true;
    } catch (ProtocolException e) {
      return false;
    }
  }

  /** The signer that the code stands for. */
  public static OrgSigner signer(String code) {
    byte[] bits = bytes(code);
    BigInteger d = scalar(bits);
    Arrays.fill(bits, (byte) 0);
    if (d.signum() == 0) {
      throw new ProtocolException("unsupported", "This recovery code has no key");
    }
    ECPublicKey publicKey = publicKey(d);
    PrivateKey privateKey;
    try {
      privateKey = KeyFactory.getInstance("EC").generatePrivate(new ECPrivateKeySpec(d, publicKey.getParams()));
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("The recovery key can't be made", e);
    }
    String id = signerId(publicKey);
    return new OrgSigner() {
      @Override
      public String id() {
        return id;
      }

      @Override
      public ECPublicKey publicKey() {
        return publicKey;
      }

      @Override
      public byte[] sign(byte[] data) {
        return EcKeys.sign(privateKey, data);
      }
    };
  }

  /** The public key of the code's recovery key, as the root set stores it. */
  public static ECPublicKey publicKey(String code) {
    byte[] bits = bytes(code);
    BigInteger d = scalar(bits);
    Arrays.fill(bits, (byte) 0);
    if (d.signum() == 0) {
      throw new ProtocolException("unsupported", "This recovery code has no key");
    }
    return publicKey(d);
  }

  /** The signer id of a recovery key: {@code recovery:} and its thumbprint. */
  public static String signerId(ECPublicKey key) {
    return PREFIX + EcKeys.thumbprint(key);
  }

  /** Whether {@code id} names a recovery signer. */
  public static boolean isSignerId(String id) {
    return id != null && id.startsWith(PREFIX) && TeamsJson.isId(id.substring(PREFIX.length()))
        && id.length() == PREFIX.length() + 43;
  }

  /** The bytes of a code, after removing separators and case. */
  static byte[] bytes(String typed) {
    if (typed == null || typed.length() > 64) {
      throw new ProtocolException("malformed", "Not a recovery code");
    }
    StringBuilder s = new StringBuilder(CODE_CHARS);
    for (int i = 0; i < typed.length(); i++) {
      char c = typed.charAt(i);
      if (c == ' ' || c == '-') {
        continue;
      }
      s.append(c);
    }
    // Only ASCII letters change case here: a letter that merely maps to one of the alphabet's is no letter of it.
    byte[] bits = Base32.decode(OrgText.upperAscii(s.toString()), s.length() == 26 ? 16 : CODE_BYTES);
    if (bits == null) {
      throw new ProtocolException("malformed", "Not a recovery code");
    }
    return bits;
  }

  /** The private scalar of the decoded bytes: HKDF-SHA256 to 48 bytes, modulo the order of P-256. */
  static BigInteger scalar(byte[] bits) {
    byte[] okm = Hkdf.derive(new byte[0], bits, INFO, 48);
    BigInteger d = new BigInteger(1, okm).mod(P256.getN());
    Arrays.fill(okm, (byte) 0);
    return d;
  }

  private static ECPublicKey publicKey(BigInteger d) {
    ECPoint q = new FixedPointCombMultiplier().multiply(P256.getG(), d).normalize();
    ObjectNode jwk = TeamsJson.object();
    jwk.put("kty", "EC");
    jwk.put("crv", "P-256");
    jwk.put("x", B64.encode(fixed(q.getAffineXCoord().toBigInteger())));
    jwk.put("y", B64.encode(fixed(q.getAffineYCoord().toBigInteger())));
    return EcKeys.fromJwk(jwk);
  }

  private static byte[] fixed(BigInteger value) {
    byte[] raw = value.toByteArray();
    byte[] out = new byte[32];
    if (raw.length >= 32) {
      System.arraycopy(raw, raw.length - 32, out, 0, 32);
    } else {
      System.arraycopy(raw, 0, out, 32 - raw.length, raw.length);
    }
    return out;
  }

  private static String format(String chars) {
    int width = chars.length() == CODE_CHARS ? 8 : 5;
    StringBuilder out = new StringBuilder(chars.length() + chars.length() / width);
    for (int i = 0; i < chars.length(); i += width) {
      if (i > 0) {
        out.append(' ');
      }
      out.append(chars, i, Math.min(chars.length(), i + width));
    }
    return out.toString();
  }
}
