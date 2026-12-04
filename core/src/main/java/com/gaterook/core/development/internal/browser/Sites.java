package com.gaterook.core.development.internal.browser;

import java.net.InetAddress;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.UnknownHostException;
import java.util.Locale;
import java.util.Optional;
import java.util.regex.Pattern;

/**
 * Sites of a run's browser (docs/coding-agents.md §6.8): a site is a scheme, a host and a port, written as a page's
 * origin is, without the scheme's default port: {@code https://docs.example.com}, {@code http://localhost:5173}. The
 * host is exact: no wildcards, no parent domains. Only {@code http} and {@code https} pages open in a tab.
 */
public final class Sites {

  /** Sites one request may name, and sites one run may hold. */
  public static final int MAX_PER_REQUEST = 8;
  public static final int MAX_PER_RUN = 40;

  private static final Pattern IPV4 = Pattern.compile("\\d{1,3}(\\.\\d{1,3}){3}");

  private Sites() {}

  /**
   * The site of {@code url}: its scheme, host and port, the scheme's default port left out. Empty for anything but an
   * {@code http} or {@code https} address with a host, and for an address that carries a user name or password.
   */
  public static Optional<String> of(String url) {
    if (url == null || url.isBlank() || url.length() > 4096) {
      return Optional.empty();
    }
    URI uri;
    try {
      uri = new URI(url.strip());
    } catch (URISyntaxException e) {
      return Optional.empty();
    }
    String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
    if (!scheme.equals("http") && !scheme.equals("https") || uri.getRawUserInfo() != null) {
      return Optional.empty();
    }
    String host = uri.getHost();
    if (host == null || host.isBlank()) {
      return Optional.empty();
    }
    host = host.toLowerCase(Locale.ROOT);
    while (host.endsWith(".")) {
      host = host.substring(0, host.length() - 1);
    }
    if (host.isEmpty()) {
      return Optional.empty();
    }
    int standard = scheme.equals("https") ? 443 : 80;
    int port = uri.getPort() == -1 ? standard : uri.getPort();
    if (port < 1 || port > 65_535) {
      return Optional.empty();
    }
    return Optional.of(scheme + "://" + host + (port == standard ? "" : ":" + port));
  }

  /** The port of a site made by {@link #of}. */
  public static int port(String site) {
    URI uri = URI.create(site);
    return uri.getPort() != -1 ? uri.getPort() : uri.getScheme().equals("https") ? 443 : 80;
  }

  /** The host of a site made by {@link #of}, IPv6 literals with their brackets. */
  public static String host(String site) {
    return URI.create(site).getHost();
  }

  /**
   * Whether the site names this computer or a private network by itself: {@code localhost}, a name under
   * {@code .localhost}, or a loopback, private, link-local or shared address. A name that only resolves to one is not
   * judged here: nothing is looked up.
   */
  public static boolean local(String site) {
    String host = host(site);
    if (host.equals("localhost") || host.endsWith(".localhost")) {
      return true;
    }
    String literal = host.startsWith("[") && host.endsWith("]") ? host.substring(1, host.length() - 1) : host;
    if (!IPV4.matcher(literal).matches() && !literal.contains(":")) {
      return false;
    }
    try {
      return local(InetAddress.ofLiteral(literal));
    } catch (IllegalArgumentException e) {
      return false;
    }
  }

  /** Loopback, unspecified, private (RFC 1918, fc00::/7), link-local and shared (100.64.0.0/10) addresses. */
  static boolean local(InetAddress address) {
    if (address.isLoopbackAddress() || address.isAnyLocalAddress() || address.isSiteLocalAddress()
        || address.isLinkLocalAddress()) {
      return true;
    }
    byte[] b = address.getAddress();
    if (b.length == 4) {
      return (b[0] & 0xff) == 100 && (b[1] & 0xc0) == 64;
    }
    if ((b[0] & 0xfe) == 0xfc) {
      return true;
    }
    for (int i = 0; i < 10; i++) {
      if (b[i] != 0) {
        return false;
      }
    }
    if ((b[10] & 0xff) != 0xff || (b[11] & 0xff) != 0xff) {
      return false;
    }
    try {
      return local(InetAddress.getByAddress(new byte[] {b[12], b[13], b[14], b[15]}));
    } catch (UnknownHostException e) {
      return false;
    }
  }
}
