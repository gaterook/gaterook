package com.gaterook.core.development.internal.tracker;

import java.util.Map;
import java.util.Objects;

/**
 * One tracker connection as a provider sees it for one call: which connection it is (every call names it, and so does
 * the egress pool: a call never borrows another connection's address or token), where it is, its non-secret settings
 * and where its token comes from.
 *
 * @param baseUrl    the tracker's own address, which the links to its pages use
 * @param apiUrl     where its API is reached: {@code baseUrl}, except for a Jira Cloud sign-in, whose API is
 *                   Atlassian's ({@code https://api.atlassian.com/ex/jira/<cloudId>})
 * @param login      the email of a Jira Cloud sign-in with an API token, or {@code null}
 * @param settings   the connect form's non-secret answers
 * @param allowPrivate whether the address guard lets this connection reach private ranges (a tracker inside a network)
 * @param oauth      whether the token is an OAuth access token of a sign-in in the browser (sent as a bearer token and
 *                   renewed by {@link Credential#renew}) rather than a token the person made
 */
public record Link(String connectionId, String name, String baseUrl, String apiUrl, String deployment, String login,
    Map<String, String> settings, boolean allowPrivate, boolean oauth, Credential credential) {

  public Link {
    Objects.requireNonNull(connectionId, "connectionId");
    Objects.requireNonNull(baseUrl, "baseUrl");
    Objects.requireNonNull(apiUrl, "apiUrl");
    Objects.requireNonNull(credential, "credential");
    settings = settings == null ? Map.of() : Map.copyOf(settings);
  }

  /** A connection with a token the person made, whose API is at its own address. */
  public Link(String connectionId, String name, String baseUrl, String deployment, String login,
      Map<String, String> settings, boolean allowPrivate, Credential credential) {
    this(connectionId, name, baseUrl, baseUrl, deployment, login, settings, allowPrivate, false, credential);
  }

  @Override
  public String toString() {
    return "Link[" + connectionId + " " + baseUrl + "]";
  }
}
