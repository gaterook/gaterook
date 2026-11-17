package com.gaterook.core.teams.internal;

/**
 * The team sign-in of this home changed. Sessions with teammates and relayed sessions end on every kind but
 * {@link Kind#SIGNED_IN}; after {@link Kind#SIGNED_IN}, what was shared under another device key is void.
 */
public record TeamSessionChanged(Kind kind) {

  public enum Kind {
    /** A person signed in; the device key may be a new one. */
    SIGNED_IN,
    /** The person signed out here. */
    SIGNED_OUT,
    /** The Team Service ended the session: the device was revoked, removed, or signed out elsewhere. */
    ENDED
  }
}
