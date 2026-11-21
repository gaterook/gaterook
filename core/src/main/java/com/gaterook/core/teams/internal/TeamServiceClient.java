package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Dpop;
import com.gaterook.teams.protocol.OrgLog;
import com.gaterook.teams.protocol.TeamsJson;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.util.concurrent.atomic.AtomicReference;
import org.springframework.stereotype.Component;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;

/**
 * Talks to the Team Service (its contract, version 1): JSON over HTTPS, every request but the challenge with a DPoP
 * proof of this home's device key, and the access token when there is one. A {@code use_dpop_nonce} answer is retried
 * once with the server's nonce. The service is not trusted for keys, identities or approvals: callers verify every
 * statement and certificate it returns themselves.
 */
@Component
public class TeamServiceClient {

  /** An answer other than 2xx, or no answer at all ({@code status} 0). */
  public static final class Failure extends RuntimeException {
    private static final long serialVersionUID = 1L;
    private final int status;
    private final String code;
    private final String title;
    private final Duration retryAfter;
    private final java.util.List<String> orgs;
    private final int attemptsLeft;

    Failure(int status, String code, String title, String detail) {
      this(status, code, title, detail, Duration.ZERO);
    }

    Failure(int status, String code, String title, String detail, Duration retryAfter) {
      this(status, code, title, detail, retryAfter, java.util.List.of());
    }

    Failure(int status, String code, String title, String detail, Duration retryAfter, java.util.List<String> orgs) {
      this(status, code, title, detail, retryAfter, orgs, -1);
    }

    Failure(int status, String code, String title, String detail, Duration retryAfter, java.util.List<String> orgs,
        int attemptsLeft) {
      super(detail == null || detail.isBlank() ? title : detail);
      this.status = status;
      this.code = code == null ? "" : code;
      this.title = title == null ? "" : title;
      this.retryAfter = retryAfter == null ? Duration.ZERO : retryAfter;
      this.orgs = java.util.List.copyOf(orgs);
      this.attemptsLeft = attemptsLeft;
    }

    /**
     * How many more tries a refused emailed code has ({@code wrong-code}), as the Team Service counts them: a number
     * from 0 to 10, or -1 when the answer names none.
     */
    public int attemptsLeft() {
      return attemptsLeft;
    }

    /**
     * The names of the organizations a refusal names, as the Team Service gives them ({@code root-device}): shown in
     * GateRook's own words, never decided on.
     */
    public java.util.List<String> orgs() {
      return orgs;
    }

    /** How long the service asked to be left alone ({@code Retry-After}), or zero. */
    public Duration retryAfter() {
      return retryAfter;
    }

    public int status() {
      return status;
    }

    public String code() {
      return code;
    }

    public String title() {
      return title;
    }

    /** The service refused the session: signed out elsewhere, revoked, or a reused refresh token. */
    public boolean sessionEnded() {
      return status == 401 && !code.equals("use-dpop-nonce");
    }
  }

  private static final int MAX_BODY = 1024 * 1024;
  private static final Duration TIMEOUT = Duration.ofSeconds(20);

  private final TeamsConfig config;
  private final TeamHttp http;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private final AtomicReference<String> nonce = new AtomicReference<>();
  /** The version of the organization log's rules this computer tells the service it replays by. */
  private final int orgLogVersion;

  /**
   * {@code gateway.teams.test.org-log-version} lets a development build with the test identity provider tell the
   * service an older version of the organization log's rules (1: no header at all, as an older GateRook sends),
   * so that end-to-end tests can play a member who didn't update. It changes only what the header says: this core
   * replays by its own rules whatever it tells. A release always tells {@link OrgLog#VERSION}.
   */
  public TeamServiceClient(TeamsConfig config, TeamHttp http, Clock clock,
      @org.springframework.beans.factory.annotation.Value("${gateway.teams.test.org-log-version:}") String testOrgLogVersion) {
    this.config = config;
    this.http = http;
    this.clock = clock;
    this.orgLogVersion = config.testProvider() && !com.gaterook.core.platform.BuildFlags.RELEASE
        && testOrgLogVersion != null && testOrgLogVersion.strip().matches("[1-9]")
        ? Integer.parseInt(testOrgLogVersion.strip()) : OrgLog.VERSION;
  }

  /** {@code POST /v1/auth/challenges}: a single-use challenge for an enrollment certificate. */
  public JsonNode challenge() {
    return send("POST", "/v1/auth/challenges", TeamsJson.object(), null, null, null, false);
  }

