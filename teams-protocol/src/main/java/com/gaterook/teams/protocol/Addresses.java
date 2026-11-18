package com.gaterook.teams.protocol;

import java.net.IDN;
import java.util.Locale;

/**
 * Email addresses as invitations compare them (docs/teams.md §3): trimmed, lowercased, the domain in IDNA ASCII. Dots
 * and {@code +} suffixes are kept: no provider's private aliasing rule decides who an invitation is for.
 */
public final class Addresses {

  private Addresses() {}

  /** The normalized address, or a {@link ProtocolException} when {@code address} isn't one. */
  public static String normalize(String address) {
    if (address == null) {
      throw new ProtocolException("malformed", "The address is missing");
    }
    String a = address.strip();
    if (a.isEmpty() || a.length() > 320) {
      throw new ProtocolException("malformed", "The address has a length outside its bounds");
    }
    for (int i = 0; i < a.length(); i++) {
      char c = a.charAt(i);
      if (c <= 0x20 || Character.isISOControl(c) || Character.isWhitespace(c) || Character.isSpaceChar(c)
          || Character.getType(c) == Character.FORMAT) {
        throw new ProtocolException("malformed", "The address holds a space or a control character");
      }
    }
    int at = a.indexOf('@');
    if (at <= 0 || at != a.lastIndexOf('@') || at == a.length() - 1 || at > 64) {
      throw new ProtocolException("malformed", "Not an email address");
    }
    String host = a.substring(at + 1);
    // The two letters the older and the current rules for international domain names turn into different names
    // (ß and the final sigma): refused, so one address can't name two domains.
    if (host.indexOf('\u00DF') >= 0 || host.indexOf('\u03C2') >= 0) {
      throw new ProtocolException("malformed", "The address's domain is not a valid domain name");
    }
    String domain;
    try {
      domain = IDN.toASCII(host, IDN.USE_STD3_ASCII_RULES);
    } catch (IllegalArgumentException e) {
      throw new ProtocolException("malformed", "The address's domain is not a valid domain name");
    }
    if (domain.isEmpty() || domain.length() > 253 || !domain.contains(".") || domain.startsWith(".")
        || domain.endsWith(".")) {
      throw new ProtocolException("malformed", "The address's domain is not a valid domain name");
    }
    return a.substring(0, at).toLowerCase(Locale.ROOT) + "@" + domain.toLowerCase(Locale.ROOT);
  }

  /** Whether two addresses are the same after {@link #normalize}; {@code false} when either isn't an address. */
  public static boolean same(String a, String b) {
    try {
      return a != null && b != null && normalize(a).equals(normalize(b));
    } catch (ProtocolException e) {
      return false;
    }
  }
}
