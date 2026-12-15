package com.gaterook.core.development;

import com.gaterook.core.development.internal.DisplayPaths;
import com.gaterook.core.development.internal.git.PullState;
import com.gaterook.core.development.internal.tracker.IssueTracker;
import com.gaterook.core.development.internal.tracker.Link;
import com.gaterook.core.development.internal.tracker.Problems;
import com.gaterook.core.development.internal.tracker.RunOptions;
import com.gaterook.core.development.internal.tracker.TrackerConnections;
import com.gaterook.core.development.internal.tracker.TrackerException;
import com.gaterook.core.development.internal.tracker.TicketFieldCache;
import com.gaterook.core.development.internal.tracker.TrackerIssueCache;
import com.gaterook.core.development.internal.tracker.TrackerRegistry;
import com.gaterook.core.development.internal.tracker.TrackerScopes;
import com.gaterook.core.development.internal.tracker.TrackerSignIns;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.Taint;
import com.google.common.util.concurrent.Striped;
import java.nio.file.Path;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Locale;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.Lock;
import java.util.function.BiFunction;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;

/**
 * The issue trackers of Development: what can be connected, the connections, the issues of one connection or of all of
 * them, issue creation and authorized changes of status. Every call names its connection; a call made for one
 * connection is made through that connection's address and token and no other.
 *
 * <p>What reaches a tracker is cleaned here first: the summary, the description and a comment go through the core's
 * masker (secrets always), so a token pasted into an issue never leaves the computer, and pictures are checked to be
 * what they say. Nothing returned holds a token.
 */
@Service
public class Trackers {

  /** A kind of tracker that can be connected. */
  public record Kind(String kind, String label, Capabilities capabilities, ConnectForm connectForm) {}

  /**
   * A project or repository with what was set for it. {@code folder} is the real path of its code on this computer,
   * {@code folderDisplay} the same written from the home folder ({@code ~/code/api}); {@code version} is {@code null}
   * until the first save.
   */
  public record ScopeView(String key, String name, String folder, String baseBranch, String defaultAgent,
      String defaultAccountId, Long version, String folderDisplay, List<FolderView> folders, List<RuleView> rules,
      WorkflowsView workflows) {}

  public record FolderView(String id, String folder, String folderDisplay, String baseBranch) {}

  /** A rule for agents on a project, with the task it came from ({@code from}, or {@code null}) and when. */
  public record RuleView(String id, String text, String from, Instant at) {}

  /**
   * A project's delivery workflows in the person's words: what Request staging ({@code stage}) and Request production
   * ({@code prod}) send after GateRook's own instruction; {@code null} where none is described.
   */
  public record WorkflowsView(String stage, String prod) {
    static WorkflowsView of(TrackerScopes.Workflows workflows) {
      return new WorkflowsView(workflows.stage(), workflows.prod());
    }
  }

  /** Exactly one of a saved folder id in this scope and a new native picker grant. */
  public record FolderChoice(String id, String folderToken, String baseBranch) {}

  public record BranchList(List<String> branches, String defaultBranch, FolderView folder) {}

  /** A picture as the renderer sends it: base64 of the file. */
  public record ImageInput(String mimeType, String data) {
    @Override
    public String toString() {
      return "ImageInput[" + mimeType + "]";
    }
  }

  /** A new issue: what the tracker made, how many values the masker replaced and what the tracker didn't do. */
  public record Created(IssueRef ref, String url, int masked, List<String> warnings, List<Integer> unconfirmedImageIndexes) {
    public Created(IssueRef ref, String url, int masked, List<String> warnings) {
      this(ref, url, masked, warnings, List.of());
    }
  }

  /** A small raster image read for an assignee through the issue's tracker connection. */
  public record Avatar(String mimeType, byte[] data) {}

  public Avatar avatar(String connectionId, String id) {
    return connections.avatar(connectionId, id);
  }

  /** Pictures: at most this many, each this large when decoded, in all. */
  public static final int MAX_IMAGES = 5;
  public static final int MAX_IMAGE_BYTES = 5 * 1024 * 1024;
  public static final int MAX_IMAGES_BYTES = 15 * 1024 * 1024;

  private static final int MAX_QUERY = 200;

  private final TrackerRegistry registry;
  private final TrackerConnections connections;
  private final TrackerScopes scopes;
  private final TrackerIssueCache issueCache;
  private final TicketFieldCache ticketFields;
  private final TrackerSignIns signIns;
  private final Masker masker;
  private final EventBus events;
  /** One change of an issue at a time: a status or a field. */
  private final Striped<Lock> issueLocks = Striped.lazyWeakLock(64);
  /** How many changes GateRook made to each issue since the core started, by {@link #issueId}. */
  private final Map<String, Long> issueChanges = new ConcurrentHashMap<>();
  /** The folder paths are shown from. */
  private final Path userHome;

  public Trackers(TrackerRegistry registry, TrackerConnections connections, TrackerScopes scopes,
      TrackerSignIns signIns, TrackerIssueCache issueCache, TicketFieldCache ticketFields, Masker masker,
      EventBus events, @Value("${gateway.development.user-home:${user.home}}") String userHome) {
    this.registry = registry;
    this.connections = connections;
    this.scopes = scopes;
    this.signIns = signIns;
    this.issueCache = issueCache;
    this.ticketFields = ticketFields;
    this.masker = masker;
    this.events = events;
    this.userHome = Path.of(userHome);
  }

  // ── Kinds and connections ───────────────────────────────────────────────────────────────────────────────────

  public List<Kind> kinds() {
    return registry.all().stream().map(t -> new Kind(t.kind(), t.label(), t.capabilities(), signIns.connectForm(t)))
        .toList();
  }

  public List<ConnectionView> connections() {
    return connections.list();
  }

  public ConnectionView connection(String id) {
    return connections.get(id);
  }

  /** @param answers the connect form's answers except the token, which is {@code token} and is zeroed here */
  public ConnectionView connect(String kind, String name, String baseUrl, boolean allowPrivate,
      Map<String, String> answers, char[] token) {
    return connections.connect(kind, name, baseUrl, allowPrivate, answers, token);
  }

  public ConnectionView update(String id, long version, String name, Boolean allowPrivate,
      Map<String, String> answers) {
    return connections.update(id, version, name, allowPrivate, answers);
  }

