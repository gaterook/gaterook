package com.gaterook.teams.protocol;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/** SHA-256 over byte sequences, and constant-time comparison. */
public final class Hashes {

  private Hashes() {}

  public static byte[] sha256(byte[]... parts) {
    MessageDigest md = digest();
    for (byte[] part : parts) {
      md.update(part);
    }
    return md.digest();
  }

  public static byte[] sha256(String ascii) {
    return sha256(ascii.getBytes(StandardCharsets.US_ASCII));
  }

  /** Constant-time equality of two byte arrays. */
  public static boolean same(byte[] a, byte[] b) {
    return a != null && b != null && MessageDigest.isEqual(a, b);
  }

  private static MessageDigest digest() {
    try {
      return MessageDigest.getInstance("SHA-256");
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-256 is missing", e);
    }
  }
}
