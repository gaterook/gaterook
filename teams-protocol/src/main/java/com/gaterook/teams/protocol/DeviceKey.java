package com.gaterook.teams.protocol;

import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.X509EncodedKeySpec;
import tools.jackson.databind.node.ObjectNode;

/**
 * The long-term signing key of one GateRook home (docs/teams.md §4). Its id is the RFC 7638 thumbprint of the public
 * key. The core keeps the encoded form as an encrypted secret under the master key; it never leaves the core, and
 * backups never carry it.
 */
public final class DeviceKey {

  private final PrivateKey privateKey;
  private final ECPublicKey publicKey;
  private final String id;

  private DeviceKey(PrivateKey privateKey, ECPublicKey publicKey) {
    if (!EcKeys.isP256(publicKey)) {
      throw new ProtocolException("unsupported", "A device key must be a P-256 key");
    }
    this.privateKey = privateKey;
    this.publicKey = publicKey;
    this.id = EcKeys.thumbprint(publicKey);
  }

  public static DeviceKey generate(SecureRandom random) {
    KeyPair pair = EcKeys.generate(random);
    return new DeviceKey(pair.getPrivate(), (ECPublicKey) pair.getPublic());
  }

  /** Restores a key from {@link #privateEncoded()} (PKCS#8) and {@link #publicEncoded()} (X.509). */
  public static DeviceKey restore(byte[] pkcs8, byte[] x509) {
    try {
      KeyFactory f = KeyFactory.getInstance("EC");
      PrivateKey priv = f.generatePrivate(new PKCS8EncodedKeySpec(pkcs8));
      ECPublicKey pub = (ECPublicKey) f.generatePublic(new X509EncodedKeySpec(x509));
      DeviceKey key = new DeviceKey(priv, pub);
      byte[] probe = "gaterook.device-key.check".getBytes(java.nio.charset.StandardCharsets.US_ASCII);
      if (!EcKeys.verify(pub, probe, EcKeys.sign(priv, probe))) {
        throw new ProtocolException("malformed", "The stored device key halves don't belong together");
      }
      return key;
    } catch (GeneralSecurityException | ClassCastException e) {
      throw new ProtocolException("malformed", "The stored device key can't be read");
    }
  }

  public String id() {
    return id;
  }

  public ECPublicKey publicKey() {
    return publicKey;
  }

  public ObjectNode publicJwk() {
    return EcKeys.jwk(publicKey);
  }

  public byte[] sign(byte[] data) {
    return EcKeys.sign(privateKey, data);
  }

  /** PKCS#8 encoding of the private key, for the core's encrypted storage only. */
  public byte[] privateEncoded() {
    return privateKey.getEncoded();
  }

  public byte[] publicEncoded() {
    return publicKey.getEncoded();
  }
}