  public ConnectionView replaceCredential(String id, char[] token, String reason) {
    return connections.replaceCredential(id, token, reason);
  }

  public void disconnect(String id, String reason) {
    connections.disconnect(id, reason);
  }

  // ── Sign-in in the browser ──────────────────────────────────────────────────────────────────────────────────

  /** Starts "Sign in with Atlassian" or "Sign in with GitHub" for a new connection of {@code kind}. */
  public SignInView startSignIn(String kind) {
    return signIns.start(kind);
  }

  /** Starts a sign-in again for a connection signed in in the browser: the same account and site keep it. */
  public SignInView signInAgain(String connectionId) {
    return signIns.again(connectionId);
  }

  public SignInView signIn(String flowId) {
    return signIns.view(flowId);
  }

  public SignInView chooseSite(String flowId, String cloudId) {
    return signIns.chooseSite(flowId, cloudId);
  }

  public void cancelSignIn(String flowId) {
    signIns.cancel(flowId);
  }

  /** The page Electron main opens for a sign-in; never handed to the renderer. */
  public String signInPage(String flowId) {
    return signIns.authorizationUrl(flowId);
  }

  /** The origin of a connection's web pages ({@code https://acme.atlassian.net}): Electron main checks links. */
  public String webOrigin(String connectionId) {
    return connections.webOrigin(connectionId);
  }

  // ── Projects and repositories ───────────────────────────────────────────────────────────────────────────────

  /** What the tracker lists plus what was set for each; settings of a place that is no longer listed are kept apart. */
  public List<ScopeView> scopes(String connectionId) {
    List<TrackerScope> listed = call(connectionId, IssueTracker::scopes);
    Map<String, TrackerScopes.Settings> set = scopes.of(connectionId);
    List<ScopeView> out = new ArrayList<>();
    for (TrackerScope scope : listed) {
      TrackerScopes.Settings s = set.get(scope.key());
      out.add(scopeView(scope.key(), scope.name(), s));
    }
    return out;
  }

  /**
   * @param folderToken a grant of the folder the person picked ({@code project-folder}); {@code null} keeps it
   * @param rules       the ids of the rules for agents to keep; {@code null} keeps them all
   * @param workflows   both delivery workflows as they are to be, a blank one removed; {@code null} keeps them
   */
  public ScopeView saveScope(String connectionId, String scope, String folderToken, String baseBranch,
      String defaultAgent, String defaultAccountId, Long version, List<FolderChoice> folders, List<String> rules,
      WorkflowsView workflows) {
    connections.open(connectionId);
    TrackerScopes.Settings s = scopes.save(connectionId, scope, folderToken, baseBranch, defaultAgent,
        defaultAccountId, version, folders, rules,
        workflows == null ? null : new TrackerScopes.Workflows(workflows.stage(), workflows.prod()));
    return scopeView(s.scopeKey(), s.scopeKey(), s);
  }

  /**
   * Sets the staging ({@code stage}) or production ({@code prod}) workflow of a project from a task's Delivery
   * section. See {@link TrackerScopes#saveWorkflow}.
   *
   * @param previous the workflow the page read, {@code null} when none
   */
  public WorkflowsView saveWorkflow(String connectionId, String scope, String env, String text, String previous) {
    connections.open(connectionId);
    return WorkflowsView.of(scopes.saveWorkflow(connectionId, scope, env, text, previous));
  }

  /**
   * Whether the connection is there and verifies, as a save of its projects' settings needs: a run outlives its
   * connection, and the connection's project settings go with it.
   */
  public boolean usable(String connectionId) {
    try {
      connections.open(connectionId);
      return true;
    } catch (ProblemException gone) {
      return false;
    }
  }

  /**
   * Adds the rule a task's retrospective suggested to the rules for agents of the task's project, which every new run
   * on it gets in its first message. See {@link TrackerScopes#addRule}.
   *
   * @return whether it was added: {@code false} when the project already had it
   */
  public boolean addRule(String connectionId, String scope, String rule, String from, Instant at) {
    connections.open(connectionId);
    return scopes.addRule(connectionId, scope, rule, from, at);
  }

  private ScopeView scopeView(String key, String name, TrackerScopes.Settings set) {
    List<FolderView> folders = folderViews(set);
    FolderView primary = folders.isEmpty() ? null : folders.getFirst();
    return set == null ? new ScopeView(key, name, null, null, null, null, null, null, List.of(), List.of(),
        WorkflowsView.of(TrackerScopes.Workflows.NONE))
        : new ScopeView(key, name, primary == null ? null : primary.folder(), set.baseBranch(), set.defaultAgent(),
            set.defaultAccountId(), set.version(), primary == null ? null : primary.folderDisplay(), folders,
            set.rules().stream().map(r -> new RuleView(r.id(), r.text(), r.from(), r.at())).toList(),
            WorkflowsView.of(set.workflows()));
  }

  List<FolderView> folderViews(TrackerScopes.Settings set) {
    return set == null ? List.of() : set.folders().stream().map(this::folderView).toList();
  }

  FolderView folderView(TrackerScopes.Folder folder) {
    return new FolderView(folder.id(), folder.path(), DisplayPaths.display(Path.of(folder.path()), userHome),
        folder.baseBranch());
  }

  public BranchList branches(String connectionId, String scope, String id, String token) {
    connections.open(connectionId);
    TrackerScopes.FolderBranches list = scopes.branches(connectionId, scope, id, token);
    return new BranchList(list.choices().branches(), list.choices().defaultBranch(), folderView(list.folder()));
  }

  /** The project or repository an issue of the connection lives in ({@code PAY} for {@code PAY-311}), or null. */
  public String scopeOf(String connectionId, String key) {
    return call(connectionId, (tracker, link) -> tracker.scopeOf(key));
  }

  // ── Issues ──────────────────────────────────────────────────────────────────────────────────────────────────

  /** Which issues a list holds. */
  public enum IssueList {
    /** The open issues assigned to the account. */
    MINE,
    /** The issues matching the query. */
    ALL,
    /** The open issues nobody is assigned to, matching the query. */
    UNASSIGNED,
    /** Issues whose workflow status is Released. */
    RELEASED,
    /** The done issues assigned to the account, or the done ones of its saved filter. */
    DONE
  }

