package com.gaterook.core.teams.internal;

import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import java.time.Clock;
import java.time.Instant;
import java.util.Optional;
import java.util.concurrent.locks.LockSupport;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Component;

/**
 * Whether a teammate's grant lets a call run on this home right now (docs/teams.md §7, §9). One answer for every
 * place that asks: when a message arrives, when an approved call is about to run, and once more immediately before a
 * connector touches its resource, so that a call admitted a moment before the host revoked, paused, closed access or
 * signed out doesn't start afterwards.
 *
 * <p>The answer is read from several rows. It allows a call only when no change that takes access away was at work
 * while those rows were read ({@link GrantChanges}); otherwise it is read again.
 */
@Component
public class GrantGate {

  /** Why a grant lets nothing run. */
  public enum Refusal {
    HOST_SIGNED_OUT, GRANT_ENDED, WINDOW_CLOSED, SHARE_UNAVAILABLE, RECONFIRM_NEEDED,
    /** This home can't vouch for the organization's history right now: it forked, broke a rule, or is stale. */
    ORG_UNVERIFIED
  }

  /** A grant that may act, with its share and the endpoint as its teammate sees it. */
  public record Open(TeamGrantEntity grant, TeamShareEntity share, EndpointSnapshot endpoint,
      java.util.Map<String, tools.jackson.databind.JsonNode> policy) {}

  /** The gate's answer: a refusal, or the grant with what a call under it needs. Exactly one of them is set. */
  public record Decision(Refusal refusal, Open open) {

    public boolean allowed() {
      return open != null;
    }
  }

  /** Attempts before telling the caller to retry a contended decision. */
  private static final int ATTEMPTS = 200;
  private static final long PAUSE_NANOS = 1_000_000;

  private final ShareStore store;
  private final TeamAccounts accounts;
  private final RestrictedEndpoints endpoints;
  private final GrantChanges changes;
  private final Reconfirmations reconfirmations;
  private final ObjectProvider<OrgEndings> orgEndings;
  private final OrgLogs logs;
  private final Clock clock;

  public GrantGate(ShareStore store, TeamAccounts accounts, RestrictedEndpoints endpoints, GrantChanges changes,
      Reconfirmations reconfirmations, ObjectProvider<OrgEndings> orgEndings, Clock clock, OrgLogs logs) {
    this.logs = logs;
    this.orgEndings = orgEndings;
    this.reconfirmations = reconfirmations;
    this.store = store;
    this.accounts = accounts;
    this.endpoints = endpoints;
    this.changes = changes;
    this.clock = clock;
  }

  /**
   * Whether a call under {@code grantId} may run now. {@code call}: a tool call, which an "ask me each time" share
   * lets through only while the host opened access; listing tools needs no open window.
   */
  public Decision decide(String grantId, boolean call) {
    if (changes.writingHere()) {
      // The thread that is ending something reads what it wrote; it doesn't wait for itself.
      return read(grantId, call);
    }
    for (int attempt = 0; attempt < ATTEMPTS; attempt++) {
      long mark = changes.mark();
      if (mark < 0) {
        LockSupport.parkNanos(PAUSE_NANOS);
        continue;
      }
      Decision d = read(grantId, call);
      // A refusal needs no confirmation: refusing a call that a change made possible meanwhile costs a retry.
      if (!d.allowed() || changes.mark() == mark) {
        return d;
      }
    }
    return refused(Refusal.SHARE_UNAVAILABLE);
  }

  /** Why a call under {@code grantId} may not run now, or empty when it may. */
  public Optional<Refusal> refusal(String grantId, boolean call) {
    return Optional.ofNullable(decide(grantId, call).refusal());
  }

  /** The grant with what a call under it needs, when it may act. */
  public Optional<Open> open(String grantId, boolean call) {
    return Optional.ofNullable(decide(grantId, call).open());
  }

  private Decision read(String grantId, boolean call) {
    if (!accounts.mayServe()) {
      return refused(Refusal.HOST_SIGNED_OUT);
    }
    Optional<TeamGrantEntity> grant = store.grant(grantId).filter(g -> "source".equals(g.role())
        && "remote".equals(g.mode()));
    TeamShareEntity share = grant.flatMap(g -> store.share(g.shareId())).orElse(null);
    if (grant.isEmpty() || share == null) {
      return refused(Refusal.GRANT_ENDED);
    }
    if (!store.usable(grant.get())) {
      // A paused share ends nothing: the teammate hears it is paused, and the grant stands for when it resumes. Only
      // a grant that ended, ran out or isn't this device's to serve is answered as ended, which ends it there too.
      Instant now = clock.instant();
      boolean paused = "paused".equals(share.state()) && "live".equals(grant.get().state())
          && now.isBefore(grant.get().expiresAt()) && now.isBefore(share.expiresAt());
      return refused(paused ? Refusal.SHARE_UNAVAILABLE : Refusal.GRANT_ENDED);
    }
    // Who is in the organization is what its history says, as this home verified it (docs/teams.md §7, §11): a
    // recipient the history no longer names is served nothing, and a history this home can't vouch for serves
    // nobody.
    OrgEndings orgs = orgEndings.getObject();
    if (orgs.standing(share, grant.get()).isPresent()) {
      return refused(Refusal.GRANT_ENDED);
    }
    if (!orgs.verified(share.orgId(), share.env())) {
      return refused(Refusal.ORG_UNVERIFIED);
    }
    var policy = logs.policy(share);
    if (policy.isEmpty()) return refused(Refusal.ORG_UNVERIFIED);
    if (!orgs.mayServe(share) || !OrgPolicies.permits(policy, share.mode(), share.env(), grant.get().external())) {
      return refused(Refusal.SHARE_UNAVAILABLE);
    }
    if (call && ("ask".equals(share.access()) || "ask".equals(policy.get("remote.access." + share.env()).asString())) && !windowOpen(grant.get())) {
      return refused(Refusal.WINDOW_CLOSED);
    }
    // A teammate whose identity provider hasn't vouched for them in a while is served nothing until it does again
    // (docs/teams.md §4): someone who left the company stops being served when their provider stops vouching.
    if (!reconfirmations.current(grant.get(), false)) {
      return refused(Refusal.RECONFIRM_NEEDED);
    }
    Optional<EndpointSnapshot> endpoint = endpoints.forShare(share);
    if (endpoint.isEmpty()) {
      return refused(Refusal.SHARE_UNAVAILABLE);
    }
    return new Decision(null, new Open(grant.get(), share, endpoint.get(), policy));
  }

  private static Decision refused(Refusal refusal) {
    return new Decision(refusal, null);
  }

  public boolean asks(TeamShareEntity share) {
    var policy = logs.policy(share);
    var access = policy.get("remote.access." + share.env());
    return "ask".equals(share.access()) || access == null || "ask".equals(access.asString());
  }

  /** Whether the host opened access for this grant of an "ask me each time" share, and it hasn't run out. */
  public boolean windowOpen(TeamGrantEntity g) {
    return g.windowOpen() && (g.windowUntil() == null || clock.instant().isBefore(g.windowUntil()));
  }
}
