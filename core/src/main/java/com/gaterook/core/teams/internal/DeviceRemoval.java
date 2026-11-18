package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.time.Clock;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * What "Sign out and remove this computer" does while this home still has its device key (docs/teams.md §3, §9):
 * every share offered from here ends, with a signed revocation for the Team Service, and the service is told that
 * this computer is no device of the account any more. Once the key is deleted nothing here can sign either, and a
 * share left behind would keep inviting people nobody can approve.
 *
 * <p>Each step may fail without stopping the removal: the key goes in any case, and with it every share and grant of
 * this home stops working.
 */
@Component
public class DeviceRemoval {

  private static final Logger log = LoggerFactory.getLogger(DeviceRemoval.class);

  private final ShareStore store;
  private final GrantEnds ends;
  private final Revocations revocations;
  private final TeamAccounts accounts;
  private final ReceivedGrants received;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();

  public DeviceRemoval(ShareStore store, GrantEnds ends, Revocations revocations, TeamAccounts accounts,
      ReceivedGrants received, Clock clock) {
    this.store = store;
    this.ends = ends;
    this.revocations = revocations;
    this.accounts = accounts;
    this.received = received;
    this.clock = clock;
  }

  public void beforeTheKeyGoes() {
    boolean signedIn = accounts.active();
    // What this computer received was for the device that goes: a copy is wiped with its credentials (the source's
    // device hears of it by a receipt), a teammate's share leaves the endpoints.
    try {
      for (var g : store.grants("recipient")) {
        if ("live".equals(g.state())) {
          received.end(g, "this-device-removed");
        }
      }
    } catch (RuntimeException e) {
      log.warn("What this computer received wasn't ended before it was removed: {}", e.toString());
    }
    try {
      for (TeamShareEntity share : store.shares()) {
        if ("revoked".equals(share.state())) {
          continue;
        }
        try {
          ends.end(share, "The computer that shared this was removed from GateRook Teams");
          if (signedIn) {
            revocations.tell(share, null, "device-removed");
          }
        } catch (RuntimeException e) {
          log.warn("Share {} wasn't ended before this computer was removed: {}", share.id(), e.toString());
        }
      }
    } catch (RuntimeException e) {
      log.warn("Shares weren't ended before this computer was removed: {}", e.toString());
    }
    if (!signedIn) {
      return;
    }
    try {
      String device = accounts.key().id();
      // A statement belongs to an organization: one the account is a member of. An account in none has no
      // counterpart that would have to hear of the removal.
      String org = null;
      JsonNode orgs = accounts.call("GET", "/v1/orgs", null);
      if (orgs != null && orgs.isArray()) {
        for (JsonNode o : orgs) {
          String id = o.path("id").asString("");
          if (!o.path("role").isNull() && o.has("role") && TeamsJson.isId(id)) {
            org = id;
            break;
          }
        }
      }
      if (org == null) {
        return;
      }
      ObjectNode body = TeamsJson.object().put("device", device).put("reason", "device-removed");
      Statements.Statement statement = Statements.sign(accounts.key(), Statements.Type.DEVICE_REVOCATION, org, null,
          body, clock.instant(), random);
      accounts.call("POST", "/v1/me/devices/" + device + "/revocation",
          TeamsJson.object().put("statement", statement.jws()));
    } catch (RuntimeException e) {
      log.info("The Team Service wasn't told that this computer was removed: {}", e.getMessage());
    }
  }
}