  /** {@link #issues(String, IssueList, String, String, IssueSort)} of {@link IssueList#MINE} or {@link IssueList#ALL}. */
  public IssuePage issues(String connectionId, boolean mine, String query, String cursor) {
    return issues(connectionId, mine ? IssueList.MINE : IssueList.ALL, query, cursor, IssueSort.UPDATED);
  }

  /**
   * One page of issues.
   *
   * @param connectionId one connection, or {@code null} for every connection, merged by time of change (no cursor)
   * @param list         which issues ({@code query} is ignored for {@link IssueList#MINE})
   */
  public IssuePage issues(String connectionId, IssueList list, String query, String cursor, IssueSort sort) {
    String text = queryText(query);
    if (connectionId != null && !connectionId.isBlank()) {
      try {
        return refreshIssues(connectionId, list, text, blank(cursor), sort);
      } catch (TrackerException e) {
        throw Problems.of(e);
      }
    }
    if (cursor != null && !cursor.isBlank()) {
      throw ProblemException.unprocessable("Choose a connection", "A list of every connection has no next page.",
          "/cursor");
    }
    List<Issue> all = new ArrayList<>();
    List<String> failed = new ArrayList<>();
    for (ConnectionView connection : connections.list()) {
      if ("changed".equals(connection.state())) {
        failed.add("A connection changed outside GateRook");
        continue;
      }
      String id = connection.id();
      try {
        all.addAll(refreshIssues(id, list, text, null, sort).items());
      } catch (TrackerException e) {
        if (e.kind() == TrackerException.Kind.UNAVAILABLE || e.kind() == TrackerException.Kind.LIMITED) {
          try {
            all.addAll(issueCache.read(connections.get(id), list, text, sort).items());
          } catch (ProblemException unavailable) {
            // The connection changed or was removed while its upstream request was pending.
          }
        }
        failed.add(connection.name());
      } catch (ProblemException e) {
        failed.add(connection.name());
      }
    }
    all.sort(sort.byDate());
    return new IssuePage(all, null, failed);
  }

  private IssuePage refreshIssues(String id, IssueList list, String text, String cursor, IssueSort sort) {
    TrackerConnections.Opened opened = connections.open(id);
    var read = issueCache.begin(id, opened.version(), list, text, sort);
    try {
      IssuePage fetched = page(opened.tracker(), opened.link(), list, text, cursor, sort);
      issueCache.save(read, cursor, fetched);
      return fetched;
    } catch (TrackerException e) {
      if (e.kind() == TrackerException.Kind.REJECTED || e.kind() == TrackerException.Kind.NOT_FOUND) {
        issueCache.refused(read);
      }
      throw e;
    }
  }

  /** A null sync time distinguishes a list never fetched from a known empty list. */
  public record CachedIssues(List<Issue> items, Instant syncedAt) {
    public static final CachedIssues EMPTY = new CachedIssues(List.of(), null);
  }

  public CachedIssues cachedIssues(String connectionId, IssueList list, String query, IssueSort sort) {
    String text = queryText(query);
    if (connectionId != null && !connectionId.isBlank()) {
      return issueCache.read(connections.get(connectionId), list, text, sort);
    }
    List<Issue> all = new ArrayList<>();
    Instant oldest = null;
    for (ConnectionView connection : connections.list()) {
      if (!"connected".equals(connection.state())) continue;
      CachedIssues saved = issueCache.read(connection, list, text, sort);
      all.addAll(saved.items());
      if (saved.syncedAt() != null && (oldest == null || saved.syncedAt().isBefore(oldest))) oldest = saved.syncedAt();
    }
    all.sort(sort.byDate());
    return new CachedIssues(all, oldest);
  }

  private static String queryText(String query) {
    String text = query == null ? "" : query.strip();
    if (text.length() > MAX_QUERY) {
      throw ProblemException.unprocessable("Search too long", "Search for at most 200 characters.", "/q");
    }
    return text;
  }

  private static IssuePage page(IssueTracker tracker, com.gaterook.core.development.internal.tracker.Link link,
      IssueList list, String text, String cursor, IssueSort sort) {
    return switch (list) {
      case MINE -> tracker.myIssues(link, cursor, sort);
      case ALL -> tracker.search(link, text, cursor, sort);
      case UNASSIGNED -> tracker.unassigned(link, text, cursor, sort);
      case RELEASED -> tracker.released(link, text, cursor, sort);
      case DONE -> tracker.doneIssues(link, cursor, sort);
    };
  }

  public ConnectionView saveIssueFilter(String id, long version, String jql) {
    String filter = jql == null ? null : jql.strip();
    if (filter != null && (filter.isEmpty() || filter.length() > 2000
        || filter.chars().anyMatch(c -> Character.isISOControl(c) && c != '\n' && c != '\r' && c != '\t'))) {
      throw ProblemException.unprocessable("Invalid JQL", "Enter a query of up to 2,000 characters.", "/jql");
    }
    call(id, (tracker, link) -> {
      tracker.validateIssueFilter(link, filter);
      return null;
    });
    return connections.saveIssueFilter(id, version, filter);
  }

  public Issue issue(String connectionId, String key) {
    return call(connectionId, (tracker, link) -> tracker.get(link, key));
  }

  /**
   * How many changes GateRook made to the issue since the core started: its status, a field, a comment. One made
   * through the ticket system itself isn't counted. A read of the issue made before a change shows that it is stale.
   */
  public long issueChanges(String connectionId, String key) {
    return issueChanges.getOrDefault(issueId(connectionId, key), 0L);
  }

  /** Counted once the ticket system answered, or failed to: a read made meanwhile may have seen the change or not. */
  private void changed(String connectionId, String key) {
    issueChanges.merge(issueId(connectionId, key), 1L, Long::sum);
  }

  private static String issueId(String connectionId, String key) {
    return connectionId + "/" + key.toLowerCase(Locale.ROOT);
  }

  /** Additional tracker fields for the person's issue reader, loaded only when opened. */
  public record IssueDetails(String acceptanceCriteria, List<IssueContext.Comment> comments,
      List<IssueContext.Image> images, List<String> leftOut) {}

