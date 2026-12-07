package com.gaterook.core.development.internal.git;

import java.net.URI;
import java.net.URISyntaxException;
import java.nio.file.Path;
import java.util.Locale;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Which repository a folder's {@code origin} is: {@code git@host:owner/repo.git}, {@code ssh://git@host:22/owner/repo},
 * {@code https://host/owner/repo} with or without {@code .git}, on github.com or a GitHub Enterprise Server, all come to
 * the same host, owner and repository, so a folder can be matched to a tracker's repository.
 */
public final class GitRemotes {

  /** A repository on a host; the host is lower case, owner and name as written. */
  public record Remote(String host, String owner, String repo) {

    /** Whether this is {@code scopeKey} ({@code owner/repo}) on {@code host}; GitHub compares without case. */
    public boolean is(String host, String scopeKey) {
      if (host == null || scopeKey == null) {
        return false;
      }
      return this.host.equals(host.toLowerCase(Locale.ROOT)) && (owner + "/" + repo).equalsIgnoreCase(scopeKey);
    }
  }

  /** {@code [user@]host:owner/repo}: scp-like syntax, which git takes when there is no {@code ://}. */
  private static final Pattern SCP = Pattern.compile("(?:[^@/:]+@)?([^@/:]+):(.+)");
  private static final Pattern PART = Pattern.compile("[A-Za-z0-9._-]{1,100}");

  private final GitRunner git;

  public GitRemotes(GitRunner git) {
    this.git = git;
  }

  /** The repository of {@code folder}'s {@code origin}, or empty when it has none or it isn't one of these forms. */
  public Optional<Remote> origin(Path folder) {
    try {
      GitRunner.Result r = git.run(folder, "remote", "get-url", "origin");
      return r.ok() ? parse(r.line()) : Optional.empty();
    } catch (GitRunner.GitException e) {
      return Optional.empty();
    }
  }

  /** The host, owner and repository of a remote's address. */
  public static Optional<Remote> parse(String url) {
    if (url == null || url.isBlank() || url.length() > 2048) {
      return Optional.empty();
    }
    String text = url.strip();
    String host;
    String path;
    if (text.contains("://")) {
      URI uri;
      try {
        uri = new URI(text);
      } catch (URISyntaxException e) {
        return Optional.empty();
      }
      String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
      if (!scheme.equals("https") && !scheme.equals("http") && !scheme.equals("ssh") && !scheme.equals("git")
          && !scheme.equals("git+ssh")) {
        return Optional.empty();
      }
      host = uri.getHost();
      path = uri.getPath();
    } else {
      Matcher m = SCP.matcher(text);
      if (!m.matches()) {
        return Optional.empty();
      }
      host = m.group(1);
      path = m.group(2);
    }
    if (host == null || host.isBlank() || path == null) {
      return Optional.empty();
    }
    String clean = path.startsWith("/") ? path.substring(1) : path;
    if (clean.endsWith("/")) {
      clean = clean.substring(0, clean.length() - 1);
    }
    if (clean.endsWith(".git")) {
      clean = clean.substring(0, clean.length() - 4);
    }
    String[] parts = clean.split("/");
    // A part of "." or ".." would name another path in a repository's address on the host's API.
    if (parts.length != 2 || !part(parts[0]) || !part(parts[1])) {
      return Optional.empty();
    }
    return Optional.of(new Remote(host.toLowerCase(Locale.ROOT), parts[0], parts[1]));
  }

  private static boolean part(String part) {
    return PART.matcher(part).matches() && !part.equals(".") && !part.equals("..");
  }

  /**
   * The host a GitHub connection's repositories are cloned from: {@code github.com} for {@code https://api.github.com},
   * the server's host for an Enterprise Server's {@code https://host/api/v3}.
   */
  public static String gitHubHost(String apiBaseUrl) {
    if (apiBaseUrl == null) {
      return null;
    }
    try {
      String host = new URI(apiBaseUrl).getHost();
      if (host == null) {
        return null;
      }
      host = host.toLowerCase(Locale.ROOT);
      return host.equals("api.github.com") ? "github.com" : host;
    } catch (URISyntaxException e) {
      return null;
    }
  }
}
