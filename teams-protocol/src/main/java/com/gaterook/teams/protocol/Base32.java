package com.gaterook.teams.protocol;

/**
 * Base32 of RFC 4648 (§6) without padding, as organization ids (lowercase) and recovery codes (uppercase) write it.
 * Decoding accepts only the canonical form: the bits a last character carries beyond the input must be zero.
 */
final class Base32 {

  private static final String ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

  private Base32() {}

  /** The uppercase encoding of {@code bytes}, without padding. */
  static String encode(byte[] bytes) {
    StringBuilder out = new StringBuilder((bytes.length * 8 + 4) / 5);
    int buffer = 0;
    int bits = 0;
    for (byte b : bytes) {
      buffer = (buffer << 8) | (b & 0xFF);
      bits += 8;
      while (bits >= 5) {
        out.append(ALPHABET.charAt((buffer >> (bits - 5)) & 0x1F));
        bits -= 5;
      }
    }
    if (bits > 0) {
      out.append(ALPHABET.charAt((buffer << (5 - bits)) & 0x1F));
    }
    return out.toString();
  }

  /**
   * Decodes exactly {@code length} bytes from uppercase base32 without padding; {@code null} when {@code s} isn't
   * the canonical encoding of that many bytes.
   */
  static byte[] decode(String s, int length) {
    if (s == null || s.length() != (length * 8 + 4) / 5) {
      return null;
    }
    byte[] out = new byte[length];
    int buffer = 0;
    int bits = 0;
    int n = 0;
    for (int i = 0; i < s.length(); i++) {
      int v = ALPHABET.indexOf(s.charAt(i));
      if (v < 0) {
        return null;
      }
      buffer = (buffer << 5) | v;
      bits += 5;
      if (bits >= 8) {
        out[n++] = (byte) (buffer >> (bits - 8));
        bits -= 8;
      }
      buffer &= (1 << bits) - 1;
    }
    // The bits left over must be zero, so that one value has one spelling.
    if (n != length || buffer != 0) {
      return null;
    }
    return out;
  }
}
