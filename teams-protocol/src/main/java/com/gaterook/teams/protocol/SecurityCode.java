package com.gaterook.teams.protocol;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;

/**
 * The security code of two devices (docs/teams.md §4): 83 bits of SHA-256 over both device ids in a fixed order, shown
 * as five groups of five digits. Both devices compute the same code; comparing it over a call proves that nobody stands
 * between them.
 */
public final class SecurityCode {

  private static final byte[] LABEL = "gaterook.security-code.v1".getBytes(StandardCharsets.US_ASCII);

  private SecurityCode() {}

  public static String of(String deviceA, String deviceB) {
    if (!TeamsJson.isId(deviceA) || !TeamsJson.isId(deviceB)) {
      throw new IllegalArgumentException("Security codes take two device ids");
    }
    String low = deviceA.compareTo(deviceB) <= 0 ? deviceA : deviceB;
    String high = low.equals(deviceA) ? deviceB : deviceA;
    byte[] digest = Hashes.sha256(LABEL, new byte[] {0}, low.getBytes(StandardCharsets.US_ASCII), new byte[] {0},
        high.getBytes(StandardCharsets.US_ASCII));
    byte[] first11 = new byte[11];
    System.arraycopy(digest, 0, first11, 0, 11);
    BigInteger value = new BigInteger(1, first11).shiftRight(88 - 83);
    String digits = String.format("%025d", value);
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
