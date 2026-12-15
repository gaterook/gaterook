package com.gaterook.core.development;

import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.AgentMemories;
import com.gaterook.core.development.internal.run.RunWorkspace;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.run.WorkflowNotes;
import com.gaterook.core.development.internal.session.AgentSession.Endpoint;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.development.internal.session.SessionSink.PermissionAsk;
import com.gaterook.core.development.internal.session.SessionSink.PermissionDecision;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption;
import com.gaterook.core.endpoints.TokenService;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Taint;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Path;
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
import java.util.stream.Collectors;
import java.util.function.Function;
import java.util.function.Supplier;
import org.springframework.stereotype.Service;

/** Ticket access issued to one start of a managed agent. The provider credential stays inside Trackers. */
@Service
public final class RunTickets {

  public static final int MAX_COMMENT = 20_000;
  public static final int MAX_MEMORY_CONTENT = AgentMemories.MAX_TEXT;
  public static final int MAX_MEMORY_QUERY = AgentMemories.MAX_QUERY;
  public static final int MAX_WORKFLOW_NOTE = WorkflowNotes.MAX_TEXT;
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
  private final AgentMemories memories;
  private final WorkflowNotes workflows;
  private final Masker masker;

  public RunTickets(RunRows rows, Trackers trackers, LocalListener listener, Clock clock, TaskSkills skills,
      AgentMemories memories, WorkflowNotes workflows, Masker masker) {
    this.rows = rows;
    this.trackers = trackers;
    this.listener = listener;
    this.clock = clock;
    this.skills = skills;
    this.memories = memories;
    this.workflows = workflows;
    this.masker = masker;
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

  /** A client may withdraw a write up to dispatch, including while its permission is waiting. */
  private static final class WriteRequest {
    private final String operation;
    private boolean cancelled;
    private Thread waiting;

    WriteRequest(String operation) {
      this.operation = operation;
    }

    synchronized void cancel() {
      cancelled = true;
      if (waiting != null) {
        waiting.interrupt();
      }
    }

    synchronized void check() {
      if (cancelled) {
        throw ProblemException.conflict("Request cancelled", "The client cancelled this " + operation + ".");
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
    private final Map<String, WriteRequest> writes = new ConcurrentHashMap<>();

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

    public List<AgentMemory> searchMemories(String repository, String query, String issueKey) {
      synchronized (run) {
        DevelopmentRunEntity row = scope();
        return memories.search(row, repositoryNamed(row, repository), query, issueKey, AgentMemories.MAX_RESULTS);
      }
    }

    public AgentMemory storeMemory(String repository, String content, String requestId) {
      DevelopmentRunEntity initial = scope();
      RunRepository selected = repositoryNamed(initial, repository);
      if (content == null || content.isBlank() || content.codePointCount(0, content.length()) > MAX_MEMORY_CONTENT) {
        throw ProblemException.unprocessable("Invalid memory", "Provide a nonblank note of up to "
            + MAX_MEMORY_CONTENT + " characters.", "/content");
      }
      String safe = masker.text(content, new Taint(), MaskPolicy.SECRETS_ONLY).text();
      if (safe.codePointCount(0, safe.length()) > MAX_MEMORY_CONTENT) {
        throw ProblemException.unprocessable("Invalid memory", "The masked note exceeds " + MAX_MEMORY_CONTENT
            + " characters. Shorten it before saving.", "/content");
      }
      return write(requestId, "memory", true, false, () -> new PermissionAsk(run.nextId("store-memory"), RunItem.ToolKind.MCP,
          "Save a memory for " + Path.of(selected.folder()).getFileName(), safe, List.of(), List.of(
              new PermissionOption("allow", "Save memory", PermissionOption.Kind.ALLOW_ONCE),
              new PermissionOption("deny", "Decline", PermissionOption.Kind.REJECT_ONCE))), row -> {
        RunRepository current = repositoryNamed(row, repository);
        if (!selected.id().equals(current.id()) || !initial.getScopeKey().equals(row.getScopeKey())
            || !initial.getConnectionId().equals(row.getConnectionId())) {
          throw ProblemException.conflict("Scope changed", "Request the memory write again in the current repository.");
        }
        return memories.store(row, current, safe);
      });
    }

    /**
     * The workflow notes of this run's repositories, or of the one named by its worktree folder, masked again with the
     * secrets GateRook knows now. Every mode reads them, and a run needs no project for them: they are the
     * repository's.
     */
    public List<RepositoryWorkflow> workflowNotes(String repository) {
      DevelopmentRunEntity row = verifiedRun();
      List<RunRepository> all = RunWorkspace.repositories(row);
      List<RunRepository> chosen = repository == null ? all : List.of(repositoryNamed(row, repository));
      return chosen.stream().map(r -> RepositoryWorkflow.of(r, workflows.of(r.id()).stream().map(this::masked)
          .toList())).toList();
    }

    /**
     * Sets the note of {@code kind} for the repository named by its worktree folder, or the run's only one, or clears it
     * with an empty {@code text}. Ask me asks the person first; Edit in its worktree and Bypass permissions save it,
     * except that a note the person wrote is replaced or cleared in Edit only once they allow it: only Bypass
     * permissions changes it without them. The conversation says what changed.
     *
     * @return the note now, masked; {@code null} when there is none
     */
    public WorkflowNote saveWorkflowNote(String repository, String kind, String text, String requestId) {
      DevelopmentRunEntity initial = verifiedRun();
      RunRepository selected = repositoryNamed(initial, repository);
      String checked = WorkflowNotes.kind(kind);
      String kept = workflows.text(text, "/text");
      WorkflowNote current = workflows.get(selected.id(), checked);
      if (current == null ? kept == null : current.text().equals(kept)) {
        return current == null ? null : masked(current);
      }
      String folder = RepositoryWorkflow.folderName(selected);
      String note = WorkflowNote.title(checked) + " workflow note for " + folder;
      // A row that doesn't verify isn't used, but it may have been the person's: replacing it asks as theirs does.
      boolean unverified = current == null && workflows.stored(selected.id(), checked);
      boolean persons = current != null ? current.byPerson() : unverified;
      String was = current == null ? null : masked(current).text();
      String shown = kept == null ? (persons ? "Your note:\n" : "The note:\n") + was
          : was != null && persons ? "Your note:\n" + was + "\n\nNew note:\n" + kept : kept;
      return write(requestId, "workflow note", false, persons, () -> new PermissionAsk(run.nextId("workflow-note"),
          RunItem.ToolKind.MCP, (kept == null ? "Clear the " : current == null && !unverified ? "Save the "
              : "Replace the ") + note, shown, List.of(), List.of(
              new PermissionOption("allow", kept == null ? "Clear note" : "Save note", PermissionOption.Kind.ALLOW_ONCE),
              new PermissionOption("deny", "Decline", PermissionOption.Kind.REJECT_ONCE))), row -> {
        if (!selected.id().equals(repositoryNamed(row, repository).id())) {
          throw ProblemException.conflict("Scope changed", "Request the note again in the current repository.");
        }
        WorkflowNote saved = workflows.put(selected.id(), checked, current, kept, WorkflowNote.AGENT, row.getAgent(),
            row.getIssueKey(), row.getId());
        // The note as saved, quoted, so the person sees in the conversation what later tasks will read.
        run.notice(RunItem.Notice.Level.INFO, kept == null ? "Cleared the " + note + "." : "Saved the " + note + ":\n"
            + kept.lines().map(line -> line.isEmpty() ? ">" : "> " + line).collect(Collectors.joining("\n")));
        return saved == null ? null : masked(saved);
      });
    }

    private WorkflowNote masked(WorkflowNote note) {
      return new WorkflowNote(note.kind(), masker.text(note.text(), new Taint(), MaskPolicy.SECRETS_ONLY).text(),
          note.author(), note.agent(), note.issueKey(), note.runId(), note.updatedAt());
    }

    private RunRepository repositoryNamed(DevelopmentRunEntity row, String name) {
      List<RunRepository> repositories = RunWorkspace.repositories(row);
      if (name == null && repositories.size() == 1) return repositories.getFirst();
      return repositories.stream().filter(r -> Path.of(r.worktree()).getFileName().toString().equals(name))
          .findFirst().orElseThrow(() -> ProblemException.unprocessable("Repository",
              "Name a repository by its worktree folder in this task.", "/repository"));
    }

    public void cancelWrite(String requestId) {
      WriteRequest request = writes.get(requestId);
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
      return write(requestId, "comment", true, false, () -> new PermissionAsk(run.nextId("ticket-comment"), RunItem.ToolKind.MCP,
          "Add a comment to " + key, body, List.of(), List.of(
              new PermissionOption("allow", "Post comment", PermissionOption.Kind.ALLOW_ONCE),
              new PermissionOption("deny", "Decline", PermissionOption.Kind.REJECT_ONCE))), row -> {
        int masked = trackers.runComment(row.getConnectionId(), row.getScopeKey(), key, body);
        run.notice(RunItem.Notice.Level.INFO, "Added a comment to " + key + ".");
        return masked;
      });
    }

    /**
     * Acts once the run's mode allows it: Edit in its worktree and Bypass permissions act at once, and Ask me once the
     * person allows it. With {@code askInEdit} Edit in its worktree asks too, so only Bypass permissions acts without
     * the person. An answer counts only while the run keeps the mode it was asked in.
     *
     * @param project whether the write needs the run's project, as ticket comments and memories do
     */
    private <T> T write(String requestId, String operation, boolean project, boolean askInEdit,
        Supplier<PermissionAsk> prompt, Function<DevelopmentRunEntity, T> action) {
      WriteRequest request = new WriteRequest(operation);
      if (writes.putIfAbsent(requestId, request) != null) {
        throw ProblemException.conflict("Duplicate request", "Choose a new request ID for this " + operation + ".");
      }
      try {
        Mode approved = null;
        for (;;) {
          Mode asking;
          synchronized (run) {
            DevelopmentRunEntity row = project ? scope() : verifiedRun();
            Mode mode = Mode.of(row.getMode());
            if (approved != null && mode != approved) {
              throw ProblemException.conflict("Permissions changed", "Request the " + operation
                  + " again under the current run permissions.");
            }
            if (approved != null || mode == Mode.BYPASS || (mode == Mode.EDIT && !askInEdit)) {
              request.check();
              return action.apply(row);
            }
            if (mode != Mode.ASK && mode != Mode.EDIT) throw inactive();
            asking = mode;
          }
          // The person can stop the run or change its mode while this waits. Check the grant again afterwards.
          request.beginWait();
          PermissionDecision decision;
          try {
            decision = run.permission(prompt.get());
          } finally {
            request.endWait();
          }
          request.check();
          if (!decision.allowed()) {
            throw ProblemException.conflict("Request declined", "The requested " + operation + " was declined.");
          }
          approved = asking;
        }
      } finally {
        writes.remove(requestId, request);
      }
    }
  }
}
