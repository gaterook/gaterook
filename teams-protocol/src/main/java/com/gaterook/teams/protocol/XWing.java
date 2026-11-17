package com.gaterook.teams.protocol;

import java.security.SecureRandom;
import java.util.Arrays;
import org.bouncycastle.crypto.AsymmetricCipherKeyPair;
import org.bouncycastle.crypto.SecretWithEncapsulation;
import org.bouncycastle.pqc.crypto.xwing.XWingKEMExtractor;
import org.bouncycastle.pqc.crypto.xwing.XWingKEMGenerator;
import org.bouncycastle.pqc.crypto.xwing.XWingKeyGenerationParameters;
import org.bouncycastle.pqc.crypto.xwing.XWingKeyPairGenerator;
import org.bouncycastle.pqc.crypto.xwing.XWingPrivateKeyParameters;
import org.bouncycastle.pqc.crypto.xwing.XWingPublicKeyParameters;

/**
 * X-Wing, the hybrid of X25519 and ML-KEM-768 (docs/teams.md §10), through BouncyCastle's lightweight API: no JCE
 * provider is registered. Private keys are 32-byte seeds and are cleared when closed. A ciphertext that was altered
 * decapsulates to an unrelated secret (ML-KEM's implicit rejection), so the AEAD built on it fails instead.
 */
public final class XWing {

  public static final int PUBLIC_KEY_BYTES = 1216;
  public static final int CIPHERTEXT_BYTES = 1120;
  public static final int SHARED_SECRET_BYTES = 32;

  /** An ephemeral key pair; use once, then {@link #close()}. */
  public static final class KeyPair implements AutoCloseable {

    private final byte[] seed;
    private final byte[] publicKey;
    private boolean closed;

    private KeyPair(byte[] seed, byte[] publicKey) {
      this.seed = seed;
      this.publicKey = publicKey;
    }

    public byte[] publicKey() {
      return publicKey.clone();
    }

    /** The shared secret of {@code ciphertext}; a {@link ProtocolException} for one of the wrong size. */
    public byte[] decapsulate(byte[] ciphertext) {
      if (closed) {
        throw new IllegalStateException("The key pair was already used and cleared");
      }
      if (ciphertext == null || ciphertext.length != CIPHERTEXT_BYTES) {
        throw new ProtocolException("malformed", "The key encapsulation has the wrong size");
      }
      return new XWingKEMExtractor(new XWingPrivateKeyParameters(seed)).extractSecret(ciphertext);
    }

    @Override
    public void close() {
      Arrays.fill(seed, (byte) 0);
      closed = true;
    }
  }

  /** A shared secret and the ciphertext that carries it to the key's holder. */
  public record Encapsulation(byte[] sharedSecret, byte[] ciphertext) {}

  private XWing() {}

  public static KeyPair generate(SecureRandom random) {
    XWingKeyPairGenerator g = new XWingKeyPairGenerator();
    g.init(new XWingKeyGenerationParameters(random));
    AsymmetricCipherKeyPair pair = g.generateKeyPair();
    byte[] seed = ((XWingPrivateKeyParameters) pair.getPrivate()).getSeed();
    byte[] pub = ((XWingPublicKeyParameters) pair.getPublic()).getEncoded();
    if (pub.length != PUBLIC_KEY_BYTES) {
      throw new IllegalStateException("Unexpected X-Wing public key size " + pub.length);
    }
    return new KeyPair(seed, pub);
  }

  public static Encapsulation encapsulate(byte[] publicKey, SecureRandom random) {
    if (publicKey == null || publicKey.length != PUBLIC_KEY_BYTES) {
      throw new ProtocolException("malformed", "The X-Wing public key has the wrong size");
    }
    XWingPublicKeyParameters key;
    try {
      key = new XWingPublicKeyParameters(publicKey);
    } catch (RuntimeException e) {
      throw new ProtocolException("malformed", "The X-Wing public key can't be read");
    }
    SecretWithEncapsulation s = new XWingKEMGenerator(random).generateEncapsulated(key);
    byte[] ct = s.getEncapsulation();
    if (ct.length != CIPHERTEXT_BYTES) {
      throw new IllegalStateException("Unexpected X-Wing ciphertext size " + ct.length);
    }
    return new Encapsulation(s.getSecret(), ct);
  }
}
