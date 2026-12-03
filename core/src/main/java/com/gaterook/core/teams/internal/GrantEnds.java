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
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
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
  private final GrantChanges changes;
  private final TransactionTemplate writeTx;
  private final Clock clock;

  public GrantEnds(ShareStore store, PeerSessions sessions, PeerIngress ingress, RestrictedEndpoints endpoints,
      EndpointSnapshotService snapshots, ObjectProvider<EndpointRemovalParticipant> participants,
      ApplicationEventPublisher publisher, TeamAccounts accounts, GrantChanges changes,
      PlatformTransactionManager transactions, Clock clock) {
    this.store = store;
    this.sessions = sessions;
    this.ingress = ingress;
    this.endpoints = endpoints;
    this.snapshots = snapshots;
    this.participants = participants;
    this.publisher = publisher;
    this.accounts = accounts;
    this.changes = changes;
    this.writeTx = new TransactionTemplate(transactions);
    this.clock = clock;
  }

  /** How long the sessions of an ending grant answer what they work on before they close. */
  private static final java.time.Duration ANSWERING = java.time.Duration.ofSeconds(5);

  /** A teammate as the reason they read names them: the address their identity provider vouched for. */
  private static String label(TeamGrantEntity g) {
    return g.counterpartEmail() != null && !g.counterpartEmail().isBlank() ? g.counterpartEmail()
        : g.counterpartName() != null && !g.counterpartName().isBlank() ? g.counterpartName() : "a teammate";
  }

  /** Ends one grant of {@code share}; returns how many waiting approvals were rejected. */
  public int end(TeamShareEntity share, TeamGrantEntity grant, String reason) {
    return end(share, grant, reason, null);
  }

  /**
   * {@link #end(TeamShareEntity, TeamGrantEntity, String)} that keeps why it ended on the grant's row, as a code
   * ({@code source-revoked}), or nothing for {@code null}.
   */
  public int end(TeamShareEntity share, TeamGrantEntity grant, String reason, String code) {
    String slug = share.endpointId() == null ? null : snapshots.get(share.endpointId()).map(EndpointSnapshot::slug)
        .orElse(null);
    String who = label(grant);
    Integer rejected = changes.narrowing(() -> writeTx.execute(tx -> {
      int n = 0;
      TeamGrantEntity g = store.grant(grant.id()).orElse(grant);
      if (!"revoked".equals(g.state())) {
        g.revoked(clock.instant().truncatedTo(ChronoUnit.SECONDS), code);
        store.save(g);
      }
      if (share.endpointId() != null) {
        for (EndpointRemovalParticipant p : participants.orderedStream().toList()) {
          n += p.onPrincipalStopped(share.endpointId(), slug == null ? "" : slug, grant.id(), who, reason)
              .rejectedApprovals();
        }
      }
      publisher.publishEvent(new PrincipalRevoked(Caller.Kind.TEAM_PEER, grant.id(), share.endpointId(), slug));
      return n;
    }));
    // What the ending rejected is answered before the sessions go: the teammate is told why it didn't run.
    afterCommit(() -> {
      sessions.closeAllAnswered(grant.id(), "“" + share.title() + "” is no longer shared with you", ANSWERING);
      ingress.forget(grant.id());
    });
    return rejected == null ? 0 : rejected;
  }

  /**
   * Runs {@code closing} once what was written is committed: at once, or, inside a caller's transaction (deleting
   * the shared endpoint), after it commits. A session closes over its link, which must not hold the one writer
   * connection, and a session closed before the ending is visible could come back in between.
   */
  private static void afterCommit(Runnable closing) {
    if (TransactionSynchronizationManager.isActualTransactionActive()
        && TransactionSynchronizationManager.isSynchronizationActive()) {
      TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override
        public void afterCommit() {
          try {
            closing.run();
          } catch (RuntimeException e) {
            log.warn("Sessions of an ended grant weren't closed: {}", e.toString());
          }
        }
      });
    } else {
      closing.run();
    }
  }

  /** Ends a whole share: no teammate is served under it any more. Returns how many waiting approvals ended. */
  public int end(TeamShareEntity share, String reason) {
    if (!"revoked".equals(share.state())) {
      share.state("revoked");
      changes.narrowing(() -> store.save(share));
    }
    endpoints.forget(share.id());
    int rejected = 0;
    for (TeamGrantEntity g : store.grantsOf(share.id())) {
      if ("source".equals(g.role())) {
        rejected += end(share, g, reason);
      }
    }
    return rejected;
  }

  /**
   * Rejects what the teammate of {@code grant} still waits to have approved, without ending the grant: the host
   * paused the share, closed access, or signed out, so those calls can't run now and a later approval must not
   * start them. Its sessions close too.
   */
  public int stop(TeamShareEntity share, TeamGrantEntity grant, String reason) {
    String slug = share.endpointId() == null ? null : snapshots.get(share.endpointId()).map(EndpointSnapshot::slug)
        .orElse(null);
    String who = label(grant);
    Integer rejected = share.endpointId() == null ? Integer.valueOf(0) : writeTx.execute(tx -> {
      int n = 0;
      for (EndpointRemovalParticipant p : participants.orderedStream().toList()) {
        n += p.onPrincipalStopped(share.endpointId(), slug == null ? "" : slug, grant.id(), who, reason)
            .rejectedApprovals();
      }
      return n;
    });
    afterCommit(() -> sessions.closeAllAnswered(grant.id(), reason, ANSWERING));
    return rejected == null ? 0 : rejected;
  }

  /** {@link #stop} for every live grant of every share this home offers. */
  private void stopAll(String reason) {
    List<TeamShareEntity> offered;
    try {
      offered = store.shares();
    } catch (RuntimeException e) {
      // The gate refuses every call of a host that isn't signed in; what waits is rejected when it is decided.
      log.warn("Waiting requests of teammates weren't rejected: {}", e.toString());
      return;
    }
    for (TeamShareEntity share : offered) {
      if ("revoked".equals(share.state())) {
        continue;
      }
      for (TeamGrantEntity grant : store.grantsOf(share.id())) {
        if ("source".equals(grant.role()) && "live".equals(grant.state())) {
          try {
            stop(share, grant, reason);
          } catch (RuntimeException e) {
            log.warn("Waiting requests of grant {} weren't rejected: {}", grant.id(), e.toString());
          }
        }
      }
    }
  }

  /**
   * After a sign-in: shares offered under another device key than the one this home has now are void (another
   * account signed in, or the key was removed), so they end here.
   */
  @EventListener
  public void onTeamSessionChanged(TeamSessionChanged e) {
    if (e.kind() != TeamSessionChanged.Kind.SIGNED_IN) {
      // Signed out, or the Team Service ended the session: nothing a teammate asked for runs until the host is
      // back, so what waits for approval is rejected now instead of running at a later approval.
      stopAll(e.kind() == TeamSessionChanged.Kind.SIGNED_OUT ? "The host signed out of GateRook Teams"
          : "The host's GateRook Teams session ended");
      return;
    }
    String device;
    try {
      device = accounts.key().id();
    } catch (RuntimeException ex) {
      log.warn("Shares of an earlier sign-in weren't ended: {}", ex.toString());
      return;
    }
    // Each share by itself: one that can't be ended (it stays unusable either way, see ShareStore.usable) doesn't
    // keep the others.
    List<TeamShareEntity> foreign;
    try {
      foreign = store.foreignShares(device);
    } catch (RuntimeException ex) {
      log.warn("Shares of an earlier sign-in weren't ended: {}", ex.toString());
      return;
    }
    for (TeamShareEntity s : foreign) {
      try {
        log.info("Share {} was offered by another device key of this home; it ends", s.id());
        end(s, "The host signed in with another account");
      } catch (RuntimeException ex) {
        log.warn("Share {} of an earlier sign-in wasn't ended: {}", s.id(), ex.toString());
      }
    }
  }
}