  public IssueDetails issueDetails(String connectionId, String key) {
    IssueContext details = context(connectionId, key, Set.of(RunOptions.ACCEPTANCE_CRITERIA, RunOptions.COMMENTS,
        RunOptions.IMAGES));
    return new IssueDetails(details.acceptanceCriteria(), details.comments(), details.images(), details.leftOut());
  }

  public List<IssueTransition> transitions(String connectionId, String key) {
    return call(connectionId, (tracker, link) -> tracker.statusChoices(link, key).transitions());
  }

  /** The target identity and connection revision behind a status choice made by the person. */
  public record StatusSelection(long version, IssueTracker.StatusTarget target, String from, IssueTransition move) {}

  public StatusSelection selectStatus(String connectionId, String key, String id, String from, String to) {
    try {
      return selection(connections.open(connectionId), key, id, from, to);
    } catch (TrackerException e) {
      throw Problems.of(e);
    }
  }

  public StatusSelection startSelection(String connectionId, String key, String desired) {
    TrackerConnections.Opened opened = connections.open(connectionId);
    try {
      IssueTracker.StatusChoices choices = opened.tracker().statusChoices(opened.link(), key);
      if (desired.equalsIgnoreCase(choices.currentStatus())
          || "github".equals(opened.tracker().kind()) && !"Open".equals(choices.currentStatus())) return null;
      IssueTransition move = choices.transitions().stream().filter(t -> desired.equalsIgnoreCase(t.status()))
          .findFirst().orElseThrow(() -> ProblemException.conflict("Transition unavailable",
              "No transition from " + choices.currentStatus() + " to " + desired + " is available."));
      return new StatusSelection(opened.version(), choices.target(), choices.currentStatus(), move);
    } catch (TrackerException e) {
      throw Problems.of(e);
    }
  }

  private StatusSelection selection(TrackerConnections.Opened opened, String key, String id, String from, String to) {
    if (id == null || id.isBlank() || id.length() > 64 || from == null || from.isBlank()
        || from.length() > 64 || (to != null && (to.isBlank() || to.length() > 64))) {
      throw ProblemException.unprocessable("Invalid transition", "Choose a transition for the current status.", null);
    }
    IssueTracker.StatusChoices choices = opened.tracker().statusChoices(opened.link(), key);
    if (!from.equals(choices.currentStatus())) {
      throw ProblemException.conflict("The issue status has changed", "Refresh the task and choose a status again.");
    }
    IssueTransition move = choices.transitions().stream().filter(t -> id.equals(t.id())).findFirst()
        .orElseThrow(() -> ProblemException.conflict("Transition unavailable", "Choose an available status."));
    if (to != null && !to.equals(move.status())) {
      throw ProblemException.conflict("Transition changed", "The destination changed. Choose a status again.");
    }
    return new StatusSelection(opened.version(), choices.target(), from, move);
  }

  public IssueTransition applySelectedStatus(String connectionId, String key, StatusSelection expected) {
    if (key == null || key.isBlank()) throw ProblemException.unprocessable("Missing issue", "Choose a task.", "/key");
    Lock lock = issueLocks.get(connectionId + "/" + key.toLowerCase(Locale.ROOT));
    lock.lock();
    try {
      TrackerConnections.Opened opened = connections.open(connectionId);
      StatusSelection current = selection(opened, key, expected.move().id(), expected.from(), expected.move().status());
      if (!expected.equals(current)) {
        throw ProblemException.conflict("Transition changed", "The issue or its connection changed. Choose a status again.");
      }
      try {
        opened.tracker().applyStatus(opened.link(), current.target(), current.move());
      } finally {
        changed(connectionId, key);
      }
      issueCache.statusChanged(connectionId, key, current.move());
      events.publish("development.issue-status", JsonNodeFactory.instance.objectNode()
          .put("connectionId", connectionId).put("key", key));
      return current.move();
    } catch (TrackerException e) {
      throw Problems.of(e);
    } finally {
      lock.unlock();
    }
  }

  // ── Changing an issue's fields ──────────────────────────────────────────────────────────────────────────────

  private static final Pattern FIELD_ID = Pattern.compile("[A-Za-z][A-Za-z0-9_]{0,63}");
  private static final int MAX_PEOPLE_QUERY = 100;
  /** The problem type of a change refused because the field changed in the tracker after the person read it. */
  public static final String FIELD_CHANGED = "urn:gaterook:development:issue-field-changed";

  /** What the person may change in the issue and the values it has now, read fresh from its tracker. */
  public IssueFields issueFields(String connectionId, String key) {
    return call(connectionId, (tracker, link) -> tracker.fieldChoices(link, key, null).fields());
  }

  /**
   * A field after a change: its value as the tracker has it now ({@code null} when it couldn't be read back, though
   * the change was made) and how many values the masker replaced in the text that was sent.
   */
  public record FieldEdited(IssueFields.Field field, int masked, List<String> warnings) {}

  /**
   * Sets one field of the issue to {@code to}, as the person chose it from {@code from}, the value they saw. The field
   * and its value are read fresh first: a field the edit screen no longer offers, a value that changed in between and
   * a choice the field doesn't offer are refused, and so is the issue once its key names another. The text is masked
   * (secrets always) before it leaves the computer. Changes of one issue, its status too, are made one at a time.
   */
  public FieldEdited editIssueField(String connectionId, String key, String fieldId, JsonNode from, JsonNode to) {
    return editIssueField(connectionId, key, fieldId, from, to, null, List.of());
  }

