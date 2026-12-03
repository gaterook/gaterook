package com.gaterook.core.development.internal.tracker;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * The address of a tracker as a person types it, checked before anything is sent: renderer input is untrusted. Only
 * {@code https}, no user info, no query or fragment, an ASCII host, a plain path. {@code http} is accepted only when
 * the development loopback flag is on and the host is a loopback name (tests of the providers).
 */
public final class TrackerUrls {

  private static final Set<String> LOOPBACK = Set.of("127.0.0.1", "localhost", "[::1]");
  /** A part of an IPv4 address with a leading zero, which a browser reads as octal and Java as decimal. */
  private static final Pattern OCTAL_LOOKING = Pattern.compile("(?:^|\\.)0[0-9]");

  private TrackerUrls() {}

  /** The normalized address without a trailing slash: {@code https://acme.atlassian.net}, {@code https://x.test/jira}. */
  public static String normalize(String typed, boolean loopbackAllowed) {
    if (typed == null || typed.isBlank()) {
      throw invalid("Enter the address of the ticket system, like https://acme.atlassian.net.");
    }
    String text = typed.strip();
    if (text.length() > 512 || text.chars().anyMatch(c -> c <= 0x20 || c >= 0x7f || c == '\\')) {
      throw invalid("The address has a space, a control character or a non-ASCII character.");
    }
    URI uri;
    try {
      uri = new URI(text);
    } catch (URISyntaxException e) {
      throw invalid("That isn't a web address. Use something like https://acme.atlassian.net.");
    }
    String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
    String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
    if (host.isEmpty()) {
      throw invalid("That isn't a web address. Use something like https://acme.atlassian.net.");
    }
    boolean loopback = LOOPBACK.contains(host);
    if (!scheme.equals("https") && !(scheme.equals("http") && loopbackAllowed && loopback)) {
      throw invalid("Use an https address: the token is sent to it.");
    }
    if (uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null) {
      throw invalid("Leave out the user name, the query and the fragment: only the address of the ticket system.");
    }
    int port = uri.getPort();
    if (port == 0 || port > 65_535 || text.matches("[^/]*//[^/]*:")) {
      throw invalid("The port is not valid.");
    }
    String path = uri.getRawPath() == null ? "" : uri.getRawPath();
    while (path.endsWith("/")) {
      path = path.substring(0, path.length() - 1);
    }
    if (path.contains("//") || path.contains("%") || java.util.Arrays.asList(path.split("/")).contains("..")
        || java.util.Arrays.asList(path.split("/")).contains(".")) {
      throw invalid("The path of the address is not valid.");
    }
    return scheme + "://" + host + (port > 0 ? ":" + port : "") + path;
  }

  /**
   * The origin of an https address exactly as a browser's {@code new URL(url).origin} has it: lower-case host, no
   * {@code :443}, no path. Refused for an address that isn't https and for a host a browser would read as another
   * one: an IPv6 literal (written differently) or an IPv4 address with a leading zero.
   */
  public static String origin(String url) {
    URI uri;
    try {
      uri = new URI(url == null ? "" : url);
    } catch (URISyntaxException e) {
      throw invalid("The address of this connection isn't a web address. Disconnect it and connect it again.");
    }
    if (!"https".equalsIgnoreCase(uri.getScheme())) {
      throw invalid("The address of this connection isn't https, so its links aren't opened. Disconnect it and "
          + "connect it again with the ticket system's https address.");
    }
    String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
    // shortcut: IPv6 hosts are refused rather than written the way browsers write them; add that if one is needed.
    if (host.isEmpty() || host.startsWith("[") || host.matches("[0-9.]+") && OCTAL_LOOKING.matcher(host).find()) {
      throw invalid("The host of this connection's address isn't read the same way by a browser. Disconnect it and "
          + "connect it again by the ticket system's host name.");
    }
    int port = uri.getPort();
    return "https://" + host + (port > 0 && port != 443 ? ":" + port : "");
  }

  private static TrackerException invalid(String message) {
    return new TrackerException(TrackerException.Kind.INVALID, message);
  }
}
