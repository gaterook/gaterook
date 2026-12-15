package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.ConnectForm;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * GateRook's OAuth apps at Atlassian and GitHub, for "Sign in with Atlassian" (Jira Cloud) and "Sign in with GitHub"
 * (github.com): their client ids, where the browser signs in, the scopes, the loopback redirect, the APIs their tokens
 * go to, and GateRook's sign-in service. No client secret is in GateRook. The sign-in service ({@value
 * #SIGN_IN_SERVICE}) holds them: it exchanges the code of a sign-in for tokens, renews Atlassian's and keeps nothing.
 * A client id is no secret.
 *
 * <p>A development core can be pointed at another sign-in service when it starts ({@code
 * gateway.development.sign-in.url}, for development and tests): an {@code https} origin, or {@code http} on this
 * computer. Any other core uses GateRook's. A development core that may reach
 * loopback ({@link TrackerHttp#loopbackAllowed}) may also point the two APIs at fakes on this computer; any other core
 * ignores that.
 */
public final class OAuthApps {

  public static final String ATLASSIAN_CLIENT_ID = "VwUkEH4IseGXAbDYUgTCEtW5t8qEhYJd";
  public static final String GITHUB_CLIENT_ID = "Ov23ctr8pxy4jy8NwDha";
  public static final String SIGN_IN_SERVICE = "https://gaterook.com";
  /** The port of the redirect GateRook's Atlassian app registered, {@code http://localhost:47465/callback}. */
  public static final int ATLASSIAN_PORT = 47465;
  static final String CALLBACK_PATH = "/callback";

  private static final Pattern CLOUD_ID = Pattern.compile("[A-Za-z0-9-]{1,64}");
  private static final String ATLASSIAN_SCOPES = "read:jira-work write:jira-work read:jira-user "
      + "read:sprint:jira-software read:board-scope:jira-software read:project:jira offline_access";

  /**
   * How one kind of tracker signs in.
   *
   * @param provider     the sign-in service's name of the provider: {@code atlassian} or {@code github}
   * @param callbackHost and {@code callbackPort}: Atlassian matches its registered redirect exactly, port included;
   *                     GitHub matches a {@code 127.0.0.1} redirect on any port (0: a free one)
   * @param api          where the tokens go: Atlassian's API, or GitHub's
   * @param pkce         whether the code is proven with S256 (GitHub; Atlassian takes no PKCE)
   * @param renews       whether the tokens expire and the service renews them (Atlassian's, within the hour)
   * @param tokenWord    the token to connect with instead, for the person's messages
   * @param extra        what else the authorization page is asked
   */
  public record App(String kind, String provider, String name, String clientId, URI authorize, String scopes,
      String callbackHost, int callbackPort, String api, boolean pkce, boolean renews, String tokenWord,
      Map<String, String> extra, ConnectForm.SignIn form) {}

  private final URI service;
  private final App atlassian;
  private final App github;

  /**
   * @param service      the sign-in service's origin
   * @param atlassianApi and {@code githubApi}: a fake's origin on this computer, or empty for the real API
   * @param atlassianPort the port of Atlassian's redirect
   * @param loopbackAllowed whether this core may reach loopback, the only case where the APIs can be changed
   */
  public OAuthApps(String service, String atlassianApi, String githubApi, int atlassianPort, boolean loopbackAllowed) {
    this.service = origin("gateway.development.sign-in.url", service);
    if (atlassianPort < 1 || atlassianPort > 65_535) {
      throw new IllegalArgumentException("gateway.development.atlassian.callback-port must be a port: "
          + atlassianPort);
    }
    String where = "GateRook's sign-in service at " + this.service.getHost() + " completes the sign-in and keeps "
        + "nothing.";
    this.atlassian = new App("jira", "atlassian", "Atlassian", ATLASSIAN_CLIENT_ID,
        URI.create("https://auth.atlassian.com/authorize"), ATLASSIAN_SCOPES, "localhost", atlassianPort,
        api("gateway.development.atlassian.api-url", atlassianApi, "https://api.atlassian.com", loopbackAllowed),
        false, true, "an API token", Map.of("audience", "api.atlassian.com", "response_type", "code", "prompt",
            "consent"), new ConnectForm.SignIn(true, "Sign in with Atlassian", "cloud",
            "Jira Cloud only. Opens Atlassian in your browser, where you allow GateRook to read and change Jira "
                + "issues as you. " + where + " Jira Data Center connects with a personal access token."));
    this.github = new App("github", "github", "GitHub", GITHUB_CLIENT_ID,
        URI.create("https://github.com/login/oauth/authorize"), "repo read:user", "127.0.0.1", 0,
        api("gateway.development.github.api-url", githubApi, "https://api.github.com", loopbackAllowed), true, false,
        "a personal access token", Map.of(), new ConnectForm.SignIn(true, "Sign in with GitHub", "cloud",
            "github.com only. Opens GitHub in your browser. GitHub grants GateRook the repo scope, which reaches all "
                + "your private repositories. GateRook's core uses the token only for issues, comments and pull "
                + "requests, and never gives it to git or to an agent. " + where + " To allow fewer repositories, "
                + "or for GitHub Enterprise Server, connect with a fine-grained token."));
  }

  /** The app of a kind of tracker, or {@code null} when GateRook has none for it. */
  public App app(String kind) {
    return switch (kind == null ? "" : kind) {
      case "jira" -> atlassian;
      case "github" -> github;
      default -> null;
    };
  }

  /** The connect form's sign-in for a kind, or {@code null}. */
  public ConnectForm.SignIn signIn(String kind) {
    App app = app(kind);
    return app == null ? null : app.form();
  }

  /** Where the sign-in service exchanges and renews this app's tokens. */
  public URI token(App app) {
    return URI.create(service + "/api/v1/oauth/" + app.provider() + "/token");
  }

  /** The sign-in service's origin. */
  public String service() {
    return service.toString();
  }

  /** The sign-in service's host, for the person's messages. */
  public String serviceHost() {
    return service.getHost();
  }

  /** The Jira Cloud sites an Atlassian token may reach. */
  public URI sites() {
    return URI.create(atlassian.api() + "/oauth/token/accessible-resources");
  }

  /** Atlassian's API for one Jira Cloud site. */
  public String jiraApi(String cloudId) {
    if (!cloudId(cloudId)) {
      throw new TrackerException(TrackerException.Kind.REJECTED, "The Jira site of this connection isn't known. "
          + "Sign in again.");
    }
    return atlassian.api() + "/ex/jira/" + cloudId;
  }

  /** What a Jira Cloud site's id looks like: Atlassian's are UUIDs. */
  public static boolean cloudId(String id) {
    return id != null && CLOUD_ID.matcher(id).matches();
  }

  /** An origin a code or a token may go to: {@code https}, or {@code http} on this computer, and nothing after it. */
  static URI origin(String property, String value) {
    URI uri;
    try {
      uri = new URI(value == null ? "" : value.strip());
    } catch (URISyntaxException e) {
      throw new IllegalArgumentException(property + " isn't an address: " + value);
    }
    String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
    String path = uri.getRawPath() == null ? "" : uri.getRawPath();
    boolean ok = uri.getHost() != null && uri.getRawUserInfo() == null && uri.getRawQuery() == null
        && uri.getRawFragment() == null && (path.isEmpty() || path.equals("/"))
        && (scheme.equals("https") || scheme.equals("http") && loopback(uri.getHost()));
    if (!ok) {
      throw new IllegalArgumentException(property + " must be an https origin, or http on this computer: " + value);
    }
    return URI.create(scheme + "://" + uri.getRawAuthority());
  }

  private static String api(String property, String override, String standard, boolean loopbackAllowed) {
    if (override == null || override.isBlank() || !loopbackAllowed) {
      return standard;
    }
    URI uri = origin(property, override);
    if (!loopback(uri.getHost())) {
      throw new IllegalArgumentException(property + " can only name a fake on this computer: " + override);
    }
    return uri.toString();
  }

  static boolean loopback(String host) {
    return host.equals("127.0.0.1") || host.equalsIgnoreCase("localhost") || host.equals("[::1]");
  }
}