  /**
   * As above; {@code toDoc} is the visual editor's document for a formatted text field, written as the tracker's
   * markup, and {@code images} the pictures pasted into it, attached to the issue.
   */
  public FieldEdited editIssueField(String connectionId, String key, String fieldId, JsonNode from, JsonNode to,
      JsonNode toDoc, List<ImageInput> images) {
    if (key == null || key.isBlank()) throw ProblemException.unprocessable("Missing issue", "Choose a task.", "/key");
    if (fieldId == null || !FIELD_ID.matcher(fieldId).matches()) {
      throw ProblemException.unprocessable("Field", "Choose a field of the issue.", "/field");
    }
    Lock lock = issueLocks.get(connectionId + "/" + key.toLowerCase(Locale.ROOT));
    lock.lock();
    // Set before the ticket system is asked to change anything: pictures attached, then the field.
    boolean asked = false;
    try {
      TrackerConnections.Opened opened = connections.open(connectionId);
      IssueTracker tracker = opened.tracker();
      IssueTracker.FieldChoices choices = tracker.fieldChoices(opened.link(), key, fieldId);
      IssueFields.Field field = choices.fields().fields().stream().filter(f -> f.id().equals(fieldId)).findFirst()
          .orElseThrow(() -> ProblemException.conflict("Field unavailable", "This field can't be changed in "
              + tracker.label() + " now. Read the issue again."));
      if ("readonly".equals(field.kind())) {
        throw ProblemException.unprocessable("Read-only field", field.name() + " can be changed only in "
            + tracker.label() + ".", "/field");
      }
      IssueTracker.FieldValue now = IssueFieldValues.current(field);
      if (!IssueFieldValues.same(field, now, IssueFieldValues.seen(field, from))) {
        throw ProblemException.typedConflict(FIELD_CHANGED, "The field has changed", field.name() + " changed in "
            + tracker.label() + " after you opened it. Check its new value before you change it.");
      }
      IssueTracker.FieldValue wanted;
      int masked = 0;
      boolean attached = false;
      List<String> warnings = new ArrayList<>();
      if (toDoc != null && !toDoc.isNull()) {
        // The visual editor's document: written as the tracker's markup by the same renderer as a new issue's,
        // masked there, with the pictures added in it attached to the issue first.
        if (!"markup".equals(field.kind())) {
          throw ProblemException.unprocessable("Field value", field.name() + " takes no formatted text.", "/toDoc");
        }
        if (to != null && !to.isNull()) {
          throw ProblemException.unprocessable("Field value", "Send the new text as toDoc or as to, not both.", "/to");
        }
        List<CreateRequest.Image> pictures = editPictures(images, tracker.capabilities().attachments());
        IssueDescription.Rendered body = IssueDescription.render("", toDoc, pictures.size(),
            "jira".equals(tracker.kind()), this::mask);
        if (body.flattened()) {
          // A new issue is written as plain masked text then; an issue's own formatting isn't thrown away for it.
          throw ProblemException.unprocessable("Field value", "A value that looks like a password or key runs across "
              + "paragraphs. Remove it and save again.", "/toDoc");
        }
        masked = body.masked();
        // Checked with every picture in place before any is attached, so a refused text leaves no attachment.
        wanted = IssueFieldValues.text(field, withPictures(pictures.stream().map(CreateRequest.Image::name).toList(),
            body, warnings));
        if (!pictures.isEmpty()) {
          asked = true;
          wanted = IssueFieldValues.text(field, withPictures(tracker.attachImages(opened.link(), choices.target(),
              pictures), body, warnings));
          attached = true;
        }
      } else {
        if (images != null && !images.isEmpty()) {
          throw ProblemException.unprocessable("Pictures", "Pictures go only into formatted text.", "/images");
        }
        wanted = IssueFieldValues.wanted(field, to);
        if ("labels".equals(field.kind()) && wanted.ids().stream().anyMatch(label -> mask(label).outcome().masked())) {
          // A label can't be partly masked: it is refused, so a secret typed there never leaves the computer.
          throw ProblemException.unprocessable("Field value", "A label looks like a password or key. Remove it and "
              + "save again.", "/to");
        }
        if (wanted.text() != null && ("text".equals(field.kind()) || "markup".equals(field.kind()))) {
          Masker.MaskedText clean = mask(wanted.text());
          masked = clean.outcome().fields();
          wanted = IssueFieldValues.text(field, clean.text());
        }
      }
      if (IssueFieldValues.same(field, now, wanted)) {
        return new FieldEdited(field, masked, warnings);
      }
      asked = true;
      try {
        tracker.applyField(opened.link(), choices.target(), field, wanted);
      } catch (TrackerException e) {
        if (!attached) throw e;
        // The pictures went in first: say so, so a second try doesn't come as a surprise of copies.
        throw new TrackerException(e.kind(), e.getMessage() + " The pictures you added are attached to the issue "
            + "already: check its attachments before you try again.");
      }
      issueCache.issueChanged(connectionId, key);
      events.publish("development.issue-changed", JsonNodeFactory.instance.objectNode()
          .put("connectionId", connectionId).put("key", key).put("field", fieldId));
      IssueFields.Field fresh = null;
      try {
        fresh = tracker.fieldChoices(opened.link(), key, fieldId).fields().fields().stream()
            .filter(f -> f.id().equals(fieldId)).findFirst().orElse(null);
      } catch (TrackerException e) {
        // The change was made; the renderer reads the issue again.
      }
      return new FieldEdited(fresh, masked, warnings);
    } catch (TrackerException e) {
      throw Problems.of(e);
    } finally {
      if (asked) changed(connectionId, key);
      lock.unlock();
    }
  }

  /** Pictures added while a field is changed, checked as a new issue's and named apart from those the issue has. */
  private static List<CreateRequest.Image> editPictures(List<ImageInput> images, boolean accepted) {
    List<CreateRequest.Image> checked = pictures(images, accepted);
    String stamp = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss-SSS").withZone(ZoneOffset.UTC).format(Instant.now());
    List<CreateRequest.Image> named = new ArrayList<>();
    for (int i = 0; i < checked.size(); i++) {
      CreateRequest.Image image = checked.get(i);
      String extension = image.name().substring(image.name().lastIndexOf('.'));
      named.add(new CreateRequest.Image("screenshot-" + stamp + "-" + (i + 1) + extension, image.mimeType(),
          image.data()));
    }
    return named;
  }

  /**
   * The rendered text with each attached picture where it was placed, or at the end, as a new issue's, when its place
   * is gone because masking rewrote its paragraph. A picture the tracker didn't confirm ({@code null}) is left out.
   */
  private static String withPictures(List<String> names, IssueDescription.Rendered body, List<String> warnings) {
    StringBuilder text = new StringBuilder();
    boolean[] placed = new boolean[names.size()];
    int start = 0;
    for (CreateRequest.ImageAt at : body.imagePositions()) {
      text.append(body.text(), start, at.offset());
      start = at.offset();
      if (at.index() < names.size() && names.get(at.index()) != null && !placed[at.index()]) {
        placed[at.index()] = true;
        text.append('!').append(names.get(at.index())).append("|thumbnail!");
      }
    }
    text.append(body.text(), start, body.text().length());
    for (int i = 0; i < names.size(); i++) {
      if (names.get(i) != null && !placed[i]) {
        text.append(text.isEmpty() ? "" : "\n\n").append('!').append(names.get(i)).append("|thumbnail!");
      }
    }
    if (names.stream().anyMatch(Objects::isNull)) {
      warnings.add("Not every picture was attached. Check the issue's attachments.");
    }
    return text.toString();
  }