  /**
   * A request signed with {@code key}'s DPoP proof; {@code accessToken} {@code null} for the routes that take none
   * ({@code /v1/auth/sessions}, {@code /v1/auth/tokens}).
   *
   * @return the answer's JSON, {@code null} for 204
   * @throws Failure for any other answer
   */
  public JsonNode call(String method, String path, JsonNode body, DeviceKey key, String accessToken) {
    return send(method, path, body, key, accessToken, null, true);
  }

  /** {@link #call} with an {@code If-Match} precondition (the version of the object being changed). */
  public JsonNode call(String method, String path, JsonNode body, DeviceKey key, String accessToken, String ifMatch) {
    return send(method, path, body, key, accessToken, ifMatch, true);
  }

  /**
   * Opens the realtime channel {@code path} ({@code /v1/events}) as the device of {@code key}: a WebSocket upgrade
   * with the access token and a DPoP proof for the {@code GET}, like any other request. A {@code use_dpop_nonce}
   * refusal is retried once with the server's nonce.
   *
   * @throws Failure when the service refuses the upgrade or can't be reached
   */
  public java.net.http.WebSocket socket(String path, DeviceKey key, String accessToken,
      java.net.http.WebSocket.Listener listener) {
    return socket(path, key, accessToken, listener, true);
  }

  private java.net.http.WebSocket socket(String path, DeviceKey key, String accessToken,
      java.net.http.WebSocket.Listener listener, boolean retryNonce) {
    URI http = URI.create(config.serviceUrl() + path);
    URI ws = URI.create(("https".equals(http.getScheme()) ? "wss" : "ws") + http.toString()
        .substring(http.getScheme().length()));
    String used = nonce.get();
    java.util.Map<String, String> headers = new java.util.LinkedHashMap<>();
    headers.put("Authorization", "DPoP " + accessToken);
    headers.put("DPoP", Dpop.create(key, "GET", http, accessToken, used, clock.instant(), random));
    java.util.concurrent.CompletableFuture<java.net.http.WebSocket> opening = http().webSocket(ws, headers, listener);
    try {
      return opening.get(TIMEOUT.toMillis(), java.util.concurrent.TimeUnit.MILLISECONDS);
    } catch (java.util.concurrent.ExecutionException e) {
      if (e.getCause() instanceof java.net.http.WebSocketHandshakeException refused) {
        java.net.http.HttpResponse<?> r = refused.getResponse();
        r.headers().firstValue("DPoP-Nonce").filter(TeamServiceClient::usableNonce).ifPresent(nonce::set);
        if (r.statusCode() == 401 && retryNonce
            && r.headers().firstValue("WWW-Authenticate").orElse("").contains("use_dpop_nonce")
            && !java.util.Objects.equals(used, nonce.get())) {
          return socket(path, key, accessToken, listener, false);
        }
        throw new Failure(r.statusCode(), r.statusCode() == 401 ? "unauthorized" : "refused",
            "Team Service refused the connection", "The Team Service refused the realtime connection ("
                + r.statusCode() + ").", retryAfter(r.headers().firstValue("Retry-After").orElse("")));
      }
      throw unreachable();
    } catch (java.util.concurrent.TimeoutException e) {
      abandon(opening);
      throw unreachable();
    } catch (InterruptedException e) {
      abandon(opening);
      Thread.currentThread().interrupt();
      throw new Failure(0, "interrupted", "Interrupted", "The connection to the Team Service was interrupted.");
    }
  }

  /**
   * A connection nobody waits for any more: should it still come up, it is closed at once. The service keeps one
   * realtime channel per device, so a late one would push the current one out.
   */
  private static void abandon(java.util.concurrent.CompletableFuture<java.net.http.WebSocket> opening) {
    opening.thenAccept(java.net.http.WebSocket::abort);
    opening.cancel(true);
  }

  /** {@code Retry-After} in seconds, at most an hour; a date or anything else is no wait. */
  static Duration retryAfter(String value) {
    if (!value.strip().matches("[0-9]{1,6}")) {
      return Duration.ZERO;
    }
    return Duration.ofSeconds(Math.min(Long.parseLong(value.strip()), 3600));
  }

  private TeamHttp http() {
    return http;
  }

