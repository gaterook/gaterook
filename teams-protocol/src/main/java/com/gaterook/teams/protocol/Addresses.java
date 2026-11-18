package com.gaterook.teams.protocol;

import java.net.IDN;

/**
 * Email addresses as invitations compare them (docs/teams.md §3): trimmed, lowercased, the domain in IDNA ASCII. Dots
 * and {@code +} suffixes are kept: no provider's private aliasing rule decides who an invitation is for.
 */
public final class Addresses {

  /** What the local part of an address holds besides lower-case letters and digits (RFC 5322's atom text and dots). */
  private static final String LOCAL_MARKS = ".!#$%&'*+/=?^_`{|}~-";

  private Addresses() {}

  /**
   * The canonical form of an address a person typed or an identity provider named, or a {@link ProtocolException}
   * when it isn't one. An address is ASCII (docs/teams.md §11, "Text"): the local part in lower case, of letters,
   * digits and {@code .!#$%&'*+/=?^_`{|}~-}, and the domain in its ASCII form, an internationalized domain as its
   * {@code xn--} labels. Google and Microsoft issue no other.
   */
  public static String normalize(String address) {
    if (address == null) {
      throw new ProtocolException("malformed", "The address is missing");
    }
    int from = 0;
    int to = address.length();
    while (from < to && asciiSpace(address.charAt(from))) {
      from++;
    }
    while (to > from && asciiSpace(address.charAt(to - 1))) {
      to--;
    }
    String a = address.substring(from, to);
    if (a.isEmpty() || a.length() > 320) {
      throw new ProtocolException("malformed", "The address has a length outside its bounds");
    }
    for (int i = 0; i < a.length(); ) {
      int cp = a.codePointAt(i);
      if (OrgText.refused(cp) || OrgText.space(cp)) {
        // Nothing invisible is dropped on the way to a domain's ASCII form: an address that held it is refused.
        throw new ProtocolException("malformed", "The address holds a space or a character that shows nothing");
      }
      i += Character.charCount(cp);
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
    String domain = host;
    if (!ascii(host)) {
      try {
        domain = IDN.toASCII(host, IDN.USE_STD3_ASCII_RULES);
      } catch (IllegalArgumentException e) {
        throw new ProtocolException("malformed", "The address's domain is not a valid domain name");
      }
    }
    String canonical = OrgText.lowerAscii(a.substring(0, at)) + "@" + OrgText.lowerAscii(domain);
    if (!isCanonical(canonical)) {
      throw new ProtocolException("malformed", ascii(a.substring(0, at)) ? "Not an email address"
          : "The address holds a character that addresses of Google and Microsoft accounts don't have");
    }
    return canonical;
  }

  /**
   * Whether {@code address} is an address in its canonical form, by a rule that asks nothing of the runtime: what
   * an operation of an organization's log carries, and what {@link #normalize} returns.
   */
  public static boolean isCanonical(String address) {
    if (address == null || address.isEmpty() || address.length() > 320) {
      return false;
    }
    int at = address.indexOf('@');
    if (at <= 0 || at > 64 || at != address.lastIndexOf('@') || at == address.length() - 1) {
      return false;
    }
    for (int i = 0; i < at; i++) {
      char c = address.charAt(i);
      if (!(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || LOCAL_MARKS.indexOf(c) >= 0)) {
        return false;
      }
    }
    return isDomain(address.substring(at + 1));
  }

  /**
   * Whether {@code domain} is a domain name in its ASCII form: two or more labels of lower-case letters, digits and
   * hyphens, none beginning or ending with a hyphen, at most 63 characters each and 253 in all.
   */
  public static boolean isDomain(String domain) {
    if (domain == null || domain.isEmpty() || domain.length() > 253) {
      return false;
    }
    int labels = 0;
    int start = 0;
    for (int i = 0; i <= domain.length(); i++) {
      if (i == domain.length() || domain.charAt(i) == '.') {
        int length = i - start;
        if (length < 1 || length > 63 || domain.charAt(start) == '-' || domain.charAt(i - 1) == '-') {
          return false;
        }
        labels++;
        start = i + 1;
        continue;
      }
      char c = domain.charAt(i);
      if (!(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-')) {
        return false;
      }
    }
    return labels >= 2;
  }

  /** Whether two addresses are the same after {@link #normalize}; {@code false} when either isn't an address. */
  public static boolean same(String a, String b) {
    try {
      return a != null && b != null && normalize(a).equals(normalize(b));
    } catch (ProtocolException e) {
      return false;
    }
  }

  private static boolean asciiSpace(char c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\r';
  }

  private static boolean ascii(String s) {
    for (int i = 0; i < s.length(); i++) {
      if (s.charAt(i) > 0x7E || s.charAt(i) < 0x21) {
        return false;
      }
    }
    return true;
  }
}
