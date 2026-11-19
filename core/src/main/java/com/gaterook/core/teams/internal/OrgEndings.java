package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.OrgState;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/**
 * What an organization's history ends on this home (docs/teams.md §9, §11). A verified entry that removes a member,
 * takes them out of a share's team, ends a host's role, takes the computer a grant is for out of the history
 * ({@code device.remove}: it was removed from its account), or deletes the team or the organization ends the grants
 * it concerns at once, as a revocation does: first this home stops honouring the grant ({@link GrantEnds}), then the
 * Team Service is told. A history that stopped verifying ends nothing, and serves nothing either.
 *
 * <p>The same question is asked by the host's gate for every call ({@link #standing}), so a grant whose recipient
 * left stops being served the moment this home verifies the entry, whether or not the ending ran yet.
 */
@Component
public class OrgEndings {

  private static final Logger log = LoggerFactory.getLogger(OrgEndings.class);

  /** How long a host serves a production share after the last checkpoint it verified, and any other share. */
  public static final Duration FRESH_PRODUCTION = Duration.ofHours(24);
  public static final Duration FRESH = Duration.ofDays(7);
  /** How long after a reading of the history a refusal for what it doesn't say needs no second reading. */
  private static final Duration REREAD = Duration.ofSeconds(5);

  /** Why a grant no longer stands by the organization's history; {@code null} when it does. */
  public enum Ended {
    ORG_DELETED("org-deleted"), MEMBER_REMOVED("member-removed"), DEVICE_REMOVED("computer-removed"),
    TEAM_DELETED("team-deleted"), TEAM_REMOVED("team-removed"), HOST_ENDED("host-ended");

    private final String code;

    Ended(String code) {
      this.code = code;
    }

    /** The reason as a revocation names it. */
    public String code() {
      return code;
    }
  }

  private final OrgLogs logs;
  private final ShareStore store;
  private final GrantEnds ends;
  private final Revocations revocations;
  private final ReceivedGrants received;
  private final TeamAccounts accounts;
  private final Clock clock;

  public OrgEndings(OrgLogs logs, ShareStore store, GrantEnds ends, Revocations revocations,
      ReceivedGrants received, TeamAccounts accounts, Clock clock) {
    this.logs = logs;
    this.store = store;
    this.ends = ends;
    this.revocations = revocations;
    this.received = received;
    this.accounts = accounts;
    this.clock = clock;
  }

  /**
   * Whether this home may serve under a share of {@code org} now: it trusts the organization's history, and
   * verified it up to a checkpoint the Team Service signed within the last 24 hours for a production share and
   * seven days otherwise. The checkpoint may have come from the service, or from a teammate's computer that showed
   * the same head in a handshake ({@link OrgLogs#meet}): either way the service signed it. Before an old log
   * refuses anybody it is read once more.
   */
  public boolean verified(String org, String env) {
    Duration within = "prod".equals(env) ? FRESH_PRODUCTION : FRESH;
    if (logs.fresh(org, within)) {
      return true;
    }
    if (logs.trusted(org).isEmpty()) {
      return false;
    }
    logs.refresh(org, REREAD);
    return logs.fresh(org, within);
  }

  /**
   * Whether a grant this home gave still stands by the organization's history: its recipient is a member, of the
   * share's team for a team's share, and for a copy still hosts the share's scope on the computer the copy is for.
   *
   * @return why it doesn't, or empty when it stands (or this home holds no history it trusts to say otherwise)
   */
  public Optional<Ended> standing(TeamShareEntity share, TeamGrantEntity grant) {
    Ended why = why(share, grant);
    if (why != null) {
      // Before a grant is refused for what the history doesn't say, the history is read once more: somebody who
      // was admitted a moment ago is in the log before this home heard of it.
      logs.refresh(share.orgId(), REREAD);
      why = why(share, grant);
    }
    return Optional.ofNullable(why);
  }

  private Ended why(TeamShareEntity share, TeamGrantEntity grant) {
    OrgState s = logs.trusted(share.orgId()).orElse(null);
    return s == null ? null : why(s, share.teamId(), grant.mode(), grant.counterpartAccount(),
        grant.counterpartDevice(), clock.instant());
  }

  public boolean mayServe(TeamShareEntity share) {
    return logs.trusted(share.orgId()).filter(s -> mayServe(s, share)).isPresent();
  }

