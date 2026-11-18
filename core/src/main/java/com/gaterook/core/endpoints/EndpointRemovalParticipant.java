package com.gaterook.core.endpoints;

import java.util.List;

/**
 * SPI: a module that keeps something of an endpoint takes part when the endpoint is deleted, a connection leaves it or
 * one of its principals is revoked, inside that transaction: {@code approvals} rejects the pending requests,
 * {@code clients} disconnects the clients linked to a deleted endpoint. Throwing vetoes the change. It also says what
 * access to the endpoint it holds ({@link #liveAccess}).
 */
public interface EndpointRemovalParticipant {

  /**
   * What one participant did, for the summary of {@code DELETE /api/endpoints/{slug}}.
   *
   * @param clients the clients disconnected, by name ({@code Claude Desktop})
   * @param notes   what is left for the person to do, one sentence each ("Remove the extension … in Claude Desktop")
   */
  record Removal(List<String> clients, int rejectedApprovals, List<String> notes) {

    public Removal(List<String> clients, int rejectedApprovals) {
      this(clients, rejectedApprovals, List.of());
    }

    public static Removal none() {
      return new Removal(List.of(), 0);
    }
  }

  /** The endpoint is being deleted. */
  Removal onEndpointRemoving(String endpointId, String slug, String reason);

  /** A connection leaves the endpoint (Disconnect, split); its pending requests there can't run any more. */
  default Removal onConnectionUnwiring(String endpointId, String slug, String connectionId, String connectionName,
      String reason) {
    return Removal.none();
  }

  /**
   * A principal of the endpoint was revoked (a named token, a grant; ARCHITECTURE.md §5 step 11): what it asked for
   * and still waits can't run any more. The owner of the principal also publishes {@code platform.PrincipalRevoked}.
   *
   * @param principalId what approvals and rate limits key on ({@code platform.Caller.principalId})
   * @param label       the token's name or the grant's label, for the reason the agent and the person read
   */
  default Removal onPrincipalRevoked(String endpointId, String slug, String principalId, String label,
      String reason) {
    return Removal.none();
  }

  /**
   * {@link #onPrincipalRevoked} in the words of the ending: a teammate's grant ended, or its share was paused or its
   * access closed (docs/teams.md §7), and what the teammate still waits for is rejected saying so ({@code message}, a
   * sentence without its full stop).
   */
  default Removal onPrincipalStopped(String endpointId, String slug, String principalId, String label,
      String message) {
    return onPrincipalRevoked(endpointId, slug, principalId, label, message);
  }

  /**
   * Access to the endpoint this module still holds ("1 OAuth grant"), empty when none. An endpoint without connections
   * takes the env of the first one it gets, and must not cross the prod line holding access made under the other
   * side's rules: the core refuses that connection while anything is listed here (ARCHITECTURE.md §9 "Stricter production rules").
   * Named tokens and client grants are the endpoints module's own; OAuth grants belong to {@code oauth} (K3).
   */
  default List<String> liveAccess(String endpointId) {
    return List.of();
  }

  /**
   * Why a connection of type {@code connectionType} can't join the endpoint, from what this module keeps of the
   * endpoint, or empty when it has no objection: an endpoint shared with teammates takes no tools that a teammate
   * shared, since a share is never passed on (docs/teams.md §7).
   */
  default java.util.Optional<String> joinRefusal(String endpointId, String slug, String connectionType) {
    return java.util.Optional.empty();
  }
}
