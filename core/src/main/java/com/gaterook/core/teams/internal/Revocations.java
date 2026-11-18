package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.time.Clock;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.node.ObjectNode;

/**
 * Tells the Team Service about an ending this home already enforces (docs/teams.md §9): a signed revocation of a
 * share, or of one of its grants. It may fail: the host's own tables are what its peer ingress asks, and a recipient
 * that is offline learns of the ending at its next connection attempt.
 */
@Component
public class Revocations {

  private static final Logger log = LoggerFactory.getLogger(Revocations.class);

  private final TeamAccounts accounts;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();

  public Revocations(TeamAccounts accounts, Clock clock) {
    this.accounts = accounts;
    this.clock = clock;
  }

  /** Tells the service that {@code share} ended, or only its grant {@code grantId} when that isn't {@code null}. */
  public void tell(TeamShareEntity share, String grantId, String reason) {
    try {
      ObjectNode body = TeamsJson.object().put("share", share.id()).put("reason", reason);
      if (grantId != null) {
        body.putArray("grants").add(grantId);
      } else {
        // A revocation names its grants: one to a hundred ids, or all of the share's.
        body.put("grants", "all");
      }
      Statements.Statement revocation = Statements.sign(accounts.key(), Statements.Type.REVOCATION, share.orgId(),
          share.teamId(), body, clock.instant(), random);
      accounts.call("POST", "/v1/revocations", TeamsJson.object().put("revocation", revocation.jws()));
    } catch (RuntimeException e) {
      log.info("The Team Service wasn't told that share {} ended: {}", share.id(), e.getMessage());
    }
  }
}
