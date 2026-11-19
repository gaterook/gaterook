package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.EcKeys;
import com.gaterook.teams.protocol.OrgState;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * Who hosts for a team or an organization (docs/teams.md §6): a member whose computer accepted an admin's designation
 * with the {@code serve} role. A copy is sealed, delivered and leased only for the device the organization's
 * history attests as the host of the share's scope: the computer an admin's designation names, with the key it
 * names, once that very computer accepted, and while the role holds. All of it is read from the history this home
 * verified ({@link OrgLogs}); nothing here is the Team Service's word.
 */
@Component
public class Hosts {

  private static final Logger log = LoggerFactory.getLogger(Hosts.class);

  /** Whether a device hosts a scope; {@code UNKNOWN} while this home holds no history it trusts. */
  public enum Verdict { HOST, NOT_HOST, UNKNOWN }

  private final OrgLogs logs;
  private final TeamAccounts accounts;
  private final TeamPins pins;
  private final Clock clock;
  private final AssignedAuthorities authorities;
  private final ShareStore store;

  public Hosts(OrgLogs logs, TeamAccounts accounts, TeamPins pins, Clock clock, AssignedAuthorities authorities, ShareStore store) {
    this.authorities = authorities;
    this.store = store;
    this.logs = logs;
    this.accounts = accounts;
    this.pins = pins;
    this.clock = clock;
  }

  /**
   * Whether the person of {@code accountKey} (the identity provider's key) hosts {@code team} of {@code org} (the
   * whole organization when {@code team} is {@code null}) from device {@code device}, whose key is {@code deviceKey}.
   * A designation for the whole organization covers each of its teams; one for a team covers that team only. With
   * {@code fresh} the history is read from the Team Service again first.
   */
  public Verdict verdict(String org, String team, String accountKey, String device, ECPublicKey deviceKey,
      boolean fresh) {
    if (org == null || accountKey == null || device == null || deviceKey == null) {
      return Verdict.NOT_HOST;
    }
    if (fresh && accounts.active() && logs.followed(org).isPresent()) {
      try {
        logs.sync(org);
      } catch (RuntimeException e) {
        log.debug("The history of {} wasn't read: {}", org, e.toString());
      }
    }
    Optional<OrgState> state = logs.trusted(org);
    if (state.isEmpty()) {
      return Verdict.UNKNOWN;
    }
    Optional<OrgState.HostRole> role = state.get().serving(accountKey, clock.instant());
    if (role.isEmpty() || !role.get().device().equals(device)
        || !EcKeys.thumbprint(role.get().key()).equals(EcKeys.thumbprint(deviceKey))) {
      return Verdict.NOT_HOST;
    }
    return role.get().team() == null || role.get().team().equals(team) ? Verdict.HOST : Verdict.NOT_HOST;
  }

  /** {@link #verdict} for the recipient of a copy grant this home is the source of, from its pin. */
  public Verdict ofGrant(com.gaterook.core.teams.internal.persistence.TeamGrantEntity grant, boolean fresh) {
    var assignment = ShareAssignments.grant(grant);
    if (assignment != null) {
      if (fresh) logs.refresh(grant.orgId(), java.time.Duration.ofSeconds(5));
      var state = logs.trusted(grant.orgId()).orElse(null);
      if (state == null) return Verdict.UNKNOWN;
      var approval = ShareAssignments.payload(grant.approvalJws());
      if (approval.path("terms").has("hostAuthority")) {
        return pins.key(grant.counterpartDevice()).isPresent() && store.share(grant.shareId()).flatMap(s -> authorities.sending(s, grant)).isPresent()
            ? Verdict.HOST : Verdict.NOT_HOST;
      }
      var who = approval.path("recipient");
      var member = state.members().get(grant.counterpartAccount());
      return member != null && !state.deleted() && state.attested(grant.counterpartDevice(), clock.instant())
          .filter(attested -> grant.counterpartAccount().equals(attested.account())).isPresent()
          && assignment.assigned(member.address(), "host") && AssignedAuthorities.hostAddress(state, assignment, member.address())
          && assignment.roster(state, accounts.current().map(TeamAccounts.Account::email).orElse(""), clock.instant()).containsKey(member.address())
          && grant.counterpartAccount().equals(who.path("account").asString(""))
          && grant.counterpartDevice().equals(who.path("device").asString(""))
          && pins.key(grant.counterpartDevice()).isPresent() ? Verdict.HOST : Verdict.NOT_HOST;
    }
    return pins.key(grant.counterpartDevice()).map(k -> verdict(grant.orgId(), CopyLeases.team(grant),
        grant.counterpartAccount(), grant.counterpartDevice(), k, fresh)).orElse(Verdict.NOT_HOST);
  }

  /**
   * Whether {@code accountKey} is an admin of {@code org} by the history this home trusts: only an admin gives a
   * copy, and a copy is leased, delivered and used only while its source is one (docs/teams.md §6). A history this
   * home doesn't trust vouches for nobody.
   */
  public boolean admin(String org, String accountKey) {
    return org != null && accountKey != null && logs.trusted(org).map(s -> s.admin(accountKey)).orElse(false);
  }

  /** {@link #admin} for the account signed in on this home. */
  public boolean adminHere(String org) {
    return accounts.current().filter(a -> logs.trusted(org).filter(s -> !s.deleted() && !s.removed(a.deviceId())
        && s.admin(a.accountKey())).isPresent()).isPresent();
  }

  /** Kept for callers that told this class to read again: the history is the one place it reads from now. */
  public void forget() {
    // Nothing is cached here.
  }
}
