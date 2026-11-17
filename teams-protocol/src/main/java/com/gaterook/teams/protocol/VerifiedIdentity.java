package com.gaterook.teams.protocol;

import java.time.Instant;

/**
 * A person as an identity provider vouched for them in a verified ID token (docs/teams.md §3).
 *
 * @param provider     {@code google}, {@code entra} or a configured test provider's id
 * @param accountKey   the immutable account key: {@code google:<sub>}, {@code entra:<tid>:<oid>}, {@code <id>:<sub>}
 * @param organization the Workspace domain ({@code hd}) or the Entra tenant ({@code tid}); {@code null} for a
 *                     consumer account, which can't join a team
 * @param email        the normalized email the token names, or {@code null}
 * @param emailVerified whether the provider vouches for the address: Google's {@code email_verified}; for Entra, an
 *                     {@code email} claim is present only for a domain the tenant verified, because the application
 *                     is registered with {@code removeUnverifiedEmailClaim}
 * @param username     Entra's {@code preferred_username} (the UPN), normalized, or {@code null}
 * @param name         the display name, or {@code null}
 * @param guest        an Entra B2B guest of the tenant ({@code idp} of another issuer, or {@code acct} 1)
 * @param issuedAt     the token's {@code iat}
 */
public record VerifiedIdentity(String provider, String accountKey, String organization, String email,
    boolean emailVerified, String username, String name, boolean guest, Instant issuedAt) {

  /**
   * Whether this identity may accept an invitation to {@code address} from a source of {@code sourceOrganization}
   * (docs/teams.md §6): the same organization, not a guest, and an address the provider vouches for.
   */
  public boolean matchesInvitation(String address, String sourceOrganization) {
    if (guest || organization == null || sourceOrganization == null || !organization.equals(sourceOrganization)) {
      return false;
    }
    if (email != null && emailVerified && Addresses.same(email, address)) {
      return true;
    }
    return "entra".equals(provider) && username != null && Addresses.same(username, address);
  }
}
