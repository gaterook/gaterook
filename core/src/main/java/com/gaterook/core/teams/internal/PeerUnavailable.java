package com.gaterook.core.teams.internal;

/**
 * A share's host can't be reached, or doesn't serve the share right now. {@link #code()} says why in a word
 * ({@code host-offline}, {@code no-transport}, {@code signed-out}, {@code grant-ended}, {@code not-served},
 * {@code confirm-identity}, {@code team-service}, {@code failed}); the message is for the person and their agent.
 */
public final class PeerUnavailable extends RuntimeException {

  private static final long serialVersionUID = 1L;
  private final String code;

  public PeerUnavailable(String code, String message) {
    super(message);
    this.code = code;
  }

  public PeerUnavailable(String code, String message, Throwable cause) {
    super(message, cause);
    this.code = code;
  }

  public String code() {
    return code;
  }
}
