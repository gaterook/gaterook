package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.Trackers.Avatar;
import com.gaterook.core.platform.CanonicalJson;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;

/** A short-lived index of first-party assignee pictures named by issue responses. Only local handles reach the UI. */
public final class TrackerAvatars {

  private static final Duration LIFETIME = Duration.ofMinutes(10);
  private static final int MAX_ENTRIES = 256;
  private static final Pattern ATLASSIAN = Pattern.compile("avatar-management--avatars\\.[a-z0-9-]+"
      + "\\.prod\\.public\\.atl-paas\\.net");
  private static final Pattern SAFE_PATH = Pattern.compile("/[A-Za-z0-9_./:-]+");
  private static final Set<String> JIRA_PARAMS = Set.of("size", "avatarId", "ownerId", "accountId", "username",
      "avatarType", "ownerType", "sizeId");

  private final TrackerHttp http;
  private final LinkedHashMap<String, Entry> entries = new LinkedHashMap<>(32, 0.75f, true);

  private static final class Entry {
    final String connection;
    final URI uri;
    final long expires = System.nanoTime() + LIFETIME.toNanos();
    long retryAt;
    Avatar image;

    Entry(String connection, URI uri) {
      this.connection = connection;
      this.uri = uri;
    }
  }

  TrackerAvatars(TrackerHttp http) {
    this.http = http;
  }

  /** Public GitHub's avatar service or Enterprise's own avatar route, requested at icon size. */
  public String github(Link link, String raw) {
    URI source = address(raw);
    if (source == null) {
      return null;
    }
    URI site = URI.create(link.baseUrl());
    boolean cdn = "api.github.com".equalsIgnoreCase(site.getHost()) && publicHost(source)
        && "avatars.githubusercontent.com".equalsIgnoreCase(source.getHost())
        && source.getRawPath().matches("/u/[0-9]+");
    boolean local = TrackerHttp.sameOrigin(site, source) && source.getRawPath().matches("/avatars/u/[0-9]+");
    if (!cdn && !local) {
      return null;
    }
    URI thumbnail = URI.create(source.getScheme() + "://" + source.getRawAuthority() + source.getRawPath() + "?s=48");
    return remember(link, thumbnail);
  }

  /** Prefer the small images Jira supplies, on the configured site or Atlassian Cloud's avatar service. */
  public String jira(Link link, JsonNode sizes) {
    URI site = URI.create(link.baseUrl());
    for (String size : List.of("48x48", "32x32", "24x24", "16x16")) {
      URI source = address(sizes.path(size).asString(""));
      if (source == null) {
        continue;
      }
      String path = source.getRawPath();
      boolean cdn = site.getHost().toLowerCase(Locale.ROOT).endsWith(".atlassian.net") && publicHost(source)
          && ATLASSIAN.matcher(source.getHost().toLowerCase(Locale.ROOT)).matches() && source.getRawQuery() == null;
      String prefix = site.getRawPath();
      boolean local = TrackerHttp.sameOrigin(site, source) && (path.equals(prefix + "/secure/useravatar")
          || path.startsWith(prefix + "/rest/api/2/universal_avatar/view/type/user/avatar/"))
          && supportedQuery(source.getRawQuery());
      if (cdn || local) {
        return remember(link, source);
      }
    }
    return null;
  }

  /** No credentials, fragments, URL-encoded paths, dot segments or ambiguous transports. */
  private static URI address(String raw) {
    if (raw == null || raw.length() > 1024) {
      return null;
    }
    try {
      URI uri = URI.create(raw);
      String path = uri.getRawPath();
      return uri.getHost() != null && ("https".equals(uri.getScheme()) || "http".equals(uri.getScheme()))
          && uri.getRawUserInfo() == null && uri.getRawFragment() == null && path != null
          && SAFE_PATH.matcher(path).matches() && !path.contains("//") && path.equals(uri.normalize().getRawPath())
          ? uri : null;
    } catch (IllegalArgumentException malformed) {
      return null;
    }
  }

  private static boolean publicHost(URI uri) {
    return "https".equals(uri.getScheme()) && (uri.getPort() == -1 || uri.getPort() == 443);
  }

  private static boolean supportedQuery(String query) {
    if (query == null) {
      return true;
    }
    for (String parameter : query.split("&", -1)) {
      int eq = parameter.indexOf('=');
      if (eq < 1 || !JIRA_PARAMS.contains(parameter.substring(0, eq))
          || !parameter.substring(eq + 1).matches("[a-zA-Z0-9._%:@+-]{1,160}")) {
        return false;
      }
    }
    return true;
  }

  private synchronized String remember(Link link, URI uri) {
    String handle = CanonicalJson.sha256Hex((link.connectionId() + "\n" + uri).getBytes(StandardCharsets.UTF_8));
    Entry existing = entries.get(handle);
    if (existing == null || expired(existing)) {
      entries.put(handle, new Entry(link.connectionId(), uri));
      if (entries.size() > MAX_ENTRIES) {
        entries.pollFirstEntry();
      }
    }
    return "/api/development/connections/" + link.connectionId() + "/avatars/" + handle;
  }

  private static boolean expired(Entry entry) {
    return System.nanoTime() - entry.expires >= 0;
  }

  synchronized void evict(String connectionId) {
    entries.values().removeIf(e -> e.connection.equals(connectionId));
  }

  private synchronized Entry find(String connectionId, String handle) {
    Entry entry = entries.get(handle);
    return entry != null && entry.connection.equals(connectionId) && !expired(entry) ? entry : null;
  }

  /** Fetch lazily, coalescing duplicate reads of an assignee. Eviction during a fetch also revokes its result. */
  public Avatar read(Link link, String handle) {
    Entry entry = find(link.connectionId(), handle);
    if (entry == null) {
      return null;
    }
    synchronized (entry) {
      if (entry.image == null && (entry.retryAt == 0 || System.nanoTime() - entry.retryAt >= 0)) {
        entry.image = http.readAvatar(link, entry.uri);
        entry.retryAt = System.nanoTime() + Duration.ofSeconds(30).toNanos();
      }
      return find(link.connectionId(), handle) == entry ? entry.image : null;
    }
  }
}