  /** People the person field {@code field} of the issue can be set to, found by {@code query} (may be blank). */
  public List<IssueFields.Option> issueUsers(String connectionId, String key, String field, String query) {
    if (field == null || !FIELD_ID.matcher(field).matches()) {
      throw ProblemException.unprocessable("Field", "Choose a field of the issue.", "/field");
    }
    String text = query == null ? "" : query.strip();
    if (text.length() > MAX_PEOPLE_QUERY || text.chars().anyMatch(Character::isISOControl)) {
      throw ProblemException.unprocessable("Search", "Search for at most 100 characters on one line.", "/q");
    }
    return call(connectionId, (tracker, link) -> tracker.fieldUsers(link, key, field, text));
  }

  /** The run's own project, supplied by its caller from the authorized run record. */
  public IssuePage runIssues(String connectionId, String scope, String query, String cursor) {
    String text = mask(queryText(query)).text();
    return call(connectionId, (tracker, link) -> {
      IssuePage page = tracker.searchScope(link, scope, text, blank(cursor));
      List<Issue> allowed = page.items().stream().filter(issue -> inScope(tracker, link, scope, issue))
          .map(this::maskedIssue).toList();
      return new IssuePage(allowed, page.next());
    });
  }

  public Issue runIssue(String connectionId, String scope, String key) {
    return call(connectionId, (tracker, link) -> maskedIssue(tracker.currentIssue(link, checkedKey(tracker, scope, key))));
  }

  public int runComment(String connectionId, String scope, String key, String markdown) {
    Masker.MaskedText text = mask(markdown);
    return call(connectionId, (tracker, link) -> {
      String checked = checkedKey(tracker, scope, key);
      try {
        tracker.commentCurrent(link, checked, text.text());
      } finally {
        changed(connectionId, checked);
      }
      return text.outcome().fields();
    });
  }

  private static String checkedKey(IssueTracker tracker, String scope, String key) {
    if (scope == null || scope.isBlank() || !scope.equalsIgnoreCase(tracker.scopeOf(key))) {
      throw ProblemException.notFound("Issue unavailable", "Choose an issue in this run's project.");
    }
    return key;
  }

  private static boolean inScope(IssueTracker tracker, Link link, String scope, Issue issue) {
    return scope != null && !scope.isBlank() && link.connectionId().equals(issue.connectionId())
        && scope.equalsIgnoreCase(issue.projectKey()) && scope.equalsIgnoreCase(tracker.scopeOf(issue.key()));
  }

  private Issue maskedIssue(Issue i) {
    String description = masked(i.description());
    if (description != null && description.length() > Issue.MAX_AGENT_DESCRIPTION) {
      description = description.substring(0, Issue.MAX_AGENT_DESCRIPTION);
    }
    return new Issue(i.connectionId(), masked(i.key()), masked(i.title()), masked(i.status()), masked(i.priority()),
        masked(i.assignee()), masked(i.url()), i.updatedAt(), description, masked(i.projectKey()),
        masked(i.projectName()), masked(i.type()), masked(i.statusCategory()), i.createdAt(), i.sprints().stream()
            .map(s -> new Issue.Sprint(masked(s.id()), masked(s.name()), masked(s.state()), s.startDate(), s.endDate()))
            .toList());
  }

  private String masked(String text) {
    return text == null ? null : mask(text).text();
  }

  /**
   * Issue types, their fields and assignable users for one project. The first read in this core run asks the tracker;
   * a later read of the same connection and project returns that result.
   */
  public CreateMeta createFields(String connectionId, String scope) {
    return ticketFields.get(connectionId, scope,
        () -> call(connectionId, (tracker, link) -> tracker.createMeta(link, scope)));
  }

  /** Active and future sprints can change while the app is running, even for a previously empty project. */
  public List<CreateMeta.Option> createSprints(String connectionId, String scope) {
    return call(connectionId, (tracker, link) -> tracker.sprints(link, scope));
  }

  public CreateMeta createMeta(String connectionId, String scope) {
    CreateMeta fields = createFields(connectionId, scope);
    return new CreateMeta(fields.scope(), fields.types(), fields.assignees(), createSprints(connectionId, scope));
  }

  /**
   * Makes an issue. Summary and description are masked first; pictures are refused unless the tracker takes them.
   *
   * @param type   the issue type's id (Jira), or {@code null}
   * @param fields chosen values by field id, or {@code null}
   */
  public Created create(String connectionId, String scope, String type, String summary, String description,
      List<ImageInput> images, JsonNode fields) {
    return create(connectionId, scope, type, summary, description, null, images, fields);
  }

  public Created create(String connectionId, String scope, String type, String summary, String description,
      JsonNode descriptionDoc, List<ImageInput> images, JsonNode fields) {
    TrackerConnections.Opened opened = connections.open(connectionId);
    List<CreateRequest.Image> pictures = pictures(images, opened.tracker().capabilities().attachments());
    Masker.MaskedText title = mask(summary);
    IssueDescription.Rendered body = IssueDescription.render(description, descriptionDoc, pictures.size(),
        "jira".equals(opened.tracker().kind()), this::mask);
    CreateRequest request = new CreateRequest(scope, type, title.text(), body.text(), pictures, fields,
        body.imagePositions());
    try {
      CreateResult made = opened.tracker().create(opened.link(), request);
      return new Created(made.ref(), made.url(), title.outcome().fields() + body.masked(), made.warnings(),
          made.unconfirmedImageIndexes());
    } catch (TrackerException e) {
      throw Problems.of(e);
    }
  }

