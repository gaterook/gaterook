package com.gaterook.core.development;

import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.session.AgentSession.Endpoint;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.development.internal.session.SessionSink.PermissionAsk;
import com.gaterook.core.development.internal.session.SessionSink.PermissionDecision;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption;
import com.gaterook.core.endpoints.TokenService;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.ProblemException;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.stereotype.Service;

/** Ticket access issued to one start of a managed agent. The provider credential stays inside Trackers. */
@Service
public final class RunTickets {

  public static final int MAX_COMMENT = 20_000;
  public static final String PATH = "/mcp/run/tickets";
  private static final String PREFIX = TokenService.NAMED_PREFIX + "run_";
  private static final SecureRandom RANDOM = new SecureRandom();
  private static final Duration TTL = Duration.ofDays(7);

  private final Map<String, Access> sessions = new ConcurrentHashMap<>();

  private final RunRows rows;
  private final Trackers trackers;
  private final LocalListener listener;
  private final Clock clock;
  private final TaskSkills skills;

  public RunTickets(RunRows rows, Trackers trackers, LocalListener listener, Clock clock, TaskSkills skills) {
    this.rows = rows;
    this.trackers = trackers;
    this.listener = listener;
    this.clock = clock;
    this.skills = skills;
  }

  List<Endpoint> endpoints(ActiveRun run, List<Endpoint> selected, boolean turboCode) {
    List<Endpoint> result = new ArrayList<>(selected);
    result.add(issue(run, turboCode));
    return List.copyOf(result);
  }

  private Endpoint issue(ActiveRun run, boolean turboCode) {
    byte[] bytes = new byte[32];
    RANDOM.nextBytes(bytes);
    String token = PREFIX + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    synchronized (run) {
      if (run.ending() || !ActiveRun.UNFINISHED.contains(run.state())) {
        throw inactive();
      }
      sessions.values().removeIf(a -> a.run == run);
      String digest = TokenService.hash(token);
      sessions.put(digest, new Access(run, digest, clock.instant().plus(TTL)));
    }
    return new Endpoint(Endpoint.TICKET_SERVER, listener.origin() + PATH, token, turboCode);
  }

  void close(ActiveRun run) {
    sessions.values().removeIf(a -> a.run == run);
  }

  public Optional<Access> authenticate(String token) {
    if (token == null || token.length() != PREFIX.length() + 43 || !token.startsWith(PREFIX)) {
      return Optional.empty();
    }
    return Optional.ofNullable(sessions.get(TokenService.hash(token))).filter(Access::live);
  }

  private static ProblemException inactive() {
    return ProblemException.conflict("Ticket access ended", "Resume the task to get fresh ticket access.");
  }

  /** A client may withdraw a comment up to its dispatch to the tracker, including while its permission is waiting. */
  private static final class CommentRequest {
    private boolean cancelled;
    private Thread waiting;

    synchronized void cancel() {
      cancelled = true;
      if (waiting != null) {
        waiting.interrupt();
      }
    }

    synchronized void check() {
      if (cancelled) {
        throw ProblemException.conflict("Comment cancelled", "The client cancelled this comment.");
      }
    }

    synchronized void beginWait() {
      check();
      waiting = Thread.currentThread();
    }

    synchronized void endWait() {
      waiting = null;
      if (cancelled) {
        Thread.interrupted();
      }
    }
  }

  /** A request bound to the authenticated run. The caller supplies neither the connection nor the project. */
  public final class Access {
    private final ActiveRun run;
    private final String digest;
    private final Instant expires;
    private final Map<String, CommentRequest> comments = new ConcurrentHashMap<>();

    private Access(ActiveRun run, String digest, Instant expires) {
      this.run = run;
      this.digest = digest;
      this.expires = expires;
    }

    public boolean turboEnabled() {
      return verifiedRun().getTurboConcurrency() != null;
    }

    public String runId() {
      return run.id();
    }

    /** The live run this access was issued to; the caller checks {@link #verifiedRun} first. */
    ActiveRun activeRun() {
      return run;
    }

    private boolean live() {
      return sessions.get(digest) == this && !run.ending() && ActiveRun.UNFINISHED.contains(run.state())
          && clock.instant().isBefore(expires);
    }

