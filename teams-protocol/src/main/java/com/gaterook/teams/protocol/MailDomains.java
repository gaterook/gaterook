package com.gaterook.teams.protocol;

import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Public mail domains: domains where anyone can get an address from a mail provider, so an address there names a
 * person, never a company (docs/teams.md §3). A company admits people at such a domain only as external members, and
 * such a domain can never be one of its sources.
 *
 * <p>Google vouches for an address only inside a Workspace domain or at gmail.com, and personal Microsoft accounts are
 * refused ({@link IdentityProvider}). {@link #signInVouches} says which public domains that leaves: it mirrors {@link
 * IdentityProvider.Google} on purpose and never decides a sign-in itself, so change both together. Every other public
 * domain is one an emailed code vouches for ({@link #emailCode}), and that one does decide: {@link
 * IdentityProvider.Email} refuses an address at any domain it doesn't name.
 *
 * <p>The list holds the providers people use most. A public domain that isn't listed counts as anyone else's domain
 * would; a listed domain is never a company's, so add only domains whose every address is a personal one. Never
 * remove one: the email-code accounts of its addresses would stop verifying on every computer.
 */
public final class MailDomains {

  private static final Set<String> PUBLIC = Set.of(
      // Google
      "gmail.com", "googlemail.com",
      // Microsoft
      "outlook.com", "outlook.co.uk", "outlook.de", "outlook.fr", "outlook.es", "outlook.it", "outlook.jp",
      "outlook.com.au", "outlook.com.br", "hotmail.com", "hotmail.co.uk", "hotmail.de", "hotmail.fr", "hotmail.es",
      "hotmail.it", "hotmail.ca", "hotmail.com.br", "live.com", "live.co.uk", "live.de", "live.fr", "live.it", "live.nl",
      "live.ca", "live.com.au", "msn.com", "windowslive.com",
      // Yahoo and AOL
      "yahoo.com", "yahoo.co.uk", "yahoo.de", "yahoo.fr", "yahoo.es", "yahoo.it", "yahoo.ca", "yahoo.com.au",
      "yahoo.com.br", "yahoo.co.jp", "yahoo.co.in", "ymail.com", "rocketmail.com", "aol.com", "aim.com",
      // Apple
      "icloud.com", "me.com", "mac.com",
      // Private and European mail services
      "proton.me", "protonmail.com", "protonmail.ch", "pm.me", "tuta.com", "tuta.io", "tutanota.com", "tutanota.de",
      "zohomail.com", "gmx.com", "gmx.net", "gmx.de", "gmx.at", "gmx.ch", "web.de", "mail.com",
      // Russia and Ukraine
      "yandex.ru", "yandex.com", "ya.ru", "mail.ru", "inbox.ru", "list.ru", "bk.ru", "rambler.ru", "ukr.net",
      // East Asia
      "qq.com", "163.com", "126.com", "naver.com", "daum.net", "hanmail.net",
      // Internet providers' mailboxes
      "comcast.net", "verizon.net", "att.net", "sbcglobal.net", "btinternet.com", "orange.fr", "wanadoo.fr", "free.fr",
      "laposte.net", "t-online.de", "libero.it");

  /** The public domains whose addresses a sign-in GateRook accepts vouches for: {@link IdentityProvider.Google}. */
  private static final Set<String> SIGN_IN_VOUCHES = Set.of("gmail.com");

  private MailDomains() {}

  /** Whether {@code domain} is a public mail domain. Case doesn't matter, and a trailing dot is ignored. */
  public static boolean isPublic(String domain) {
    String d = canonical(domain);
    return d != null && PUBLIC.contains(d);
  }

  /** Whether a sign-in GateRook accepts vouches for addresses at {@code domain}, a public mail domain. */
  public static boolean signInVouches(String domain) {
    String d = canonical(domain);
    return d != null && SIGN_IN_VOUCHES.contains(d);
  }

  /**
   * Whether an emailed code may vouch for addresses at {@code domain} (docs/teams.md §3): a public mail domain whose
   * addresses no other sign-in vouches for, which is every public domain but gmail.com. A company's domain is never
   * one, so the Team Service's email-identity key can never speak for a company's people.
   */
  public static boolean emailCode(String domain) {
    String d = canonical(domain);
    return d != null && PUBLIC.contains(d) && !SIGN_IN_VOUCHES.contains(d);
  }

  /** The public mail domains an emailed code vouches for, sorted. */
  public static List<String> emailCodeDomains() {
    return PUBLIC.stream().filter(d -> !SIGN_IN_VOUCHES.contains(d)).sorted().toList();
  }

  /** Every public mail domain, sorted. */
  public static List<String> publicDomains() {
    return PUBLIC.stream().sorted().toList();
  }

  /** The public mail domains a sign-in vouches for, sorted. */
  public static List<String> signInVouchedDomains() {
    return SIGN_IN_VOUCHES.stream().sorted().toList();
  }

  private static String canonical(String domain) {
    if (domain == null) {
      return null;
    }
    String d = domain.strip();
    if (d.endsWith(".")) {
      d = d.substring(0, d.length() - 1);
    }
    return d.isEmpty() ? null : d.toLowerCase(Locale.ROOT);
  }
}
