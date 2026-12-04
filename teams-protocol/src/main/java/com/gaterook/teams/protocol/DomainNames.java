package com.gaterook.teams.protocol;

import java.net.IDN;

/**
 * Domain names as a company's trusted domains hold them (docs/teams.md §6, "Trusted domains"): in their ASCII form, an
 * internationalized name as its {@code xn--} labels, and names rather than addresses. Whether a domain is a public
 * suffix or a public email domain is for the callers to refuse ({@link MailDomains}): replay asks nothing of lists
 * that change.
 */
public final class DomainNames {

  private DomainNames() {}

  /**
   * A domain as a person typed it, in the form a source holds: trimmed, without a trailing dot, in lower case, an
   * internationalized name as its {@code xn--} labels. A name of one label, an address (its last label all digits)
   * or a name that isn't a domain is refused.
   *
   * @throws ProtocolException when it isn't a domain name
   */
  public static String normalize(String typed) {
    if (typed == null) {
      throw new ProtocolException("malformed", "The domain is missing");
    }
    String d = typed.strip();
    if (d.endsWith(".")) {
      d = d.substring(0, d.length() - 1);
    }
    if (d.isEmpty() || d.length() > 253) {
      throw new ProtocolException("malformed", "The domain has a length outside its bounds");
    }
    for (int i = 0; i < d.length(); ) {
      int cp = d.codePointAt(i);
      if (OrgText.refused(cp) || OrgText.space(cp) || cp == '@' || cp == '/' || cp == ':') {
        throw new ProtocolException("malformed", "Not a domain name");
      }
      i += Character.charCount(cp);
    }
    // As for addresses: the two letters that the older and the current rules for international names read
    // differently are refused, so that one typed name can't stand for two domains.
    if (d.indexOf('ß') >= 0 || d.indexOf('ς') >= 0) {
      throw new ProtocolException("malformed", "Not a valid domain name");
    }
    String ascii;
    try {
      ascii = IDN.toASCII(d, IDN.USE_STD3_ASCII_RULES);
    } catch (IllegalArgumentException e) {
      throw new ProtocolException("malformed", "Not a valid domain name");
    }
    ascii = OrgText.lowerAscii(ascii);
    if (!Addresses.isDomain(ascii) || !isName(ascii)) {
      throw new ProtocolException("malformed", "Not a domain name");
    }
    return ascii;
  }

  /** The domain as people read it: its Unicode form, or the ASCII form when it has none. */
  public static String unicode(String domain) {
    try {
      return IDN.toUnicode(domain, IDN.USE_STD3_ASCII_RULES);
    } catch (IllegalArgumentException e) {
      return domain;
    }
  }

  /**
   * Whether a domain in ASCII form is a name: its last label has a letter, so it isn't an IPv4 address. Asks nothing
   * of the runtime, so replay may use it.
   */
  public static boolean isName(String domain) {
    String last = domain.substring(domain.lastIndexOf('.') + 1);
    for (int i = 0; i < last.length(); i++) {
      char c = last.charAt(i);
      if (c >= 'a' && c <= 'z') {
        return true;
      }
    }
    return false;
  }

  /** The domain of a canonical address ({@link Addresses#isCanonical}): what follows its {@code @}. */
  public static String ofAddress(String address) {
    int at = address == null ? -1 : address.lastIndexOf('@');
    return at < 0 ? null : address.substring(at + 1);
  }
}
