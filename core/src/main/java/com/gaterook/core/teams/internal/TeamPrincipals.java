package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.Caller;
import com.gaterook.core.platform.PrincipalStatus;
import org.springframework.stereotype.Component;

/**
 * Whether a teammate's grant may still act (docs/teams.md §7, §9): what the approval executor asks once more before
 * it runs an approved call of a {@code TEAM_PEER} principal. A grant that was revoked, expired or paused, whose share
 * ended, or whose row doesn't verify, counts as revoked: the person's approval of a teammate's call holds only while
 * the teammate still has access.
 */
@Component
public class TeamPrincipals implements PrincipalStatus {

  private final ShareStore store;

  public TeamPrincipals(ShareStore store) {
    this.store = store;
  }

  @Override
  public boolean supports(Caller.Kind kind) {
    return kind == Caller.Kind.TEAM_PEER;
  }

  @Override
  public boolean revoked(Caller.Kind kind, String principalId) {
    return kind != Caller.Kind.TEAM_PEER || store.grant(principalId)
        .filter(g -> "source".equals(g.role()) && store.usable(g)).isEmpty();
  }
}