  private boolean mayServe(OrgState state, TeamShareEntity share) {
    var owner = accounts.current().orElse(null);
    if (owner == null || state.deleted() || state.removed(owner.deviceId())
        || !owner.deviceId().equals(store.offeredBy(share))) return false;
    if (state.admin(owner.accountKey())) return true;
    return "remote".equals(share.mode()) && state.heldBy(owner.deviceId(), clock.instant())
        .filter(r -> r.serves(clock.instant()) && r.account().equals(owner.accountKey())
            && (r.team() == null || r.team().equals(share.teamId()))).isPresent();
  }

  private static Ended why(OrgState s, String team, String mode, String account, String device, Instant now) {
    if (s.deleted()) {
      return Ended.ORG_DELETED;
    }
    if (!s.member(account)) {
      return Ended.MEMBER_REMOVED;
    }
    if (device != null && s.removed(device)) {
      return Ended.DEVICE_REMOVED;
    }
    if (team != null && !s.teams().containsKey(team)) {
      return Ended.TEAM_DELETED;
    }
    if (team != null && s.teamRole(team, account) == null) {
      return Ended.TEAM_REMOVED;
    }
    if ("copy".equals(mode)) {
      OrgState.HostRole role = s.serving(account, now).orElse(null);
      if (role == null || !role.device().equals(device) || role.team() != null && !role.team().equals(team)) {
        return Ended.HOST_ENDED;
      }
    }
    return null;
  }

  /** A history moved: what its new entries end is ended here, on the host's side and on the recipient's. */
  @EventListener
  public void onOrgChanged(OrgLogs.Changed e) {
    if (e.after() == null) {
      return;
    }
    OrgState s = e.after();
    Instant now = clock.instant();
    for (TeamGrantEntity g : store.grants("source")) {
      if (!e.org().equals(g.orgId()) || !"live".equals(g.state())) {
        continue;
      }
      TeamShareEntity share = store.share(g.shareId()).orElse(null);
      if (share == null) {
        continue;
      }
      try {
        if (e.problem() != null) {
          // Nothing of this organization is served while its history can't be trusted; nothing is ended on it.
          ends.stop(share, g, "The organization's history stopped verifying on the computer that shares this");
          continue;
        }
        Ended why = why(s, share.teamId(), g.mode(), g.counterpartAccount(), g.counterpartDevice(), now);
        if (why == null && !mayServe(s, share)) {
          ends.stop(share, g, "This device is no longer allowed to serve the share");
          continue;
        }
        if (why != null) {
          log.info("Grant {} of share {} ended by the organization's history: {}", g.id(), share.id(), why.code());
          revocations.ending(share, g.id(), why.code(), () -> ends.end(share, g, sentence(why, share)));
        }
      } catch (RuntimeException ex) {
        log.warn("A grant the organization's history ended wasn't ended here: {}", ex.toString());
      }
    }
    if (e.problem() != null) {
      return;
    }
    String me = accounts.current().map(TeamAccounts.Account::accountKey).orElse(null);
    String device = accounts.current().map(TeamAccounts.Account::deviceId).orElse(null);
    if (me == null) {
      return;
    }
    for (TeamGrantEntity g : store.grants("recipient")) {
      if (!e.org().equals(g.orgId()) || !"live".equals(g.state())) {
        continue;
      }
      // What this home was given goes when its own person left, or its own role ended.
      Ended why = why(s, received.team(g), g.mode(), me, device, now);
      if (why != null) {
        try {
          received.end(g, why.code());
        } catch (RuntimeException ex) {
          log.warn("A grant this home held wasn't ended with its membership: {}", ex.toString());
        }
      }
    }
  }

  private static String sentence(Ended why, TeamShareEntity share) {
    String title = "“" + share.title() + "”";
    return switch (why) {
      case ORG_DELETED -> "The organization " + title + " was shared in was deleted";
      case MEMBER_REMOVED -> "The person " + title + " was shared with left the organization";
      case DEVICE_REMOVED -> "The computer " + title + " was shared with was removed from its account";
      case TEAM_DELETED -> "The team " + title + " was shared with was deleted";
      case TEAM_REMOVED -> "The person " + title + " was shared with left the team";
      case HOST_ENDED -> "The computer " + title + " was given to is no longer a host";
    };
  }
}
