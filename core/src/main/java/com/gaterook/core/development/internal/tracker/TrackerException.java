package com.gaterook.core.development.internal.tracker;

/**
 * A tracker, or the way to it, said no. The message is for the person: what happened and what to do. It never holds a
 * token, a header or the body of a request; text the tracker wrote is masked and cut before it gets here.
 */
public final class TrackerException extends RuntimeException {

  private static final long serialVersionUID = 1L;

  public enum Kind {
    /** The sign-in or the token was refused, or the tracker asked for a sign-in page. */
    REJECTED,
    /** The issue, project or repository isn't there (or isn't visible to this token). */
    NOT_FOUND,
    /** The tracker refused what was sent (a field, a state), or answered with something unreadable. */
    INVALID,
    /** No answer: the network, a timeout, the tracker's own failure. */
    UNAVAILABLE,
    /** The tracker's rate limit. */
    LIMITED,
    /** The address answers with a redirect GateRook doesn't follow. */
    MOVED,
    /** GateRook's address guard refused the host (private, loopback, metadata, GateRook itself). */
    BLOCKED,
    /** A change was sent and no answer came: it may have been applied. */
    UNCERTAIN
  }

  private final Kind kind;

  public TrackerException(Kind kind, String message) {
    super(message);
    this.kind = kind;
  }

  public Kind kind() {
    return kind;
  }
}
