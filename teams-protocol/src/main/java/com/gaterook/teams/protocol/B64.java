package com.gaterook.teams.protocol;

import java.util.Base64;

/**
 * Unpadded base64url, the encoding of every binary value in the protocol. Decoding accepts only the canonical form of
 * a value (the one {@link #encode} writes), so a value has exactly one spelling.
 */
public final class B64 {

  private static final Base64.Encoder ENCODER = Base64.getUrlEncoder().withoutPadding();
  private static final Base64.Decoder DECODER = Base64.getUrlDecoder();

  private B64() {}

  public static String encode(byte[] bytes) {
    return ENCODER.encodeToString(bytes);
  }

  /** Decodes at most {@code maxBytes} bytes; anything else is a {@link ProtocolException}. */
  public static byte[] decode(String s, int maxBytes, String what) {
    if (s == null) {
      throw new ProtocolException("malformed", what + " is missing");
    }
    if (s.length() > (maxBytes * 4L + 2) / 3) {
      throw new ProtocolException("too-large", what + " is too long");
    }
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      boolean ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_';
      if (!ok) {
        throw new ProtocolException("malformed", what + " is not base64url");
      }
    }
    byte[] bytes;
    try {
      bytes = DECODER.decode(s);
    } catch (IllegalArgumentException e) {
      throw new ProtocolException("malformed", what + " is not base64url");
    }
    if (!encode(bytes).equals(s)) {
      throw new ProtocolException("malformed", what + " is not in canonical base64url");
    }
    return bytes;
  }

  /** Decodes exactly {@code length} bytes. */
  public static byte[] decodeExact(String s, int length, String what) {
    byte[] bytes = decode(s, length, what);
    if (bytes.length != length) {
      throw new ProtocolException("malformed", what + " has the wrong length");
    }
    return bytes;
  }
}
