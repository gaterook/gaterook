package com.gaterook.teams.protocol;

import java.time.Instant;

/**
 * A person as an identity provider vouched for them in a verified ID token (docs/teams.md §3).
 *
 * @param provider     {@code google}, {@code entra} or a configured test provider's id
 * @param accountKey   the immutable account key: {@code google:<sub>}, {@code entra:<tid>:<oid>}, {@code <id>:<sub>}
 * @param organization the Workspace domain ({@code hd}) or the Entra tenant ({@code tid}); {@code null} for a
 *                     consumer account, which can join groups but not companies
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

  /** How an invited person relates to the source who invited them (docs/teams.md §6). */
  public enum Relation {
    /** The provider doesn't vouch for the invited address as this person's. */
    NO_MATCH,
    /** The source's own Workspace domain or Entra tenant, and no guest. */
    INTERNAL,
    /** Anyone else: another organization, a consumer account, a guest. */
    EXTERNAL
  }

  /**
   * Whether the provider vouches for {@code address} as this person's: a verified email, or the user name of an Entra
   * member of the tenant. A guest's user name is whatever the tenant that invited them, or the provider it federates
   * with, says it is, so for a guest only the verified email counts.
   */
  public boolean vouchesFor(String address) {
    if (email != null && emailVerified && Addresses.same(email, address)) {
      return true;
    }
    return "entra".equals(provider) && !guest && username != null && Addresses.same(username, address);
  }

  /**
   * The organization this person belongs to themselves: the Workspace domain or the Entra tenant they are a member
   * of. A guest of a tenant doesn't belong to it, so has none, like a consumer account.
   */
  public String ownOrganization() {
    return guest ? null : organization;
  }

  /**
   * How this identity relates to an invitation to {@code address} from a source whose own verified organization is
   * {@code sourceOrganization} ({@code null} for a consumer account). Only the source's own organization counts as
   * internal: a binding the Team Service reports can't widen it.
   */
  public Relation relationTo(String address, String sourceOrganization) {
    if (!vouchesFor(address)) {
      return Relation.NO_MATCH;
    }
    String own = ownOrganization();
    boolean internal = own != null && own.equals(sourceOrganization);
    return internal ? Relation.INTERNAL : Relation.EXTERNAL;
  }
}
