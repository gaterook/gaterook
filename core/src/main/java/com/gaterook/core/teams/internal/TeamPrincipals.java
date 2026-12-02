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
public class TeamPrincipals implements PrincipalStatus, com.gaterook.core.endpoints.TeammateEndpoints {

  private final GrantGate gate;
  private final ShareStore store;

  public TeamPrincipals(GrantGate gate, ShareStore store) {
    this.gate = gate;
    this.store = store;
  }

  @Override
  public boolean supports(Caller.Kind kind) {
    return kind == Caller.Kind.TEAM_PEER;
  }

  @Override
  public boolean revoked(Caller.Kind kind, String principalId) {
    return kind != Caller.Kind.TEAM_PEER || gate.refusal(principalId, true).isPresent();
  }

  @Override
  public java.util.Optional<com.gaterook.core.endpoints.EndpointSnapshot> forGrant(String grantId) {
    return gate.open(grantId, true).map(GrantGate.Open::endpoint);
  }

  /** Whether the share of the teammate's grant offers a tool of that name. */
  @Override
  public boolean offered(Caller.Kind kind, String principalId, String tool) {
    return kind == Caller.Kind.TEAM_PEER && store.grant(principalId).filter(g -> "source".equals(g.role()))
        .flatMap(g -> store.share(g.shareId())).map(s -> ShareStore.pairs(s.pairs()).stream()
            .anyMatch(p -> p.tool().equals(tool))).orElse(false);
  }
}
