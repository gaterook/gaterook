package com.gaterook.teams.protocol;

import java.math.BigInteger;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * The id of an organization and its company code (docs/teams.md §6). The id is {@code og} and the first 23
 * characters of the lowercase base32 SHA-256 of the genesis operation's canonical payload, so anyone can check that a
 * genesis belongs to an id, and nobody can make a second organization with the same one. The company code is five
 * groups of five digits taken from the genesis entry's hash (83 bits, as a device's half of a security code), which
 * two people read to each other to make sure they see the same company.
 */
public final class OrgIds {

  private static final Pattern ORG_ID = Pattern.compile("og[a-z2-7]{23}");

  private OrgIds() {}

  /** The id of the organization whose genesis operation has the canonical payload {@code genesisPayload}. */
  public static String orgId(byte[] genesisPayload) {
    return "og" + OrgText.lowerAscii(Base32.encode(Hashes.sha256(genesisPayload))).substring(0, 23);
  }

  /** Whether {@code id} has the form of an organization id derived from its genesis. */
  public static boolean isOrgId(String id) {
    return id != null && ORG_ID.matcher(id).matches();
  }

  /** The company code of the organization whose genesis entry has the hash {@code genesisEntryHash}. */
  public static String companyCode(String genesisEntryHash) {
    byte[] hash = B64.decodeExact(genesisEntryHash, 32, "The genesis entry's hash");
    byte[] first11 = new byte[11];
    System.arraycopy(hash, 0, first11, 0, 11);
    BigInteger value = new BigInteger(1, first11).shiftRight(88 - 83);
    String digits = String.format(Locale.ROOT, "%025d", value);
    StringBuilder out = new StringBuilder(29);
    for (int i = 0; i < 25; i += 5) {
      if (i > 0) {
        out.append(' ');
      }
      out.append(digits, i, i + 5);
    }
    return out.toString();
  }
}