  /** Adds a comment (masked) to the issue of {@code ref}'s own connection. */
  public int comment(IssueRef ref, String markdown) {
    Masker.MaskedText text = mask(markdown);
    call(ref.connectionId(), (tracker, link) -> {
      try {
        tracker.comment(link, ref.key(), text.text());
      } finally {
        changed(ref.connectionId(), ref.key());
      }
      return null;
    });
    return text.outcome().fields();
  }

  /**
   * Opens a pull request through a connection that hosts code (GitHub): title and description masked. Returns its
   * address; a tracker that refuses is the person's problem.
   */
  public String openPullRequest(String connectionId, String repository, String head, String base, String title,
      String body, boolean draft) {
    String cleanTitle = mask(title).text();
    String cleanBody = mask(body).text();
    return call(connectionId, (tracker, link) -> tracker.openPullRequest(link, repository, head, base, cleanTitle,
        cleanBody, draft));
  }

  /** The pull request {@code number} of {@code repository}, with CI on its head, through a connection that hosts code. */
  public PullState pullRequest(String connectionId, String repository, int number) {
    return call(connectionId, (tracker, link) -> tracker.pullRequest(link, repository, number));
  }

  /** The newest pull request from the branch {@code head} of {@code repository} itself; empty when there is none. */
  public Optional<PullState> pullRequestFrom(String connectionId, String repository, String head) {
    return call(connectionId, (tracker, link) -> tracker.pullRequestFrom(link, repository, head));
  }

  /**
   * CI on the commit {@code sha} of {@code repository} ({@link PullState#ci}); {@link PullState#UNKNOWN} when the
   * host refuses to show it, as it does a token without access to checks.
   */
  public String commitChecks(String connectionId, String repository, String sha) {
    return call(connectionId, (tracker, link) -> {
      try {
        return tracker.commitChecks(link, repository, sha);
      } catch (TrackerException e) {
        if (e.kind() == TrackerException.Kind.REJECTED || e.kind() == TrackerException.Kind.NOT_FOUND) {
          return PullState.UNKNOWN;
        }
        throw e;
      }
    });
  }

  // ── Runs: settings, what an agent gets, moves and work ──────────────────────────────────────────────────────

  /** The placeholders every first message may use, besides the parts' own. */
  private static final List<String> PLACEHOLDERS = List.of("key", "summary", "title", "description", "url",
      "repository", "branch");
  private static final int MAX_TEMPLATE = 10_000;
  private static final Pattern STATUS = Pattern.compile("[^\\p{Cntrl}]{1,64}");
  /** How a saved move to no status is kept: the settings drop a {@code null}. */
  private static final String NONE = "";

  /**
   * A connection's settings for runs: its tracker's defaults with what the person saved. {@code withStatuses} asks the
   * tracker for its statuses too; when it can't say, the list is empty.
   */
  public RunSettings runSettings(String connectionId, boolean withStatuses) {
    TrackerConnections.RunSettingsRow row = connections.runSettings(connectionId);
    RunOptions options = registry.get(row.kind()).runOptions();
    Map<String, Object> saved = row.saved();
    Map<?, ?> on = saved.get("parts") instanceof Map<?, ?> m ? m : Map.of();
    List<RunSettings.Part> parts = options.parts().stream().map(p -> new RunSettings.Part(p.id(), p.label(),
        p.placeholder(), on.get(p.id()) instanceof Boolean b ? b : p.on())).toList();
    String template = saved.get("template") instanceof String t && !t.isBlank() ? t : options.template();
    RunSettings.Offers offers = options.offers();
    String startStatus = !offers.statuses() ? null : !(saved.get("startStatus") instanceof String s)
        ? options.startStatus() : s.isEmpty() ? null : s;
    List<String> placeholders = new ArrayList<>(PLACEHOLDERS);
    options.parts().stream().map(RunSettings.Part::placeholder).filter(Objects::nonNull).forEach(placeholders::add);
    List<String> statuses = List.of();
    if (withStatuses && offers.statuses()) {
      try {
        statuses = call(connectionId, (tracker, link) -> tracker.statuses(link));
      } catch (ProblemException e) {
        statuses = List.of();
      }
    }
    return new RunSettings(connectionId, row.kind(), parts, template, options.template(), placeholders, offers,
        startStatus, statuses);
  }

  /**
   * Saves what {@code body} sets of a connection's run settings; a field it leaves out stays as it was. {@code parts}
   * maps part ids to whether agents get them; a blank or null {@code template} goes back to the tracker's; a null or
   * blank status is no move. What the tracker doesn't offer can't be turned on.
   */
  public RunSettings saveRunSettings(String connectionId, JsonNode body) {
    TrackerConnections.RunSettingsRow row = connections.runSettings(connectionId);
    IssueTracker tracker = registry.get(row.kind());
    RunOptions options = tracker.runOptions();
    Map<String, Object> saved = new LinkedHashMap<>(row.saved());
    JsonNode parts = body.get("parts");
    if (parts != null) {
      if (!parts.isObject()) {
        throw ProblemException.unprocessable("Parts", "Name each part by its id with true or false.", "/parts");
      }
      Map<String, Object> on = new LinkedHashMap<>();
      if (saved.get("parts") instanceof Map<?, ?> m) {
        m.forEach((k, v) -> on.put(String.valueOf(k), v));
      }
      for (Map.Entry<String, JsonNode> e : parts.properties()) {
        if (options.parts().stream().noneMatch(p -> p.id().equals(e.getKey())) || !e.getValue().isBoolean()) {
          throw ProblemException.unprocessable("Part", "Choose the parts " + tracker.label() + " offers, each true or "
              + "false.", "/parts/" + e.getKey().replaceAll("[^A-Za-z0-9_-]", "?"));
        }
        on.put(e.getKey(), e.getValue().asBoolean());
      }
      saved.put("parts", on);
    }
    JsonNode template = body.get("template");
    if (template != null) {
      if (template.isNull() || template.isString() && template.asString().isBlank()) {
        saved.remove("template");
      } else if (!template.isString() || template.asString().length() > MAX_TEMPLATE) {
        throw ProblemException.unprocessable("First message", "Write the first message as text of at most 10,000 "
            + "characters.", "/template");
      } else {
        saved.put("template", template.asString());
      }
    }
    JsonNode v = body.get("startStatus");
    if (v != null) {
      String status = v.isNull() ? NONE : v.isString() ? v.asString().strip() : null;
      if (status == null || !status.isEmpty() && !STATUS.matcher(status).matches()) {
        throw ProblemException.unprocessable("Status", "Name a status of at most 64 characters, or none.", "/startStatus");
      }
      if (!status.isEmpty() && !options.offers().statuses()) {
        throw ProblemException.unprocessable("Status", tracker.label() + " issues have no status to move.", "/startStatus");
      }
      saved.put("startStatus", status);
    }
    saved.keySet().retainAll(Set.of("parts", "template", "startStatus"));
    connections.saveRunSettings(connectionId, saved);
    return runSettings(connectionId, false);
  }

