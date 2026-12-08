package com.gaterook.core.development;

import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.run.Stage;
import com.gaterook.core.development.internal.run.StageReports;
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
import tools.jackson.databind.node.ObjectNode;

/** Ticket access issued to one start of a managed agent. The provider credential stays inside Trackers. */
@Service
public final class RunTickets {

  public static final int MAX_COMMENT = RunService.MAX_COMMENT;
  public static final String PATH = "/mcp/run/tickets";
  private static final String PREFIX = TokenService.NAMED_PREFIX + "run_";
  private static final SecureRandom RANDOM = new SecureRandom();
  private static final Duration TTL = Duration.ofDays(7);

  /**
   * Who holds a run's ticket access: the session that works on the task, or a separate session of one of its stages
   * (the review of its plan, its test plan, one of the three checks of the work) that may only read and report its
   * stage. A separate session's {@code stage} and {@code part} are where its result is kept.
   */
  public enum Role {
    MAIN(null, null, null),
    PLAN_REVIEW(Stage.PLAN_REVIEW, "main", "plan-review"),
    TEST_PLAN(Stage.TEST_PLAN, "main", "test-plan"),
    TESTS(Stage.CHECKS, "tests", "tests"),
    CODE_REVIEW(Stage.CHECKS, "code-review", "code-review"),
    SECURITY(Stage.CHECKS, "security", "security");

    private final Stage stage;
    private final String part;
    private final String folder;

    Role(Stage stage, String part, String folder) {
      this.stage = stage;
      this.part = part;
      this.folder = folder;
    }

    public Stage stage() {
      return stage;
    }

    public String part() {
      return part;
    }

    /** The name of its private folder and of its session, after the run's id. */
    public String folder() {
      return folder;
    }

    /** The three checks of the work, in the order the pages show them. */
    public static final List<Role> CHECKS = List.of(TESTS, CODE_REVIEW, SECURITY);

    /** Whether it checks the work and may read what the run changed. */
    public boolean checks() {
      return stage == Stage.CHECKS;
    }
  }

  /** A tool through which a session reports its stage to GateRook: its name, what it says and its input schema. */
  public record ReportTool(String name, String description, ObjectNode schema) {}

  /** Live accesses by their token's digest; a run has at most one of each role. */
  private final Map<String, Access> sessions = new ConcurrentHashMap<>();

  /** The report tools {@code role} may call, in the order a run uses them. */
  public static List<ReportTool> reportTools(Role role) {
    return (switch (role) {
      case MAIN -> StageReports.MAIN_TOOLS;
      case PLAN_REVIEW -> StageReports.REVIEW_TOOLS;
      case TEST_PLAN -> StageReports.TEST_PLAN_TOOLS;
      case TESTS, CODE_REVIEW, SECURITY -> StageReports.CHECK_TOOLS;
    }).stream()
        .map(name -> new ReportTool(name, StageReports.description(name), StageReports.schema(name))).toList();
  }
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

  List<Endpoint> endpoints(ActiveRun run, List<Endpoint> selected) {
    List<Endpoint> result = new ArrayList<>(selected);
    result.add(issue(run, Role.MAIN));
    return List.copyOf(result);
  }

  /** The ticket server for a separate session of one of the run's stages, in place of an earlier one's. */
  Endpoint stage(ActiveRun run, Role role) {
    return issue(run, role);
  }

  private Endpoint issue(ActiveRun run, Role role) {
    byte[] bytes = new byte[32];
    RANDOM.nextBytes(bytes);
    String token = PREFIX + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    synchronized (run) {
      if (run.ending() || !ActiveRun.UNFINISHED.contains(run.state())) {
        throw inactive();
      }
      sessions.values().removeIf(a -> a.run == run && a.role == role);
      String digest = TokenService.hash(token);
      sessions.put(digest, new Access(run, role, digest, clock.instant().plus(TTL)));
    }
    return Endpoint.tickets(listener.origin() + PATH, token);
  }

  void close(ActiveRun run) {
    sessions.values().removeIf(a -> a.run == run);
  }

  /** Ends the access of a separate session of one of the run's stages. */
  void closeStage(ActiveRun run, Role role) {
    sessions.values().removeIf(a -> a.run == run && a.role == role);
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
    private final Role role;
    private final String digest;
    private final Instant expires;
    private final Map<String, CommentRequest> comments = new ConcurrentHashMap<>();

    private Access(ActiveRun run, Role role, String digest, Instant expires) {
      this.run = run;
      this.role = role;
      this.digest = digest;
      this.expires = expires;
    }

    public String runId() {
      return run.id();
    }

    /** Whose access this is: the tools it may call follow from it. */
    public Role role() {
      return role;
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

    void authorizeVerification(VerificationEvidence.Check check) {
      Mode mode = Mode.of(verifiedRun().getMode());
      if (!mode.id().equals(check.mode()) || role != Role.MAIN || mode == Mode.PLAN) throw inactive();
      if (mode == Mode.ASK) {
        var decision = run.permission(new PermissionAsk(run.nextId("task-check"), RunItem.ToolKind.MCP,
            "Run a local task check", check.command(), List.of(), List.of(
                new PermissionOption("allow", "Run once", PermissionOption.Kind.ALLOW_ONCE),
                new PermissionOption("deny", "Decline", PermissionOption.Kind.REJECT_ONCE))));
        if (!decision.allowed()) throw ProblemException.conflict("Check declined", "This check was declined.");
      }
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
          if (mode == Mode.PLAN) {
            throw ProblemException.conflict("Plan only", "Switch the run out of Plan only to publish a comment.");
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