    /** The run's row while this access is live and the run's mode is the one its broker applies. */
    DevelopmentRunEntity verifiedRun() {
      if (!live()) {
        throw inactive();
      }
      DevelopmentRunEntity row = rows.get(run.id());
      if (!rows.verified(row)) {
        throw RunRows.changedOutside();
      }
      if (!ActiveRun.UNFINISHED.contains(row.getState()) || run.broker().mode() == null
          || Mode.of(row.getMode()) != run.broker().mode()) {
        throw inactive();
      }
      return row;
    }

    private DevelopmentRunEntity scope() {
      DevelopmentRunEntity row = verifiedRun();
      if (row.getScopeKey() == null || row.getScopeKey().isBlank()) throw inactive();
      return row;
    }

    public IssuePage list(String query, String cursor) {
      DevelopmentRunEntity row = scope();
      return trackers.runIssues(row.getConnectionId(), row.getScopeKey(), query, cursor);
    }

    public Issue get(String key) {
      DevelopmentRunEntity row = scope();
      return trackers.runIssue(row.getConnectionId(), row.getScopeKey(), key);
    }

    public List<TaskSkills.Skill> listSkills(String query) {
      verifiedRun();
      var catalog = skills.snapshot().catalog();
      if (query.isBlank()) return catalog;
      String term = query.strip().toLowerCase(Locale.ROOT);
      return catalog.stream().filter(skill -> List.of(skill.name(), skill.id(), skill.provider(), skill.description()).stream()
          .anyMatch(text -> text.toLowerCase(Locale.ROOT).contains(term))).toList();
    }

    public String skillInstructions(String id, String reference) {
      verifiedRun();
      var catalog = skills.snapshot();
      return reference == null ? catalog.prompt(List.of(id)) : catalog.reference(id, reference);
    }

    public void cancelComment(String requestId) {
      CommentRequest request = comments.get(requestId);
      if (request != null) {
        request.cancel();
      }
    }

    public int comment(String key, String body, String requestId) {
      if (key == null || key.isBlank() || key.length() > 160 || body == null || body.isBlank()
          || body.length() > MAX_COMMENT) {
        throw ProblemException.unprocessable("Invalid comment", "Provide a ticket key and a comment of up to "
            + MAX_COMMENT + " characters.", null);
      }
      CommentRequest request = new CommentRequest();
      if (comments.putIfAbsent(requestId, request) != null) {
        throw ProblemException.conflict("Duplicate request", "Choose a new request ID for this comment.");
      }
      try {
        return comment(key, body, request);
      } finally {
        comments.remove(requestId, request);
      }
    }

    private int comment(String key, String body, CommentRequest request) {
      boolean approved = false;
      for (;;) {
        synchronized (run) {
          DevelopmentRunEntity row = scope();
          Mode mode = Mode.of(row.getMode());
          if (approved && mode != Mode.ASK) {
            throw ProblemException.conflict("Permissions changed", "Request the comment again under the current run permissions.");
          }
          if (mode == Mode.EDIT || mode == Mode.BYPASS || mode == Mode.ASK && approved) {
            request.check();
            int masked = trackers.runComment(row.getConnectionId(), row.getScopeKey(), key, body);
            run.notice(RunItem.Notice.Level.INFO, "Added a comment to " + key + ".");
            return masked;
          }
          if (mode != Mode.ASK) {
            throw inactive();
          }
        }
        // The person can stop the run or change its mode while this waits. Check the live grant again afterwards.
        request.beginWait();
        PermissionDecision decision;
        try {
          decision = run.permission(new PermissionAsk(run.nextId("ticket-comment"), RunItem.ToolKind.MCP,
              "Add a comment to " + key, body, List.of(), List.of(
                  new PermissionOption("allow", "Post comment", PermissionOption.Kind.ALLOW_ONCE),
                  new PermissionOption("deny", "Decline", PermissionOption.Kind.REJECT_ONCE))));
        } finally {
          request.endWait();
        }
        request.check();
        if (!decision.allowed()) {
          throw ProblemException.conflict("Comment declined", "The requested ticket comment was declined.");
        }
        approved = true;
      }
    }
  }
}