  /**
   * The parts of an issue an agent gets besides its title and description, as {@link RunSettings} chose them. Its
   * pictures are checked like the person's own: at most 5, a kind GateRook knows, bytes of that kind, the sizes of
   * their bytes. Those that fail are named in {@link IssueContext#leftOut()}.
   */
  public IssueContext context(String connectionId, String key, Set<String> parts) {
    if (parts.isEmpty()) {
      return IssueContext.NONE;
    }
    IssueContext got = call(connectionId, (tracker, link) -> tracker.context(link, key, parts));
    List<IssueContext.Image> images = new ArrayList<>();
    List<String> leftOut = new ArrayList<>(got.leftOut());
    long total = 0;
    for (IssueContext.Image image : got.images()) {
      int size = image.data() == null ? 0 : image.data().length;
      if (image.data() != null && image.mimeType() != null && images.size() < MAX_IMAGES
          && extension(image.mimeType()) != null && size <= MAX_IMAGE_BYTES && total + size <= MAX_IMAGES_BYTES
          && matches(image.mimeType(), image.data())) {
        images.add(image);
        total += size;
      } else {
        leftOut.add(image.name() == null || image.name().isBlank() ? "a picture without a name" : image.name());
      }
    }
    return new IssueContext(got.acceptanceCriteria(), got.comments(), got.labels(), got.linked(), images, leftOut);
  }

  // ── Plumbing ────────────────────────────────────────────────────────────────────────────────────────────────

  /** Runs {@code action} on one connection's tracker and link; a tracker's refusal becomes the person's problem. */
  private <T> T call(String connectionId, BiFunction<IssueTracker, com.gaterook.core.development.internal.tracker.Link,
      T> action) {
    TrackerConnections.Opened opened = connections.open(connectionId);
    try {
      return action.apply(opened.tracker(), opened.link());
    } catch (TrackerException e) {
      throw Problems.of(e);
    }
  }

  private Masker.MaskedText mask(String text) {
    return masker.text(text == null ? "" : text, new Taint(), MaskPolicy.SECRETS_ONLY);
  }

  private static String blank(String text) {
    return text == null || text.isBlank() ? null : text;
  }

  /** The pictures decoded and checked: count, sizes, a kind GateRook knows and bytes that are that kind. */
  static List<CreateRequest.Image> pictures(List<ImageInput> images, boolean accepted) {
    if (images == null || images.isEmpty()) {
      return List.of();
    }
    if (!accepted) {
      throw ProblemException.unprocessable("No pictures here", "This ticket system can't take pictures from GateRook. "
          + "Describe the picture in words, or add it in the ticket system itself.", "/images");
    }
    if (images.size() > MAX_IMAGES) {
      throw ProblemException.unprocessable("Too many pictures", "Add at most " + MAX_IMAGES + " pictures.",
          "/images");
    }
    List<CreateRequest.Image> out = new ArrayList<>();
    long total = 0;
    for (int i = 0; i < images.size(); i++) {
      ImageInput in = images.get(i);
      String pointer = "/images/" + i;
      String ext = in == null || in.mimeType() == null ? null : extension(in.mimeType());
      if (ext == null || in.data() == null) {
        throw ProblemException.unprocessable("Picture not accepted", "Pictures must be PNG, JPEG, GIF or WebP.",
            pointer + "/mimeType");
      }
      // Base64 is 4 characters for 3 bytes: refuse a long text before decoding it.
      if (in.data().length() > (MAX_IMAGE_BYTES / 3 + 1) * 4) {
        throw ProblemException.unprocessable("Picture too large", "A picture can be at most 5 MiB.", pointer + "/data");
      }
      byte[] data;
      try {
        data = Base64.getDecoder().decode(in.data());
      } catch (IllegalArgumentException e) {
        throw ProblemException.unprocessable("Picture not accepted", "The picture is not valid base64.",
            pointer + "/data");
      }
      total += data.length;
      if (data.length > MAX_IMAGE_BYTES || total > MAX_IMAGES_BYTES) {
        throw ProblemException.unprocessable("Picture too large", "A picture can be at most 5 MiB and all of them "
            + "15 MiB.", pointer + "/data");
      }
      if (!matches(in.mimeType(), data)) {
        throw ProblemException.unprocessable("Picture not accepted", "The file is not the kind of picture it says.",
            pointer + "/data");
      }
      out.add(new CreateRequest.Image("screenshot-" + (i + 1) + "." + ext, in.mimeType(), data));
    }
    return out;
  }

  private static String extension(String mime) {
    return switch (mime) {
      case "image/png" -> "png";
      case "image/jpeg" -> "jpg";
      case "image/gif" -> "gif";
      case "image/webp" -> "webp";
      default -> null;
    };
  }

  /** Whether the bytes have the signature of the supported raster format. */
  public static boolean matches(String mime, byte[] d) {
    return switch (mime) {
      case "image/png" -> d.length > 8 && (d[0] & 0xff) == 0x89 && d[1] == 'P' && d[2] == 'N' && d[3] == 'G';
      case "image/jpeg" -> d.length > 3 && (d[0] & 0xff) == 0xff && (d[1] & 0xff) == 0xd8 && (d[2] & 0xff) == 0xff;
      case "image/gif" -> d.length > 6 && d[0] == 'G' && d[1] == 'I' && d[2] == 'F' && d[3] == '8';
      case "image/webp" -> d.length > 12 && d[0] == 'R' && d[1] == 'I' && d[2] == 'F' && d[3] == 'F' && d[8] == 'W'
          && d[9] == 'E' && d[10] == 'B' && d[11] == 'P';
      default -> false;
    };
  }
}
