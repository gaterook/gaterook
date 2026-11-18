package com.gaterook.teams.protocol;

import java.security.GeneralSecurityException;
import javax.crypto.KDF;
import javax.crypto.SecretKey;
import javax.crypto.spec.HKDFParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** HKDF-SHA256 (RFC 5869) through the JDK's key derivation API (JEP 510). */
public final class Hkdf {

  private Hkdf() {}

  public static byte[] extract(byte[] salt, byte[] ikm) {
    try {
      return KDF.getInstance("HKDF-SHA256")
          .deriveData(HKDFParameterSpec.ofExtract().addIKM(ikm).addSalt(salt).extractOnly());
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("HKDF-SHA256 is missing", e);
    }
  }

  /** Extract-then-expand in one step: the pseudorandom key never leaves the JDK's implementation. */
  public static byte[] derive(byte[] salt, byte[] ikm, byte[] info, int length) {
    try {
      return KDF.getInstance("HKDF-SHA256")
          .deriveData(HKDFParameterSpec.ofExtract().addIKM(ikm).addSalt(salt).thenExpand(info, length));
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("HKDF-SHA256 is missing", e);
    }
  }

  public static byte[] expand(byte[] prk, byte[] info, int length) {
    SecretKey key = new SecretKeySpec(prk, "HKDF-PRK");
    try {
      return KDF.getInstance("HKDF-SHA256").deriveData(HKDFParameterSpec.expandOnly(key, info, length));
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("HKDF-SHA256 is missing", e);
    }
  }
}
