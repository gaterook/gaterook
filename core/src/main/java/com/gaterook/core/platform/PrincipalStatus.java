package com.gaterook.core.platform;

import com.gaterook.connector.api.ConnectorException;
import java.util.List;

/**
 * SPI: whether a principal may still act (ARCHITECTURE.md §2.2, §5 step 11). The approval executor asks once more
 * before it runs an approved call, because a revocation between the decision and the execution finds no pending
 * request to reject. Each kind of principal is answered by the module that owns it: {@code endpoints.TokenService}
 * for named tokens and grants, {@code oauth} for OAuth grants (K3). Declared here next to {@link Caller}, so that
 * {@code approvals} needs no knowledge of who issues which principal.
 */
public interface PrincipalStatus {

  /** Whether this bean answers for principals of {@code kind}. */
  boolean supports(Caller.Kind kind);

  /**
   * Revoked, or never existed. A principal that merely expired is not revoked: the person's decision about a call it
   * made stands.
   */
  boolean revoked(Caller.Kind kind, String principalId);

  /**
   * Whether principal {@code principalId} of {@code kind} was given tool {@code tool} of the endpoint it calls, as a
   * teammate's share names the tools it offers. A teammate hears why a tool it was given left the endpoint, never of
   * one it wasn't given.
   */
  default boolean offered(Caller.Kind kind, String principalId, String tool) {
    return false;
  }

  /** Whether a bean that answers for {@code kind} says principal {@code principalId} was given {@code tool}. */
  static boolean offered(List<PrincipalStatus> statuses, Caller.Kind kind, String principalId, String tool) {
    return statuses.stream().anyMatch(s -> s.supports(kind) && s.offered(kind, principalId, tool));
  }

  /**
   * The answer of all {@code statuses}: revoked when any bean that supports the kind says so, and when none does
   * (fail closed: a principal nobody vouches for doesn't act). The playground's principal belongs to the person at
   * this computer and is never revoked.
   */
  static boolean revoked(List<PrincipalStatus> statuses, Caller.Kind kind, String principalId) {
    if (kind == Caller.Kind.PLAYGROUND) {
      return false;
    }
    boolean answered = false;
    for (PrincipalStatus s : statuses) {
      if (s.supports(kind)) {
        answered = true;
        if (s.revoked(kind, principalId)) {
          return true;
        }
      }
    }
    return !answered;
  }

  /**
   * A teammate's call asks its grant once more immediately before a connector touches its resource: the person who
   * shared may have revoked it, paused the share, closed access or signed out since the call was admitted or
   * approved, and each of those is promised to stop new calls by the time it returns. Other principals are asked
   * when a call arrives and when an approved one is about to run.
   *
   * @throws ConnectorException when the teammate's grant lets nothing run now
   */
  static void requireTeammateStillAllowed(List<PrincipalStatus> statuses, Caller.Kind kind, String principalId)
      throws ConnectorException {
    if (kind == Caller.Kind.TEAM_PEER && revoked(statuses, kind, principalId)) {
      throw ConnectorException.denied("The person who shared this ended, paused or closed access before the call "
          + "ran. Nothing ran.");
    }
  }
}