  private JsonNode send(String method, String path, JsonNode body, DeviceKey key, String accessToken,
      String ifMatch, boolean retryNonce) {
    URI uri = URI.create(config.serviceUrl() + path);
    HttpRequest.Builder b = HttpRequest.newBuilder(uri).timeout(TIMEOUT).header("Accept", "application/json");
    // The organization log's rules this computer replays by: the service takes an entry of a newer version only once
    // every member's computer reads it. Version 1, which only a test plays, sends none, as an older GateRook.
    if (orgLogVersion > 1) {
      b.header(OrgLog.VERSION_HEADER, String.valueOf(orgLogVersion));
    }
    if (ifMatch != null) {
      b.header("If-Match", "\"" + ifMatch.replaceAll("[^A-Za-z0-9._-]", "") + "\"");
    }
    String used = nonce.get();
    if (key != null) {
      b.header("DPoP", Dpop.create(key, method, uri, accessToken, used, clock.instant(), random));
    }
    if (accessToken != null) {
      b.header("Authorization", "DPoP " + accessToken);
    }
    if (body != null) {
      b.header("Content-Type", "application/json").method(method,
          HttpRequest.BodyPublishers.ofByteArray(TeamsJson.MAPPER.writeValueAsBytes(body)));
    } else {
      b.method(method, HttpRequest.BodyPublishers.noBody());
    }
    TeamHttp.Answer r;
    try {
      r = http.send(b.build(), MAX_BODY);
    } catch (IOException e) {
      throw unreachable();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new Failure(0, "interrupted", "Interrupted", "The request to the Team Service was interrupted.");
    }
    r.headers().firstValue("DPoP-Nonce").filter(TeamServiceClient::usableNonce).ifPresent(nonce::set);
    if (r.tooLarge()) {
      throw new Failure(r.status(), "too-large", "Answer too large", "The Team Service's answer is too large.");
    }
    byte[] bytes = r.body();
    if (r.status() == 401 && key != null && retryNonce
        && r.headers().firstValue("WWW-Authenticate").orElse("").contains("use_dpop_nonce")
        && !java.util.Objects.equals(used, nonce.get())) {
      return send(method, path, body, key, accessToken, ifMatch, false);
    }
    if (r.status() / 100 != 2) {
      throw failure(r.status(), bytes, retryAfter(r.headers().firstValue("Retry-After").orElse("")));
    }
    if (r.status() == 204 || bytes.length == 0) {
      return null;
    }
    try {
      return TeamsJson.MAPPER.readTree(bytes);
    } catch (JacksonException e) {
      throw new Failure(r.status(), "bad-answer", "Unreadable answer", "The Team Service's answer isn't JSON.");
    }
  }

  /**
   * Nothing answered: said without the exception's text, which a refused connection doesn't have, and without the
   * service's address.
   */
  private static Failure unreachable() {
    return new Failure(0, "unreachable", "Team Service unreachable", "The team service didn't answer. Check the "
        + "connection and try again.");
  }

  /** A nonce is what RFC 9449 allows in a header and a JWT claim: visible ASCII without quotes, at most 128. */
  private static boolean usableNonce(String n) {
    return !n.isEmpty() && n.length() <= 128 && n.chars().allMatch(c -> c > 0x20 && c < 0x7f && c != '"' && c != '\\');
  }

  private static Failure failure(int status, byte[] bytes, Duration retryAfter) {
    try {
      JsonNode p = TeamsJson.MAPPER.readTree(bytes);
      java.util.List<String> orgs = new java.util.ArrayList<>();
      for (JsonNode o : p.path("orgs")) {
        String name = o.path("name").asString("");
        if (!name.isBlank() && orgs.size() < 20) {
          orgs.add(name.length() > 100 ? name.substring(0, 100) : name);
        }
      }
      JsonNode left = p.path("attemptsLeft");
      int attemptsLeft = left.isIntegralNumber() && left.canConvertToInt() && left.intValue() >= 0
          && left.intValue() <= 10 ? left.intValue() : -1;
      return new Failure(status, p.path("code").asString(""), p.path("title").asString(""),
          p.path("detail").asString(""), retryAfter, orgs, attemptsLeft);
    } catch (JacksonException e) {
      String text = new String(bytes, 0, Math.min(bytes.length, 200), StandardCharsets.UTF_8);
      return new Failure(status, "", "Team Service error " + status, text.isBlank() ? null : text, retryAfter);
    }
  }
}
