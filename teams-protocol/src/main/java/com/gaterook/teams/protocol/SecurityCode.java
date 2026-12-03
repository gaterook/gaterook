package com.gaterook.teams.protocol;

import java.math.BigInteger;
import java.util.Locale;
import java.nio.charset.StandardCharsets;

/**
 * The security code of two devices (docs/teams.md §4): a fingerprint of each device, 83 bits of SHA-256 over its id,
 * shown as five groups of five digits, the device with the lower id first: ten groups in all. Both devices compute
 * the same code; comparing it over a call proves that nobody stands between them.
 *
 * <p>Each device has its own fingerprint so that someone who can make devices for both people still has to match one
 * of the two halves exactly: 83 bits of work, whichever side they stand on. One hash over both ids would let them
 * search for a pair of their own devices that collide, at half that strength.
 */
public final class SecurityCode {

  private static final byte[] LABEL = "gaterook.security-code.v2".getBytes(StandardCharsets.US_ASCII);

  private SecurityCode() {}

  public static String of(String deviceA, String deviceB) {
    if (!TeamsJson.isId(deviceA) || !TeamsJson.isId(deviceB)) {
      throw new IllegalArgumentException("Security codes take two device ids");
    }
    String low = deviceA.compareTo(deviceB) <= 0 ? deviceA : deviceB;
    String high = low.equals(deviceA) ? deviceB : deviceA;
    return fingerprint(low) + " " + fingerprint(high);
  }

  /** One device's half of a code: five groups of five digits. */
  public static String fingerprint(String device) {
    if (!TeamsJson.isId(device)) {
      throw new IllegalArgumentException("Not a device id");
    }
    byte[] digest = Hashes.sha256(LABEL, new byte[] {0}, device.getBytes(StandardCharsets.US_ASCII));
    byte[] first11 = new byte[11];
    System.arraycopy(digest, 0, first11, 0, 11);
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
