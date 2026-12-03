package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.internal.tracker.TrackerHttp.Reply;
import java.net.URI;
import java.time.Duration;
import java.util.Arrays;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * GateRook's sign-in service ({@code POST <service>/api/v1/oauth/{provider}/token}). It holds the client secrets that
 * an app on a person's computer can't keep, exchanges the code of a sign-in for tokens, renews Atlassian's, and keeps
 * nothing. GateRook sends it the code with its redirect and, for GitHub, the PKCE verifier, or Atlassian's refresh
 * token, and nothing else: no site, no account, no issue. Its answer is read here and never logged; a refusal is known
 * by its status and its {@code error} code alone, and only a body that says it is JSON is read. A redirect is never
 * followed. A call turned away as one of too many from this address, which never reached the service, is tried again
 * after a second and then after two more.
 */
final class SignInBroker {

  private static final Logger log = LoggerFactory.getLogger(SignInBroker.class);

  private static final Pattern CODE = Pattern.compile("[\\x21-\\x7e]{1,2048}");
  private static final Pattern REFRESH = Pattern.compile("[\\x21-\\x7e]{1,8192}");
  private static final Pattern ACCESS = Pattern.compile("[\\x21-\\x7e]{1,16384}");
  private static final Pattern VERIFIER = Pattern.compile("[A-Za-z0-9._~-]{43,128}");
  private static final Pattern ERROR = Pattern.compile("[a-z_]{1,40}");
  private static final long MAX_EXPIRES_IN = Duration.ofDays(366).toSeconds();
  private static final long MAX_RETRY_AFTER = Duration.ofHours(1).toSeconds();
  /** Tries of a call turned away as too many calls (HTTP 429), the first one included. */
  private static final int TRIES = 3;
  /** The egress pool of the service's calls, one for every sign-in. */
  private static final String POOL = "sign-in-service";

  /** Tokens as the service handed them over: never shown, never logged. */
  record Issued(String accessToken, String refreshToken, Long expiresIn) {
    @Override
    public String toString() {
      return "Issued[‹secret›]";
    }
  }

  /** Why the service gave no tokens; its message is the kind alone. */
  static final class Failure extends RuntimeException {

    private static final long serialVersionUID = 1L;

    enum Kind {
      /** The provider refused the code, the verifier, the redirect or the refresh token: the person signs in again. */
      GRANT,
      /** Not reached, or an answer GateRook can't use: try again later. */
      UNAVAILABLE,
      /** Too many calls, or the service or the provider couldn't take it now (429, 5xx): try again in a minute. */
      BUSY,
      /** It refused GateRook's request as malformed, or the provider is unknown to it: a bug on one side. */
      BUG
    }

    private final Kind kind;
    private final transient Duration retryAfter;

    Failure(Kind kind, Duration retryAfter) {
      super(kind.name(), null, false, false);
      this.kind = kind;
      this.retryAfter = retryAfter;
    }

    Kind kind() {
      return kind;
    }

    /** How long the service asked to wait ({@code Retry-After}), or {@code null}. */
    Duration retryAfter() {
      return retryAfter;
    }
  }

  private final OAuthApps apps;
  private final TrackerHttp http;
  private final JsonMapper json;
  private final Link pool;
  private final Duration rateLimited;

  SignInBroker(OAuthApps apps, TrackerHttp http, JsonMapper json) {
    this(apps, http, json, Duration.ofSeconds(1));
  }

  /**
   * @param rateLimited how long to wait before trying a call turned away as too many (HTTP 429) again, multiplied by
   *     the tries so far
   */
  SignInBroker(OAuthApps apps, TrackerHttp http, JsonMapper json, Duration rateLimited) {
    this.apps = apps;
    this.http = http;
    this.json = json;
    this.rateLimited = rateLimited;
    this.pool = new Link(POOL, POOL, apps.service(), apps.service(), null, null, Map.of(), false, true,
        Credential.of(new char[0]));
  }

  /**
   * Exchanges the code a sign-in's browser brought back.
   *
   * @param verifier GitHub's PKCE verifier, {@code null} for Atlassian
   */
  Issued exchange(OAuthApps.App app, String code, URI redirectUri, String verifier) {
    if (code == null || !CODE.matcher(code).matches() || verifier != null && !VERIFIER.matcher(verifier).matches()) {
      throw new Failure(Failure.Kind.GRANT, null);
    }
    ObjectNode body = json.createObjectNode().put("grantType", "authorization_code").put("code", code)
        .put("redirectUri", redirectUri.toString());
    if (verifier != null) {
      body.put("codeVerifier", verifier);
    }
    return call(app, "code exchange", body);
  }

  /** Renews a sign-in with its refresh token; Atlassian's answer carries the next one. */
  Issued refresh(OAuthApps.App app, String refreshToken) {
    if (refreshToken == null || !REFRESH.matcher(refreshToken).matches()) {
      throw new Failure(Failure.Kind.GRANT, null);
    }
    return call(app, "renewal", json.createObjectNode().put("grantType", "refresh_token")
        .put("refreshToken", refreshToken));
  }

