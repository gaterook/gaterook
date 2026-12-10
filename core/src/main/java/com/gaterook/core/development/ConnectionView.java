package com.gaterook.core.development;

import java.time.Instant;
import java.util.Map;

/**
 * A tracker connection as the pages show it. There is no field for the token: it is written once and never read
 * back. {@code state} is {@code connected}; {@code changed} when its row no longer verifies (edited outside
 * GateRook): it is then not used until it is disconnected and connected again; {@code needs-sign-in} when the
 * tracker no longer accepts its sign-in in the browser: Sign in again, or disconnect it; or {@code token-refused}
 * when the tracker refused its token the last time it was used: replace it, or, for Jira Cloud, sign in instead.
 *
 * @param auth     {@code token} for a token the person made, {@code oauth} for a sign-in in the browser
 * @param settings the connect form's non-secret answers
 */
public record ConnectionView(String id, String kind, String label, String name, String baseUrl, String deployment,
    String login, String accountName, boolean allowPrivate, Map<String, String> settings, Instant connectedAt,
    long version, String auth, String state) {

  public ConnectionView {
    settings = Map.copyOf(settings);
  }
}
