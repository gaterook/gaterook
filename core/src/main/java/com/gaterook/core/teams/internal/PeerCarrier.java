package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import java.time.Duration;
import java.time.Instant;
import java.util.function.Supplier;

/**
 * What carries a peer session from this computer to the host of a grant it received (docs/teams.md §10): a rendezvous
 * at the Team Service and a data channel of the desktop app's transport renderer, or a pipe in tests. It moves
 * ciphertext only: the session's keys never leave the core.
 */
public interface PeerCarrier {

  enum PathPreference { AUTO, DIRECT, RELAY }

  /** Whether background catalog discovery can start a rendezvous. */
  default boolean ready() {
    return true;
  }

  /**
   * A channel to the host that is open.
   *
   * @param session    the rendezvous both sides were told about; GSP/1 binds it
   * @param localDtls  the DTLS fingerprint of this side of the channel, as SDP writes it
   * @param remoteDtls the fingerprint of the host's side as this side's DTLS stack saw it
   * @param renewBy    when the channel's path stops carrying anything: the end of the rendezvous' TURN credentials for
   *                   a path through a relay; {@code null} for a path that needs no relay
   * @param selectedPath the last selected ICE pair's type, retained independently of the closed channel
   */
  record Channel(String session, PeerLink link, String localDtls, String remoteDtls, Instant renewBy,
      Supplier<PathPreference> selectedPath) {

    /** The last selected pair, including migrations before the channel closed. AUTO means the path is unknown. */
    public PathPreference path() {
      return selectedPath.get();
    }

    public Channel(String session, PeerLink link, String localDtls, String remoteDtls, Instant renewBy) {
      this(session, link, localDtls, remoteDtls, renewBy,
          () -> renewBy == null ? PathPreference.DIRECT : PathPreference.RELAY);
    }

    /** A channel whose path needs no relay. */
    public Channel(String session, PeerLink link, String localDtls, String remoteDtls) {
      this(session, link, localDtls, remoteDtls, null);
    }
  }

  /**
   * Opens a channel to the host of {@code grant}, within {@code timeout}.
   *
   * @throws PeerUnavailable when the host can't be reached now, with the reason a person reads
   */
  Channel open(TeamGrantEntity grant, Duration timeout);

  /** A local ICE preference for this attempt. The signed transport policy always takes precedence. */
  default Channel open(TeamGrantEntity grant, Duration timeout, PathPreference preference) {
    return open(grant, timeout);
  }
}
