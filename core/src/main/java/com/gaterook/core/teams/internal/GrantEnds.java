package com.gaterook.core.teams.internal;

import com.gaterook.core.endpoints.EndpointRemovalParticipant;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.platform.Caller;
import com.gaterook.core.platform.PrincipalRevoked;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import java.time.Clock;
import java.time.temporal.ChronoUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * How a grant ends on the host (docs/teams.md §9), in this order: first this home stops honouring it, in one
 * transaction with the rejection of what its teammate still waits to have approved (as a revoked token's requests are
 * rejected); then its live sessions close. Telling the Team Service comes after and may fail: the host's own table is
 * what its peer ingress asks.
 */
@Component
public class GrantEnds {

  private static final Logger log = LoggerFactory.getLogger(GrantEnds.class);

  private final ShareStore store;
  private final PeerSessions sessions;
  private final PeerIngress ingress;
  private final RestrictedEndpoints endpoints;
  private final EndpointSnapshotService snapshots;
  private final ObjectProvider<EndpointRemovalParticipant> participants;
  private final ApplicationEventPublisher publisher;
  private final TeamAccounts accounts;
  private final TransactionTemplate writeTx;
  private final Clock clock;

  public GrantEnds(ShareStore store, PeerSessions sessions, PeerIngress ingress, RestrictedEndpoints endpoints,
      EndpointSnapshotService snapshots, ObjectProvider<EndpointRemovalParticipant> participants,
      ApplicationEventPublisher publisher, TeamAccounts accounts, PlatformTransactionManager transactions,
      Clock clock) {
    this.store = store;
    this.sessions = sessions;
    this.ingress = ingress;
    this.endpoints = endpoints;
    this.snapshots = snapshots;
    this.participants = participants;
    this.publisher = publisher;
    this.accounts = accounts;
    this.writeTx = new TransactionTemplate(transactions);
    this.clock = clock;
  }

  /** Ends one grant of {@code share}; returns how many waiting approvals were rejected. */
  public int end(TeamShareEntity share, TeamGrantEntity grant, String reason) {
    String slug = share.endpointId() == null ? null : snapshots.get(share.endpointId()).map(EndpointSnapshot::slug)
        .orElse(null);
    String who = grant.counterpartName() != null && !grant.counterpartName().isBlank() ? grant.counterpartName()
        : grant.counterpartEmail() == null ? "a teammate" : grant.counterpartEmail();
    Integer rejected = writeTx.execute(tx -> {
      int n = 0;
      TeamGrantEntity g = store.grant(grant.id()).orElse(grant);
      if (!"revoked".equals(g.state())) {
        g.revoked(clock.instant().truncatedTo(ChronoUnit.SECONDS));
        store.save(g);
      }
      if (share.endpointId() != null) {
        for (EndpointRemovalParticipant p : participants.orderedStream().toList()) {
          n += p.onPrincipalRevoked(share.endpointId(), slug == null ? "" : slug, grant.id(), who, reason)
              .rejectedApprovals();
        }
      }
      publisher.publishEvent(new PrincipalRevoked(Caller.Kind.TEAM_PEER, grant.id(), share.endpointId(), slug));
      return n;
    });
    sessions.closeAll(grant.id(), "“" + share.title() + "” is no longer shared with you");
    ingress.forget(grant.id());
    return rejected == null ? 0 : rejected;
  }

  /** Ends a whole share: no teammate is served under it any more. */
  public void end(TeamShareEntity share, String reason) {
    if (!"revoked".equals(share.state())) {
      share.state("revoked");
      store.save(share);
    }
    endpoints.forget(share.id());
    store.grantsOf(share.id()).stream().filter(g -> "source".equals(g.role()))
        .forEach(g -> end(share, g, reason));
  }

  /**
   * After a sign-in: shares offered under another device key than the one this home has now are void (another
   * account signed in, or the key was removed), so they end here.
   */
  @EventListener
  public void onTeamSessionChanged(TeamSessionChanged e) {
    if (e.kind() != TeamSessionChanged.Kind.SIGNED_IN) {
      return;
    }
    try {
      String device = accounts.key().id();
      for (TeamShareEntity s : store.foreignShares(device)) {
        log.info("Share {} was offered by another device key of this home; it ends", s.id());
        end(s, "The host signed in with another account");
      }
    } catch (RuntimeException ex) {
      log.warn("Shares of an earlier sign-in weren't ended: {}", ex.toString());
    }
  }
}
