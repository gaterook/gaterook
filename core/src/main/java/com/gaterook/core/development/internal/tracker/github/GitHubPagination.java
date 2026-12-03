package com.gaterook.core.development.internal.tracker.github;

import com.gaterook.core.development.internal.tracker.TrackerHttp;
import java.net.URI;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * GitHub pages by {@code Link} header. The next URL comes from the server, so it is a place to send the token to:
 * it is used only when it has the API's own scheme, host and port and a path inside the API's base path. Anything else
 * ends the list instead (the token is never sent to another origin).
 */
final class GitHubPagination {

  private static final Pattern NEXT = Pattern.compile("<([^<>\\s]{1,2048})>\\s*;\\s*rel=\"next\"");

  private GitHubPagination() {}

  /** The next page's URL when the reply names one on {@code api}'s origin. */
  static Optional<URI> next(TrackerHttp.Reply reply, URI api) {
    StringBuilder all = new StringBuilder();
    reply.headers().forEach((name, values) -> {
      if (name.equalsIgnoreCase("link")) {
        values.forEach(v -> all.append(v).append(','));
      }
    });
    Matcher m = NEXT.matcher(all);
    return m.find() ? checked(m.group(1), api) : Optional.empty();
  }

  /** {@code url} as a URI when it is on {@code api}'s origin and under its path; used for sealed cursors too. */
  static Optional<URI> checked(String url, URI api) {
    try {
      URI next = api.resolve(url);
      String base = api.getRawPath() == null ? "" : api.getRawPath();
      String path = next.getRawPath() == null ? "" : next.getRawPath();
      boolean inside = path.startsWith(base + "/") && !path.contains("..") && !path.contains("//");
      boolean plain = next.getRawUserInfo() == null && next.getRawFragment() == null;
      return TrackerHttp.sameOrigin(api, next) && inside && plain ? Optional.of(next) : Optional.empty();
    } catch (IllegalArgumentException e) {
      return Optional.empty();
    }
  }
}
