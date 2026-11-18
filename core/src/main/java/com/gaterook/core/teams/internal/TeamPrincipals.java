package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.Caller;
import com.gaterook.core.platform.PrincipalStatus;
import org.springframework.stereotype.Component;

/**
 * Whether a teammate's grant may still act (docs/teams.md §7, §9): what the approval executor asks once more before
 * it runs an approved call of a {@code TEAM_PEER} principal, and what a call asks immediately before its connector
 * touches the resource. A grant that was revoked, expired or paused, whose share ended or lost its endpoint, whose
 * access window is closed, whose row doesn't verify, or whose host is signed out, counts as revoked: the person's
 * approval of a teammate's call holds only while the teammate could make that call now.
 */
@Component
public class TeamPrincipals implements PrincipalStatus {

  private final GrantGate gate;

  public TeamPrincipals(GrantGate gate) {
    this.gate = gate;
  }

  @Override
  public boolean supports(Caller.Kind kind) {
    return kind == Caller.Kind.TEAM_PEER;
  }

  @Override
  public boolean revoked(Caller.Kind kind, String principalId) {
    return kind != Caller.Kind.TEAM_PEER || gate.refusal(principalId, true).isPresent();
  }
}