  private Issued call(OAuthApps.App app, String what, ObjectNode body) {
    byte[] bytes = json.writeValueAsBytes(body);
    try {
      for (int tried = 1; ; tried++) {
        Reply reply = post(app, bytes);
        // Too many calls from this address are turned away before the service sees them: the code or the refresh
        // token is still good, and the answer seldom says how long to wait.
        Duration wait = rateLimited.multipliedBy(tried);
        Duration asked = reply.status() == 429 ? retryAfter(reply) : null;
        if (reply.status() != 429 || tried == TRIES || asked != null && asked.compareTo(wait) > 0) {
          return answer(reply, app, what);
        }
        pause(wait);
      }
    } finally {
      Arrays.fill(bytes, (byte) 0);
    }
  }

  private Reply post(OAuthApps.App app, byte[] bytes) {
    try {
      return http.raw(pool, new TrackerHttp.Request("POST", apps.token(app), Map.of("Content-Type",
          "application/json", "Accept", "application/json"), bytes));
    } catch (TrackerException e) {
      // Not reached, refused by the address guard, no answer in time, or an answer too large to read.
      throw new Failure(Failure.Kind.UNAVAILABLE, null);
    }
  }

  /**
   * Read by its status first. An {@code error} code is taken only from the service's own JSON: an answer of another
   * kind, such as an HTML page with a 413, a 429 or a 5xx, is never logged or shown.
   */
  private Issued answer(Reply reply, OAuthApps.App app, String what) {
    int status = reply.status();
    if (status == 200) {
      return issued(reply, app, what);
    }
    if (status == 429 || status >= 500) {
      log.warn("GateRook's sign-in service couldn't take the {} for {} now (HTTP {})", what, app.name(), status);
      throw new Failure(Failure.Kind.BUSY, retryAfter(reply));
    }
    if (status >= 300 && status < 400) {
      log.warn("GateRook's sign-in service answered the {} for {} with a redirect (HTTP {}), which isn't followed",
          what, app.name(), status);
      throw new Failure(Failure.Kind.UNAVAILABLE, null);
    }
    String error = status >= 400 ? error(reply) : "";
    if (status == 400 && error.equals("invalid_grant")) {
      throw new Failure(Failure.Kind.GRANT, null);
    }
    // invalid_request, a body too large (413), an unknown provider (404): a bug on one side.
    log.warn("GateRook's sign-in service refused the {} for {} (HTTP {}{})", what, app.name(), status,
        error.isEmpty() ? "" : ", " + error);
    throw new Failure(Failure.Kind.BUG, null);
  }

  /** The tokens of a 200, checked: anything else in their place makes the answer unusable. */
  private Issued issued(Reply reply, OAuthApps.App app, String what) {
    if (!json(reply)) {
      throw unusable(app, what);
    }
    JsonNode n;
    try {
      n = json.readTree(reply.body());
    } catch (JacksonException | IllegalArgumentException e) {
      throw unusable(app, what);
    }
    String access = n.path("accessToken").isString() ? n.path("accessToken").asString() : "";
    String type = n.path("tokenType").isString() ? n.path("tokenType").asString() : "";
    if (!ACCESS.matcher(access).matches() || !type.equalsIgnoreCase("bearer")) {
      throw unusable(app, what);
    }
    JsonNode r = n.path("refreshToken");
    String refresh = null;
    if (r.isString() && REFRESH.matcher(r.asString()).matches()) {
      refresh = r.asString();
    } else if (!r.isNull() && !r.isMissingNode()) {
      throw unusable(app, what);
    }
    JsonNode e = n.path("expiresIn");
    Long expiresIn = null;
    if (e.isIntegralNumber() && e.asLong() >= 1 && e.asLong() <= MAX_EXPIRES_IN) {
      expiresIn = e.asLong();
    } else if (!e.isNull() && !e.isMissingNode()) {
      throw unusable(app, what);
    }
    return new Issued(access, refresh, expiresIn);
  }

  private static Failure unusable(OAuthApps.App app, String what) {
    log.warn("GateRook's sign-in service answered the {} for {} with something GateRook can't use", what, app.name());
    return new Failure(Failure.Kind.UNAVAILABLE, null);
  }

  /** The {@code error} code of a refusal in JSON, or empty: never its message. */
  private String error(Reply reply) {
    if (reply.body() == null || reply.body().length == 0 || !json(reply)) {
      return "";
    }
    try {
      String error = json.readTree(reply.body()).path("error").asString("");
      return ERROR.matcher(error).matches() ? error : "";
    } catch (JacksonException | IllegalArgumentException e) {
      return "";
    }
  }

  /** Whether the answer says it is JSON ({@code application/json} or {@code +json}): no other body is parsed. */
  private static boolean json(Reply reply) {
    String type = reply.header("Content-Type").orElse("").toLowerCase(Locale.ROOT);
    String media = (type.indexOf(';') < 0 ? type : type.substring(0, type.indexOf(';'))).strip();
    return media.equals("application/json") || media.startsWith("application/") && media.endsWith("+json");
  }

  private static void pause(Duration wait) {
    try {
      Thread.sleep(wait);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new Failure(Failure.Kind.UNAVAILABLE, null);
    }
  }

  private static Duration retryAfter(Reply reply) {
    try {
      long seconds = Long.parseLong(reply.header("Retry-After").orElse("").strip());
      return seconds < 1 ? null : Duration.ofSeconds(Math.min(seconds, MAX_RETRY_AFTER));
    } catch (NumberFormatException e) {
      return null;
    }
  }
}
