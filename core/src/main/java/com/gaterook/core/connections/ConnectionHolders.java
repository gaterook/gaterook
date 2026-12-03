package com.gaterook.core.connections;

import java.util.Optional;

/**
 * Something outside the connections module that holds connections as its own: a teammate's copy (docs/teams.md §8)
 * keeps the list of the connections it made under its own MAC, so a connection whose row was changed outside GateRook
 * (its copy's marker taken out, say) is still known as the copy's, and is never signed again as an ordinary one.
 */
public interface ConnectionHolders {

  /** Why connection {@code connectionId} is held, in words a person reads; empty when nothing holds it. */
  Optional<String> holder(String connectionId);
}
