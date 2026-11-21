package com.gaterook.core.teams;

import com.gaterook.core.teams.internal.InviteRoleStore;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamSessionChanged;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgState;
import java.time.Clock;
import java.time.Instant;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;

/**
 * Gives the roles admins named in invitations from this computer once their people join (docs/teams.md §6). The
 * admin confirmed the role with the invitation, in the prompt that named it, so this computer gives it without
 * asking again, as it signs the admission itself: a host role is designated to the computer the person joined from,
 * which they accept there; the admin role is a change to the admins, a proposal when more admins must sign. A role
 * waits while its invitation does, and goes when the invitation was withdrawn or ran out with nobody admitted, when
 * the person holds the role already, or when this computer no longer signs for an admin.
 */
@Service
public class InviteRoles {

  private static final Logger log = LoggerFactory.getLogger(InviteRoles.class);

  /** How often giving one role is tried, at the organization's next changes, before it is given up. */
  static final int TRIES = 3;

  private final InviteRoleStore store;
  private final Organizations orgs;
  private final Proxies proxies;
  private final OrgLogs logs;
  private final TeamAccounts accounts;
  private final Clock clock;
  private final Set<String> busy = ConcurrentHashMap.newKeySet();
  private final Set<String> again = ConcurrentHashMap.newKeySet();

  public InviteRoles(InviteRoleStore store, Organizations orgs, Proxies proxies, OrgLogs logs, TeamAccounts accounts,
      Clock clock) {
    this.store = store;
    this.orgs = orgs;
    this.proxies = proxies;
    this.logs = logs;
    this.accounts = accounts;
    this.clock = clock;
  }

  /** The history of an organization moved: somebody may have joined whose invitation named a role. */
  @EventListener
  public void onOrgChanged(OrgLogs.Changed e) {
    if (e.problem() == null && e.after() != null) {
      soon(e.org());
    }
  }

  /** At sign-in: whatever joined while this computer was away. */
  @EventListener
  void onTeamSessionChanged(TeamSessionChanged e) {
    if (e.kind() == TeamSessionChanged.Kind.SIGNED_IN) {
      store.all().stream().map(InviteRoleStore.Pending::org).distinct().forEach(this::soon);
    }
  }

  /**
   * Looks at {@code org} on a thread of its own; a look asked for while one runs makes that one look again, so a
   * change that arrives meanwhile is never passed over.
   */
  private void soon(String org) {
    if (org.isEmpty()) {
      return;
    }
    again.add(org);
    if (!busy.add(org)) {
      return;
    }
    Thread.ofVirtual().name("org-invite-roles").start(() -> {
      try {
        while (again.remove(org)) {
          try {
            give(org);
          } catch (RuntimeException e) {
            log.debug("The roles of invitations to {} weren't looked at: {}", org, e.toString());
          }
        }
      } finally {
        busy.remove(org);
        if (again.contains(org)) {
          soon(org);
        }
      }
    });
  }

  /**
   * Gives the roles that wait in {@code org} to the people who joined.
   *
   * @return how many roles were given (a proposal that waits for more admins counts)
   */
  public int give(String org) {
    List<InviteRoleStore.Pending> pending = store.of(org);
    if (pending.isEmpty()) {
      return 0;
    }
    Optional<OrgState> trusted = logs.trusted(org);
    if (trusted.isEmpty()) {
      return 0;
    }
    OrgState s = trusted.get();
    Instant now = clock.instant();
    Set<String> done = new HashSet<>();
    Set<String> failed = new HashSet<>();
    String device = deviceId();
    boolean signs = device != null && s.roots().containsKey(device);
    int given = 0;
    Map<String, OrgOperation.Parsed> admissions = null;
    for (InviteRoleStore.Pending p : pending) {
      boolean open = s.invitations().containsKey(p.invite()) && p.until().isAfter(now);
      OrgState.Member m = s.members().values().stream().filter(x -> x.address().equals(p.address())).findFirst()
          .orElse(null);
      if (!signs || (m == null && !open)) {
        // Nobody to give it, or nothing left to give it with: the invitation was withdrawn, replaced or ran out.
        done.add(p.invite());
        continue;
      }
      if (m == null || open) {
        continue;
      }
      if (!"invite".equals(m.how())) {
        done.add(p.invite());
        continue;
      }
      // One address can be invited again while this computer is offline. Only the original admission and
      // the specific computer it named carry the pre-authorized role.
      if (admissions == null) {
        admissions = new HashMap<>();
        for (var entry : logs.entries(org)) {
          var operation = OrgOperation.parse(entry.op().getFirst()).op();
          if (operation.op() == OrgOperation.Op.MEMBER_ADD) admissions.put(operation.id(), operation);
        }
      }
      var admission = admissions.get(m.by());
      if (admission == null) continue;
      if (!p.invite().equals(admission.text("invite"))
          || !m.device().equals(admission.get("device").path("id").asString())
          || p.team() != null && s.teamRole(p.team(), m.account().key()) == null) {
        done.add(p.invite());
        continue;
      }
      String key = m.account().key();
      if ("admin".equals(p.role()) ? s.admin(key) : holds(s, key, p.team())) {
        done.add(p.invite());
        continue;
      }
      if (com.gaterook.teams.protocol.EmailIdentity.PROVIDER.equals(m.account().provider())
          && ("host".equals(p.role()) || s.company())) {
        // Somebody only GateRook's emailed code vouches for is never a host, nor a company's admin: the role an
        // invitation named before that rule is given up, and they stay a client.
        log.info("{} joined {} with an emailed code; the {} role their invitation named isn't given", p.address(),
            org, p.role());
        done.add(p.invite());
        continue;
      }
      try {
        String member = Organizations.memberId(key);
        if ("admin".equals(p.role())) {
          orgs.setRole(org, member, "admin", s.head());
        } else {
          proxies.designate(org, member, List.of("relay", "serve"), p.team(), null, m.device(), s.head());
        }
        log.info("{} joined {} and was given the {} role their invitation named", p.address(), org, p.role());
        done.add(p.invite());
        given++;
      } catch (RuntimeException e) {
        log.info("The {} role of {} in {} wasn't given yet: {}", p.role(), p.address(), org, e.getMessage());
        failed.add(p.invite());
      }
    }
    store.settle(org, done, failed, TRIES);
    return given;
  }

  /** Whether the account is an admin, or holds or was offered a host role for {@code team} (or for everything). */
  private static boolean holds(OrgState s, String account, String team) {
    if (s.admin(account)) {
      return true;
    }
    OrgState.HostRole role = s.hosts().get(account);
    return role != null && (role.team() == null || role.team().equals(team));
  }

  private String deviceId() {
    try {
      return accounts.current().isPresent() ? accounts.key().id() : null;
    } catch (RuntimeException e) {
      return null;
    }
  }
}
