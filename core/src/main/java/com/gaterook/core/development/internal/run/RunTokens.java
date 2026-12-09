package com.gaterook.core.development.internal.run;

import com.gaterook.connector.api.Env;
import com.gaterook.core.approvals.ApprovalService;
import com.gaterook.core.approvals.ApprovalView;
import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.endpoints.TokenService;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.ProblemException;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;

/**
 * A run's way into GateRook's endpoints: one named token per endpoint the person gave it, issued when the agent's
 * program starts and revoked when it ends, when the run is discarded and when its work is handed off. Revoking a token
 * rejects what its principal still waits for. A token is named after the run ({@code pay-311-claude-code-k3f9}), so
 * the endpoint's Tokens list and Activity say which run called. The values go to the session alone: never into a log,
 * an item, an event or an answer.
 */
public final class RunTokens {

  /** Days a run's token lives at most; the run's end revokes it sooner. */
  static final int TTL_DAYS = 7;
  private static final String ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
  private static final SecureRandom RANDOM = new SecureRandom();

  /** The endpoints as the session gets them, and the ids of their tokens. */
  public record Issued(List<AgentSession.Endpoint> endpoints, List<String> tokenIds) {

    public Issued {
      endpoints = List.copyOf(endpoints);
      tokenIds = List.copyOf(tokenIds);
    }

    @Override
    public String toString() {
      return "Issued[tokenIds=" + tokenIds + "]";
    }
  }

  private final TokenService tokens;
  private final ApprovalService approvals;
  private final LocalListener listener;

  public RunTokens(TokenService tokens, ApprovalService approvals, LocalListener listener) {
    this.tokens = tokens;
    this.approvals = approvals;
    this.listener = listener;
  }

  /** A token on each of {@code slugs}; when one can't be issued, those issued are revoked again. */
  public Issued issue(String runId, String issueSlug, String agentId, List<String> slugs) {
    List<AgentSession.Endpoint> endpoints = new ArrayList<>();
    List<String> ids = new ArrayList<>();
    try {
      for (String slug : slugs) {
        TokenService.Issued t = tokens.issue(slug, name(issueSlug, agentId), TTL_DAYS, "Development run " + runId);
        ids.add(t.id());
        endpoints.add(new AgentSession.Endpoint(slug, listener.origin() + "/mcp/" + slug, t.token()));
      }
    } catch (RuntimeException e) {
      revoke(ids, "The run could not start.");
      throw e;
    }
    return new Issued(endpoints, ids);
  }

  /** Revokes the tokens; one already revoked or removed with its endpoint is left as it is. */
  public void revoke(List<String> ids, String reason) {
    for (String id : ids) {
      try {
        tokens.revoke(id, reason);
      } catch (ProblemException e) {
        if (e.kind() != ProblemException.Kind.NOT_FOUND) throw e;
      }
    }
  }

  /** What the run's tokens wait for: requests a person approves or declines. */
  public List<ApprovalView> pending(List<String> ids) {
    return approvals.forPrincipals(ids);
  }

  public List<ApprovalView> delivery(List<String> ids) {
    List<ApprovalView> requests = new ArrayList<>(approvals.recentForTokens(ids, Env.STAGE));
    requests.addAll(approvals.recentForTokens(ids, Env.PROD));
    return requests;
  }

  /** {@code <issue>-<agent>-<4 random>}, at most 40 characters, as token names are. */
  static String name(String issueSlug, String agentId) {
    StringBuilder random = new StringBuilder();
    for (int i = 0; i < 4; i++) {
      random.append(ALPHABET.charAt(RANDOM.nextInt(ALPHABET.length())));
    }
    String tail = "-" + agentId + "-" + random;
    String head = issueSlug.length() > 40 - tail.length() ? issueSlug.substring(0, 40 - tail.length()) : issueSlug;
    head = head.replaceAll("-+$", "");
    return (head.isEmpty() ? "run" : head) + tail;
  }
}
