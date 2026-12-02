package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.TeamsJson;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.stream.Collectors;
import org.springframework.stereotype.Component;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;

/**
 * The identity provider's token endpoint, as a native public client (RFC 8252): the authorization code with its PKCE
 * verifier, a refresh for revalidation, and revocation at sign-out. Google's desktop clients carry a client secret
 * that is not confidential by design; Entra's public clients carry none.
 */
@Component
public class IdpTokens {

  /** The provider may omit the ID token on refresh (OpenID Connect Core §12.2) and may rotate the refresh token. */
  public record Issued(String idToken, String refreshToken) {}

  /** The provider refused or couldn't be reached; {@code error} is its OAuth error code when it gave one. */
  public static final class Refused extends RuntimeException {
    private static final long serialVersionUID = 1L;
    private final String error;

    Refused(String error, String message) {
      super(message);
      this.error = error == null ? "" : error;
    }

    public String error() {
      return error;
    }
  }

  private static final int MAX_BODY = 256 * 1024;

  private final TeamHttp http;

  public IdpTokens(TeamHttp http) {
    this.http = http;
  }

  /** Exchanges an authorization code. */
  public Issued exchange(TeamsConfig.Endpoints endpoints, String code, URI redirectUri, String verifier) {
    Map<String, String> form = new LinkedHashMap<>();
    form.put("grant_type", "authorization_code");
    form.put("code", code);
    form.put("redirect_uri", redirectUri.toString());
    form.put("client_id", endpoints.clientId());
    form.put("code_verifier", verifier);
    if (!endpoints.clientSecret().isEmpty()) {
      form.put("client_secret", endpoints.clientSecret());
    }
    if (endpoints.provider().equals("entra")) {
      form.put("scope", endpoints.scopes());
    }
    Issued issued = post(endpoints.token(), form);
    if (issued.idToken() == null) {
      throw new Refused("no-id-token", endpoints.token().getHost() + " returned no ID token.");
    }
    return issued;
  }

  /** A fresh ID token from a refresh token (revalidation, docs/teams.md §5). */
  public Issued refresh(TeamsConfig.Endpoints endpoints, String refreshToken) {
    Map<String, String> form = new LinkedHashMap<>();
    form.put("grant_type", "refresh_token");
    form.put("refresh_token", refreshToken);
    form.put("client_id", endpoints.clientId());
    if (!endpoints.clientSecret().isEmpty()) {
      form.put("client_secret", endpoints.clientSecret());
    }
    if (endpoints.provider().equals("entra")) {
      form.put("scope", endpoints.scopes());
    }
    return post(endpoints.token(), form);
  }

  /** Revokes a Google refresh token at sign-out; other providers have no public revocation endpoint. */
  public void revoke(TeamsConfig.Endpoints endpoints, String refreshToken) {
    if (!endpoints.provider().equals("google")) {
      return;
    }
    try {
      http.send(HttpRequest.newBuilder(URI.create("https://oauth2.googleapis.com/revoke"))
          .timeout(Duration.ofSeconds(10)).header("Content-Type", "application/x-www-form-urlencoded")
          .POST(HttpRequest.BodyPublishers.ofString(encode(Map.of("token", refreshToken)))).build(), 4096);
    } catch (IOException e) {
      // Best effort: the token is deleted here either way.
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  private Issued post(URI endpoint, Map<String, String> form) {
    TeamHttp.Answer r;
    try {
      r = http.send(HttpRequest.newBuilder(endpoint).timeout(Duration.ofSeconds(20))
          .header("Content-Type", "application/x-www-form-urlencoded").header("Accept", "application/json")
          .POST(HttpRequest.BodyPublishers.ofString(encode(form))).build(), MAX_BODY);
    } catch (IOException e) {
      // Without the exception's text, which a refused connection doesn't have.
      throw new Refused("unreachable", "The identity provider didn't answer. Check the connection and try again.");
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new Refused("interrupted", "The sign-in was interrupted.");
    }
    if (r.tooLarge()) {
      throw new Refused("bad-answer", endpoint.getHost() + " sent no usable answer.");
    }
    JsonNode body;
    try {
      body = TeamsJson.MAPPER.readTree(r.body());
    } catch (JacksonException e) {
      throw new Refused("bad-answer", endpoint.getHost() + " sent an answer that isn't JSON.");
    }
    if (r.status() != 200) {
      String error = body.path("error").asString("");
      String description = body.path("error_description").asString("");
      throw new Refused(error, endpoint.getHost() + " refused the sign-in" + (error.isEmpty() ? "" : " (" + error + ")")
          + (description.isEmpty() ? "." : ": " + firstLine(description)));
    }
    String idToken = body.path("id_token").asString("");
    if (idToken.isEmpty() && body.path("access_token").asString("").isEmpty()) {
      throw new Refused("bad-answer", endpoint.getHost() + " returned no usable token.");
    }
    String refresh = body.path("refresh_token").asString("");
    return new Issued(idToken.isEmpty() ? null : idToken, refresh.isEmpty() ? null : refresh);
  }

  private static String firstLine(String s) {
    int nl = s.indexOf('\n');
    String line = (nl < 0 ? s : s.substring(0, nl)).strip();
    return line.length() > 300 ? line.substring(0, 300) : line;
  }

  static String encode(Map<String, String> form) {
    return form.entrySet().stream().map(e -> URLEncoder.encode(e.getKey(), StandardCharsets.UTF_8) + "="
        + URLEncoder.encode(e.getValue(), StandardCharsets.UTF_8)).collect(Collectors.joining("&"));
  }
}
