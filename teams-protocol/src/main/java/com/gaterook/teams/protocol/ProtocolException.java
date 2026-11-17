package com.gaterook.teams.protocol;

/**
 * A check of the teams protocol failed. Every caller treats it the same way, by refusing what it was checking (fail
 * closed); the code says which check failed, for audit and tests, and the message is safe to show and log: it never
 * holds key material, a token or a payload.
 */
public final class ProtocolException extends RuntimeException {

  private static final long serialVersionUID = 1L;

  private final String code;

  public ProtocolException(String code, String message) {
    super(message);
    this.code = code;
  }

  /** A short, stable reason: {@code malformed}, {@code too-large}, {@code bad-signature}, {@code wrong-peer}, … */
  public String code() {
    return code;
  }
}
