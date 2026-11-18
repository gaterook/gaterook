package com.gaterook.core.teams.internal;

import com.gaterook.core.endpoints.EndpointRemovalParticipant;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import java.util.ArrayList;
import java.util.List;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * What deleting an endpoint means for what was shared from it (docs/teams.md §9): its shares end in the deleting
 * transaction, as if the host had revoked them, and keep a row that says their endpoint is gone. Without this the
 * database would clear the row's endpoint behind its MAC, and the share would neither verify nor end.
 */
@Component
public class SharedEndpointRemoval implements EndpointRemovalParticipant {

  private final ShareStore store;
  private final GrantEnds ends;
  private final Revocations revocations;

  public SharedEndpointRemoval(ShareStore store, GrantEnds ends, Revocations revocations) {
    this.store = store;
    this.ends = ends;
    this.revocations = revocations;
  }

  /** An endpoint this home shares with teammates takes no tools a teammate shared: a share is never passed on. */
  @Override
  public java.util.Optional<String> joinRefusal(String endpointId, String slug, String connectionType) {
    if (!com.gaterook.core.connectors.PeerEndpoints.is(connectionType)) {
      return java.util.Optional.empty();
    }
    java.time.Instant now = java.time.Instant.now();
    return store.sharesOfEndpoint(endpointId).stream().filter(s -> !"revoked".equals(s.state())
        && now.isBefore(s.expiresAt())).findFirst().map(s -> slug + " is shared with teammates (“" + s.title()
            + "”), and tools a teammate shared with you can't be shared onwards. Revoke that share first, or add "
            + "them to another endpoint.");
  }

  @Override
  public Removal onEndpointRemoving(String endpointId, String slug, String reason) {
    List<TeamShareEntity> ended = new ArrayList<>();
    int rejected = 0;
    List<String> notes = new ArrayList<>();
    for (TeamShareEntity share : store.sharesOfEndpoint(endpointId)) {
      boolean wasShared = !"revoked".equals(share.state());
      rejected += ends.end(share, "Endpoint " + slug + " was deleted");
      TeamShareEntity row = store.share(share.id()).orElse(share);
      row.endpointGone();
      store.save(row);
      if (wasShared) {
        ended.add(row);
        notes.add("“" + row.title() + "” is no longer shared with your team.");
      }
    }
    if (!ended.isEmpty()) {
      Runnable tell = () -> ended.forEach(s -> revocations.tell(s, null, "endpoint-deleted"));
      if (TransactionSynchronizationManager.isSynchronizationActive()) {
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
          @Override
          public void afterCommit() {
            Thread.ofVirtual().name("team-revocations").start(tell);
          }
        });
      } else {
        Thread.ofVirtual().name("team-revocations").start(tell);
      }
    }
    return new Removal(List.of(), rejected, notes);
  }
}
