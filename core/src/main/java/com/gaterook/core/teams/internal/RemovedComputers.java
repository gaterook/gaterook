package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Clock;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * An admin's computer takes a member's computer that was removed from its account out of the organization's history
 * (docs/teams.md §11, {@code device.remove}), without asking: it only narrows, as completing an invitation the admin
 * confirmed only does what the admin decided. The Team Service names such computers to admins
 * ({@code removedDevices}, with the revocation that removed each) and tells them when one goes ({@code device.revoked});
 * this computer acts only on a revocation it verified itself ({@link RemovalEvidence}), for a computer the verified
 * history attests for that very member outside the root set. An admin's own computer leaves the root set by a
 * {@code root.change}, never here.
 */
@Component
public class RemovedComputers {

  private static final Logger log = LoggerFactory.getLogger(RemovedComputers.class);

  private final TeamAccounts accounts;
  private final OrgLogs logs;
  private final RemovalEvidence evidence;
  private final Clock clock;
  private final Set<String> running = ConcurrentHashMap.newKeySet();

  public RemovedComputers(TeamAccounts accounts, OrgLogs logs, RemovalEvidence evidence, TeamEvents events,
      Clock clock) {
    this.accounts = accounts;
    this.logs = logs;
    this.evidence = evidence;
    this.clock = clock;
    // A member removed a computer: the organizations this computer administers are looked at again.
    events.on("device.revoked", data -> soon());
    // And what was removed while this computer was away is taken out when it is back.
    events.onConnected(this::soon);
  }

  @EventListener
  void onTeamSessionChanged(TeamSessionChanged e) {
    if (e.kind() == TeamSessionChanged.Kind.SIGNED_IN) {
      soon();
    }
  }

  /** Looks, in the background, at every organization whose history names this computer as an admin's. */
  public void soon() {
    String here = here();
    if (here == null) {
      return;
    }
    for (OrgLogs.Followed f : logs.followed()) {
      if (f.trusted() && f.state().roots().containsKey(here) && running.add(f.org())) {
        Thread.ofVirtual().name("org-removed-computers").start(() -> {
          try {
            takeOut(f.org());
          } catch (RuntimeException e) {
            log.debug("The removed computers of {} weren't looked at: {}", f.org(), e.toString());
          } finally {
            running.remove(f.org());
          }
        });
      }
    }
  }

  /**
   * Takes out of {@code org}'s history every member's computer that the Team Service names as removed and whose
   * revocation verifies here.
   *
   * @return how many computers were taken out
   */
  public int takeOut(String org) {
    String here = here();
    OrgState s = logs.trusted(org).orElse(null);
    if (here == null || s == null || !s.roots().containsKey(here)) {
      return 0;
    }
    JsonNode served = accounts.call("GET", "/v1/orgs/" + org, null);
    int taken = 0;
    for (JsonNode r : served == null ? TeamsJson.MAPPER.createArrayNode() : served.path("removedDevices")) {
      String device = r.path("device").asString("");
      // What the history says now: another admin's computer may have taken it out a moment ago.
      OrgState now = logs.trusted(org).orElse(null);
      if (now == null || now.roots().containsKey(device)) {
        continue;
      }
      OrgState.Attested a = now.attested(device, clock.instant()).orElse(null);
      OrgState.Member member = a == null ? null : now.members().get(a.account());
      if (member == null) {
        continue;
      }
      if (evidence.removal(r.path("statement").asString(""), device, a.account(), a.key(), r.get("certificates"))
          .isEmpty()) {
        log.info("Computer {} of a member of {} isn't taken out: its removal doesn't verify here", device, org);
        continue;
      }
      ObjectNode fields = TeamsJson.object().put("device", device);
      fields.set("account", member.account().toJson());
      try {
        logs.append(org, OrgOperation.Op.DEVICE_REMOVE, fields);
        taken++;
        log.info("Computer {} of a member was taken out of {}: it was removed from its account", device, org);
      } catch (TeamServiceClient.Failure f) {
        // Another admin's computer took it out first, or the service holds it otherwise: the next look settles it.
        log.info("Computer {} wasn't taken out of {}: {}", device, org, f.code());
      }
    }
    return taken;
  }

  private String here() {
    try {
      return accounts.active() ? accounts.key().id() : null;
    } catch (RuntimeException e) {
      return null;
    }
  }
}
