package com.gaterook.core.development;

import com.gaterook.connector.api.ToolResult;
import com.gaterook.core.approvals.ApprovalView;
import com.gaterook.core.development.internal.DisplayPaths;
import com.gaterook.core.development.internal.agents.AgentAccounts;
import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.agents.AgentDetector;
import com.gaterook.core.development.internal.agents.AgentSpec;
import com.gaterook.core.development.internal.broker.PathPolicy;
import com.gaterook.core.development.internal.broker.PermissionBroker;
import com.gaterook.core.development.internal.git.Changes;
import com.gaterook.core.development.internal.git.GitRemotes;
import com.gaterook.core.development.internal.git.GitRunner;
import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.development.internal.git.MergeWorkspace;
import com.gaterook.core.development.internal.git.PullRequestHost;
import com.gaterook.core.development.internal.git.PullState;
import com.gaterook.core.development.internal.git.Worktrees;
import com.gaterook.core.development.internal.git.TurboWorktrees;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.InvisibleText;
import com.gaterook.core.development.internal.run.ItemWriter;
import com.gaterook.core.development.internal.run.ProtectedPlaces;
import com.gaterook.core.development.internal.run.RunDocument;
import com.gaterook.core.development.internal.run.RunEvents;
import com.gaterook.core.development.internal.run.RunPrograms;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.run.RunTokens;
import com.gaterook.core.development.internal.run.RunWorkspace;
import com.gaterook.core.development.internal.run.RunWorkspace.Checkout;
import com.gaterook.core.development.internal.run.RunWorkspace.Scope;
import com.gaterook.core.development.internal.run.WorkflowNotes;
import com.gaterook.core.development.internal.session.AgentModelCatalog;
import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.development.internal.session.AgentSession.Attachment;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.AgentSession.SessionException;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.development.internal.session.SessionSink;
import com.gaterook.core.development.internal.session.WorktreeGit;
import com.gaterook.core.development.internal.tracker.TrackerScopes;
import com.gaterook.core.development.internal.tracker.TrackerScopes.Folder;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.platform.CanonicalJson;
import com.gaterook.core.platform.FileGrants;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.SettingStore;
import com.gaterook.core.platform.Taint;
import com.google.common.cache.Cache;
import com.google.common.cache.CacheBuilder;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataAccessException;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionException;
import org.springframework.util.function.SingletonSupplier;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * Runs: a coding agent working on one issue in a git worktree of its own. A run starts from a preview the person saw
 * (issue, folder, branches, agent and account), makes the worktree, gives the agent a token for each endpoint the
 * person chose, sends the issue as the first message (masked) and then follows the conversation: the person's
 * messages and attachments, the agent's permission requests and questions, a change of mode, model or effort,
 * interrupting a turn, stopping and resuming the run. The person reviews the changes, asks the current agent to merge or open a pull
 * request in chat, or discards the run.
 * Everything a request names is an id the core knows or a value it checks; paths come from the core's own records,
 * never from the request.
 */
public class RunService {

  /** An endpoint the person may give a run. */
  public record EndpointChoice(String slug, String description, String env) {}

  /**
   * What a run of this issue would be.
   *
   * @param folder       the project's folder, or {@code null} when none is set for the issue's project or repository
   * @param folderDisplay the same as the pages show it: from {@code ~} under the home folder
   * @param folderSource {@code scope} for project defaults, {@code remote} for a clone matched by origin,
   *                     {@code manual} when the run includes picked repositories, {@code null} without a folder
   * @param folders      the available choices, with the effective base branch for each selected folder
   * @param folderIds    the selected folders in workspace order, empty for a lone implicit remote
   * @param remoteBranches branch choices for a folder matched by origin, keyed by {@code remote} in base overrides
   * @param message      the first message GateRook suggests: the connection's template filled from the issue, then
   *                     the project's rules for agents, masked
   * @param masked       how many secrets were masked in it
   * @param problems     what keeps the run from starting now, for the person
   * @param startStatus  the status the start moves the issue to, as the connection's settings say, or {@code null}
   * @param warnings     what the person may want to know first: parts of the issue GateRook couldn't read
   * @param images       the issue's pictures the agent gets with the first message unless the person leaves them out:
   *                     GateRook can't mask a secret in a picture
   * @param rules        how many of the project's rules for agents end the message
   */
  public record Preview(String previewId, String connectionId, String trackerKind, String key, String title,
      String url, String scope, String folder, String folderDisplay, String folderSource, String baseBranch,
      String branch, String agent, String agentName, String accountId, String accountName, String mode, String model,
      String effort, String message, int masked, List<EndpointChoice> endpoints, List<String> problems,
      Instant expiresAt, String startStatus, List<String> warnings, List<PreviewImage> images,
      List<Trackers.FolderView> folders, String folderId, List<String> folderIds, List<String> remoteBranches,
      List<TaskSkills.Skill> skills, int rules) {}

  public record SkillRecommendations(List<String> recommended) {}

  /**
   * A picture of the issue as the preview shows it: {@code data} is the file, in base64 in JSON. The bytes are the
   * ones the start sends, held once.
   */
  public record PreviewImage(String id, String name, String mimeType, int size, byte[] data) {

    @Override
    public String toString() {
      return "PreviewImage[" + id + ", " + mimeType + ", " + size + " bytes]";
    }
  }

  public record RunView(String id, String connectionId, String trackerKind, String key, String title, String url,
      String scope, String folder, String folderDisplay, String agent, String accountId, String state, String waiting,
      int approvals, String mode, String model, String effort, Boolean ultraMode, Boolean fastMode,
      String branch, String baseBranch, String baseSha,
      String worktree, String worktreeDisplay, List<String> endpoints, String error,
      long seq, Instant createdAt, Instant updatedAt, Instant endedAt, long version,
      List<RunRepository> repositories, PlanSummary plan, Long replySeq, long agentGeneration, boolean needsContext,
      List<QueuedView> queue, boolean stopsSubagents, boolean modePending, boolean takesInput, int background,
      boolean pendingWork, boolean turboCode, int turboConcurrency, String mergeQueue) {}

  /** A run can wait for its own next merge update, including a request to test a prepared checkout. */
  public record MergeMessage(String requestId, long revision, String state, String message, String sha) {}

  /**
   * A waiting message's conversation id, masked text and attachment names. The run list truncates long messages
   * to a preview, while the individual run returns their full text. A {@code later} message waits for the end of the
   * turn in progress; a {@code gateRook} one is GateRook's own, such as the one that starts the work.
   */
  public record QueuedView(String id, String text, List<QueuedAttachment> attachments, Instant at, long afterSeq,
      boolean truncated, boolean sending, boolean later, boolean gateRook) {}

  /** A file, a picture or a folder that goes with a waiting message: {@code file}, {@code image} or {@code folder}. */
  public record QueuedAttachment(String kind, String name, boolean preview) {}

  public record AttachmentImage(String mimeType, byte[] data) {}

  /**
   * A plan as the agent reported it, unverified: how many of its steps are done, how many it has, and the step it is
   * on (the one in progress, else the first one not done; {@code null} when all are done). The text is masked.
   */
  public record PlanSummary(int done, int total, String current) {}

  /**
   * A run started or a message sent: the run, how many secrets were masked in the text, and git's warnings.
   * {@code queued} says that the message was queued for delivery during or after the current turn.
   */
  public record Sent(RunView run, int masked, List<String> warnings, boolean queued) {

    Sent(RunView run, int masked, List<String> warnings) {
      this(run, masked, warnings, false);
    }
  }

  /** One item as stored: {@code payload} is masked. */
  public record ItemView(String itemId, long seq, long position, String kind, JsonNode payload, boolean done,
      Instant at) {}

  /** Items changed after a sequence number; {@code seq} is the one to ask after next. */
  public record ItemsPage(String runId, List<ItemView> items, long seq, boolean more) {}

  /**
   * A file the run changed since its base.
   *
   * @param from           the old path of a renamed or copied file, else {@code null}
   * @param status         {@code added}, {@code modified}, {@code deleted}, {@code renamed}, {@code copied} or
   *                       {@code type}
   * @param protectedPlace whether it, or the file it was renamed or copied from, is in a protected place
   *                       ({@link AgentSession#PROTECTED}): something that runs code when the folder is opened, built,
   *                       committed or pushed, or steers a coding agent
   */
  public record ChangedFile(String path, String from, String status, int insertions, int deletions, boolean binary,
      boolean protectedPlace) {}

  /** Full review totals and the repository's UTF-16 range in the masked, bounded unified diff. */
  public record RepositoryPatch(String id, String prefix, int offset, int length, int insertions, int deletions) {}

  /** Masked contents of a Markdown document linked from a task conversation. */
  public record DocumentView(String text) {}

  public record DiffView(String runId, String baseSha, String headSha, String treeSha, List<ChangedFile> files,
      int insertions, int deletions, String diff, boolean truncated, int masked, boolean uncommitted,
      int commitsAhead, List<RepositoryPatch> repositoryPatches) {}

  /** One changed file and its masked patch, bounded independently of the combined review. */
  public record FileDiffView(ChangedFile file, String diff, boolean truncated, int masked) {}

  public record ActionChoices(String runId, String headSha, String treeSha, String localMergeHeadSha,
      List<String> problems, List<String> localMergeProblems, List<String> warnings, List<RepositoryPlan> repositories) {}

  /** The fingerprints and GitHub destination of a single-repository action in Changes. */
  public record PullReview(String headSha, String treeSha, String repository, String targetBranch, String problem) {}

  public enum PullAction { MERGE, DRAFT }
  public record PullView(String url, int number, String state, String base, String headSha, boolean draft,
      String title, int additions, int deletions) {}
  public record PullStatus(String repository, PullView pull, String compareUrl, List<PullView> otherPulls) {}

  public record RepositoryPlan(String id, String folderDisplay, String branch, String baseBranch, boolean changed,
      boolean localMergeChanged, Map<String, String> targetBranches, Map<String, String> localTargetBranches,
      String defaultTarget, List<String> pushDestinations, PullReview pr) {
    // Expose the display order as arrays because JSON object keys can be reordered by clients.
    public List<String> getTargetBranchOrder() {
      return List.copyOf(targetBranches.keySet());
    }

    public List<String> getLocalTargetBranchOrder() {
      return List.copyOf(localTargetBranches.keySet());
    }
  }


  /**
   * A merge GateRook made of one repository's work into a local branch: the merge commit and the checkout it moved
   * forward (else {@code null}), or the files that conflict with the target, where nothing was changed.
   */
  public record LocalMerge(String id, String folderDisplay, String branch, String target, String sha, String checkout,
      List<String> conflicts) {}

  /**
   * A branch GateRook brought into one repository of the run: the merge commit now checked out, else the files it left
   * with conflict markers, and {@code null} with none when the task had the branch already.
   */
  public record BroughtIn(RunView run, String id, String target, String sha, List<String> conflicts) {}

  /** A request of the run's tokens that waits for a person on Approvals. */
  public record ApprovalRow(String id, String tool, String endpoint, String env, String connection, String summary,
      Instant createdAt, Instant expiresAt) {}

  /**
   * What a task's Delivery section shows: handoff links, the run's staging and production service requests, and the
   * delivery workflows of the run's project, {@code null} when the run has no project or its settings don't verify.
   */
  public record DeliveryView(List<String> pullRequests, List<DeliveryRequest> requests,
      Trackers.WorkflowsView workflows) {}

  public record DeliveryRequest(String id, String env, String endpoint, String tool, String status, String summary,
      String outcome) {}

  /** A task the sidebar can open by its ticket system and issue key. */
  public record ActiveTask(String connectionId, String key, String title) {}

  /** Runs that wait for the person and distinct tasks in progress or awaiting review, newest first. */
  public record Summary(int attention, List<ActiveTask> activeTasks) {}

  /** The confirmation a Bypass permissions run needs. */
  public static final String CONFIRM_BYPASS = "bypass-permissions";
  /** A run the person discarded: its worktree and branch are deleted. */
  public static final String DISCARDED = "discarded";

  static final Duration PREVIEW_TTL = Duration.ofMinutes(15);
  /** How long after reading an issue a preview for another choice may take that read from the preview it replaces. */
  static final Duration ISSUE_REUSE = Duration.ofMinutes(5);
  /** How long a preview takes an agent found able to run by an earlier one as found ({@link RunPrograms#recent}). */
  static final Duration AGENT_REUSE = Duration.ofMinutes(5);
  /** A read of the ticket system made beside the rest of a preview, on a virtual thread of its own. */
  private static final Executor BESIDE = task -> Thread.ofVirtual().name("preview-read").start(task);
  static final int MAX_MESSAGE = 100_000;
  static final int MAX_ANSWER = 10_000;
  static final int MAX_ENDPOINTS = 20;
  /** Previews whose pictures are kept for their start; an older one has to be opened again. */
  static final int MAX_PREVIEWS_WITH_IMAGES = 4;
  /** Runs of one account active at once, unless {@code development.runsPerAccount} says otherwise. */
  static final int RUNS_PER_ACCOUNT = 10;
  /** Runs active at once, whatever their account: {@link #RUNS_PER_ACCOUNT} for each AI IDE. */
  static final int MAX_ACTIVE = RUNS_PER_ACCOUNT * AgentCatalog.all().size();
  /** How long a message waits for a run that closes to make room for another run before reopening it. */
  private static final Duration ROOM_MADE = Duration.ofSeconds(30);
  static final int MAX_ATTACHMENTS = 10;
  static final long MAX_ATTACHMENT = 10L * 1024 * 1024;
  static final long MAX_ATTACHMENTS_SIZE = 25L * 1024 * 1024;
  /** The protocol whose conversation another app may go on with while the run isn't running, read by catch-up. */
  private static final String CATCH_UP_PROTOCOL = "codex-app-server";
  private static final Set<String> RESUMABLE = Set.of(ActiveRun.READY, ActiveRun.STOPPED, ActiveRun.FAILED,
      ActiveRun.INTERRUPTED);
  private static final Set<String> EFFORTS = Set.of("low", "medium", "high", "xhigh", "max");
  private static final Logger LOG = LoggerFactory.getLogger(RunService.class);
  private static final String NO_SCRATCH = "GateRook couldn't make this task's scratchpad in the system's temporary "
      + "folder, so the browser's pictures aren't kept and pictures for the chat go in the worktree.";
  private static final JsonMapper JSON = JsonMapper.builder().build();

  /**
   * A preview kept for its start. {@code read} is the issue it was made of, {@code found} its check of the agent and
   * {@code template} the first message's template it used: a preview for another choice may take them over.
   */
  private record Pending(Preview view, Path folder, AgentSpec agent, Instant expiresAt,
      List<IssueContext.Image> images, RunFolders selection, List<Folder> targets,
      Supplier<List<String>> recommendations, IssueRead read,
      AgentDetector.Detection found, String template) {}

  /**
   * An issue as a preview read it from its ticket system: its scope and the parts the connection's settings for runs
   * wanted. A preview of the same issue for another choice (repository, base branch, agent or account) takes it
   * instead of reading the ticket system again, while {@link #servesAgain} allows.
   *
   * @param version the connection's version when it was read
   * @param changes {@link Trackers#issueChanges} counted before it was read
   * @param whole false when part of the issue couldn't be read: such a read is never taken again
   */
  record IssueRead(String connectionId, Issue issue, String scope, IssueContext context, Set<String> parts,
      long version, long changes, Instant at, boolean whole) {

    IssueRead {
      parts = Set.copyOf(parts);
    }

    /**
     * Whether a preview of {@code key} through {@code connection} may take this read at {@code now}: the same issue of
     * the same connection, still connected and unchanged, no change by GateRook to the issue since, the same parts
     * wanted, and read less than {@link #ISSUE_REUSE} ago.
     */
    boolean servesAgain(String key, ConnectionView connection, long changes, Set<String> parts, Instant now) {
      return whole && connectionId.equals(connection.id()) && issue.key().equalsIgnoreCase(key)
          && "connected".equals(connection.state()) && connection.version() == version && this.changes == changes
          && this.parts.equals(parts) && !now.isBefore(at) && now.isBefore(at.plus(ISSUE_REUSE));
    }
  }

  /** A file choice or a clipboard screenshot supplied with a message. */
  public sealed interface MessageAttachment {
    record Grant(String token) implements MessageAttachment {}
    record ClipboardPng(String base64) implements MessageAttachment {}
  }

  private sealed interface SelectedAttachment {
    String name();
    long size() throws IOException;
  }

  /** An attachment the person chose, its grant not yet redeemed. */
  private record Chosen(String token, FileGrants.Purpose purpose, Path path) implements SelectedAttachment {
    public String name() {
      return path.getFileName() == null ? "attachment" : path.getFileName().toString();
    }

    public long size() throws IOException {
      return purpose == FileGrants.Purpose.AGENT_FOLDER ? 0
          : Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS).size();
    }
  }

  /** Tracker pictures retain their display name. Clipboard screenshots get a unique name in the message. */
  private record Picture(String displayName, String mimeType, byte[] bytes) implements SelectedAttachment {
    public String name() {
      return displayName == null ? "Screenshot.png" : displayName;
    }

    public long size() {
      return bytes.length;
    }
  }

  /**
   * Masked text and validated, unredeemed file choices for the agent's next turn. A {@code later} message sent while
   * the agent works waits for the end of its turn.
   */
  private record MessageDraft(String text, List<SelectedAttachment> attachments, boolean later, boolean reviewedBranchAction) {

    MessageDraft(String text, List<SelectedAttachment> attachments) {
      this(text, attachments, false, false);
    }

    MessageDraft(String text, List<SelectedAttachment> attachments, boolean later) {
      this(text, attachments, later, false);
    }

  }

  private record Reviewed(RunRepository repo, Changes.Review changes, String pushTarget, GitRemotes.Remote origin) {
    String baseRepository() {
      return origin == null ? null : PullRequestHost.repository(origin);
    }

    boolean hasReviewedDelta() {
      return !changes.files().isEmpty();
    }
  }

  private record WorkerRevision(String runId, long generation, long seq) {}

  private final Trackers trackers;
  private final TrackerScopes scopes;
  private final AgentAccounts accounts;
  private final DevelopmentAgents agents;
  private final RunPrograms programs;
  private final GitRunner git;
  private final Changes changes;
  private final RunDiffSnapshots diffSnapshots = new RunDiffSnapshots();
  private final Map<String, AgentSession.Factory> factories = new ConcurrentHashMap<>();
  private final RunRows rows;
  private final TurboWorker turboWorker;
  private final TurboCode turbo;
  private final Map<ActiveRun, TurboWorker.Prepared> turboModels = new ConcurrentHashMap<>();
  private final Set<ActiveRun> turboReturns = ConcurrentHashMap.newKeySet();
  /** Display only. Slot allocation always verifies current worker records. */
  private final Cache<WorkerRevision, Boolean> workerActivity = CacheBuilder.newBuilder()
      .maximumSize(MAX_ACTIVE).expireAfterWrite(Duration.ofSeconds(30)).build();
  private final Supplier<List<EndpointService.Summary>> endpoints;
  private final RunTokens tokens;
  private final RunTickets tickets;
  /** The runs' browsers; {@code null} where no browser is offered (tests). */
  private final RunBrowser browser;
  private final TaskSkills skills;
  private final TaskSkillRecommender recommender;
  private final FileGrants grants;
  private final SettingStore settings;
  /** The mode a new task starts in: the last one the person chose, for every project and agent. */
  private final RunModePreference runMode;
  private final Masker masker;
  private final RunEvents events;
  private final GatewayPaths paths;
  private final Clock clock;
  /** How young a turn starts again with a message sent into it ({@link ActiveRun#restartsFor}). */
  private final Duration restartWindow;
  private final PlatformTransactionManager transactions;
  private final Path userHome;
  private final DevelopmentRunItemRepository items;
  private final TaskUsageLedger usageLedger;
  /** The repositories' workflow notes; {@code null} in tests that leave them out. */
  private final WorkflowNotes workflowNotes;
  private final Map<String, Pending> previews = new ConcurrentHashMap<>();
  private volatile boolean coreStopping;
  private final Map<String, ActiveRun> active = new ConcurrentHashMap<>();
  /** The account of each active run and of each start in progress; guarded by itself, with the two maps below. */
  private final Map<String, String> slots = new HashMap<>();
  /** The endpoint tokens each active run holds. */
  private final Map<String, List<String>> liveTokens = new ConcurrentHashMap<>();
  private final Map<String, Object> locks = new ConcurrentHashMap<>();
  private record RequestedPublication(long generation, List<AgentPublication.Repository> selections,
      CompletableFuture<Void> ended) {}
  private final Map<String, RequestedPublication> requestedPublications = new ConcurrentHashMap<>();
  private final MergeQueue merges = new MergeQueue(Thread::startVirtualThread, this::executeMerge, this::mergeFinished);
  private final Cache<String, MergeInbox> mergeResults = CacheBuilder.newBuilder().maximumSize(1024)
      .expireAfterWrite(Duration.ofHours(24)).build();
  private final Map<String, MergeChecks> checking = new ConcurrentHashMap<>();
  /** Runs whose conversation in another app is being read now. */
  private final Set<String> catchingUp = ConcurrentHashMap.newKeySet();
  /**
   * What the protected places of a run held when its turn began, by run, for an agent whose changes GateRook doesn't
   * see: Codex in Edit (its sandbox applies them), any agent with Bypass permissions.
   */
  private final Map<String, Map<String, String>> protectedBefore = new ConcurrentHashMap<>();
  private final java.util.concurrent.atomic.AtomicBoolean flushing = new java.util.concurrent.atomic.AtomicBoolean();
  private final Set<ActiveRun> pendingBaseChecks = ConcurrentHashMap.newKeySet();
  private final ScheduledExecutorService baseChecks = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("development-run-base").factory());
  private final ScheduledExecutorService flusher = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("development-run-items").factory());

  public RunService(Trackers trackers, TrackerScopes scopes, AgentAccounts accounts, DevelopmentAgents agents,
      RunPrograms programs,
      GitRunner git, List<AgentSession.Factory> factories, RunRows rows,
      DevelopmentRunItemRepository items,
      Supplier<List<EndpointService.Summary>> endpoints,
      RunTokens tokens,
      RunTickets tickets, FileGrants grants, SettingStore settings, Masker masker, RunEvents events, GatewayPaths paths,
      Clock clock, PlatformTransactionManager transactions, Path userHome, TaskSkills skills,
      TaskSkillRecommender recommender, RunBrowser browser, Duration restartWindow, TaskUsageLedger usageLedger, TurboWorker turboWorker,
      WorkflowNotes workflowNotes) {
    factories.forEach(f -> this.factories.put(f.protocol(), f));
    for (AgentSpec agent : AgentCatalog.all()) {
      if (!this.factories.containsKey(agent.protocol())) {
        throw new IllegalStateException(agent.name() + " has no session for its protocol " + agent.protocol());
      }
    }
    this.trackers = trackers;
    this.scopes = scopes;
    this.accounts = accounts;
    this.agents = agents;
    this.programs = programs;
    this.git = git;
    this.changes = git == null ? null : new Changes(git);
    this.rows = rows;
    this.turboWorker = turboWorker;
    this.turbo = new TurboCode(rows, new TurboWorktrees(git), turboWorker, text -> mask(text).text());
    this.items = items;
    this.endpoints = endpoints;
    this.tokens = tokens;
    this.tickets = tickets;
    this.skills = skills;
    this.recommender = recommender;
    this.browser = browser;
    this.grants = grants;
    this.settings = settings;
    this.runMode = new RunModePreference(settings);
    this.masker = masker;
    this.events = events;
    this.paths = paths;
    this.clock = clock;
    this.transactions = transactions;
    this.userHome = userHome;
    this.restartWindow = restartWindow;
    this.usageLedger = usageLedger;
    this.workflowNotes = workflowNotes;
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Recovers runs left by the previous core. An idle conversation stays ready for review or another message.
   * Starting or working runs were interrupted. All previous processes lose their tokens.
   */
  public void recover() {
    for (DevelopmentRunEntity r : rows.inStates(ActiveRun.UNFINISHED)) {
      if (rows.verified(r)) {
        rows.recover(r.getId(), ActiveRun.SHUTDOWN_WARNING);
        revoke(r, "GateRook stopped while the run was active.");
      }
    }
    if (flushing.compareAndSet(false, true)) {
      flusher.scheduleWithFixedDelay(this::flushAll, 250, 250, TimeUnit.MILLISECONDS);
      baseChecks.scheduleWithFixedDelay(this::refreshCommandBases, 500, 500, TimeUnit.MILLISECONDS);
    }
  }

  /** Called as soon as this core's application context starts closing. */
  public void coreStopping() {
    coreStopping = true;
  }

  /** Ends the programs and revokes their tokens, distinguishing an unfinished turn from an idle conversation. */
  public void shutdown() {
    coreStopping();
    for (var approval : merges.stop()) {
      approval.inbox().send("failed", "Shutdown cancelled the queued merge. Review it again.", null);
      mergeFinished(approval, new MergeQueue.Result(false, "Shutdown cancelled the queued merge. Review it again.", null));
    }
    flusher.shutdownNow();
    baseChecks.shutdownNow();
    pendingBaseChecks.clear();
    for (ActiveRun run : List.copyOf(active.values())) {
      String endState;
      synchronized (run) {
        if (active.get(run.id()) != run || run.ending()) continue;
        endState = run.endForShutdown();
      }
      AgentSession s = run.session();
      if (s != null) {
        s.close();
      }
      synchronized (run) {
        if (active.get(run.id()) == run) {
          run.state(endState, null);
          ended(run);
        }
      }
    }
    turbo.close();
    events.close();
  }

  // ── Preview and start ───────────────────────────────────────────────────────────────────────────────────────

  /**
   * What a run of the issue would be, with the account and agent the person chose or the defaults. {@code replaces}
   * names the preview on screen this one takes the place of after another choice: its read of the issue serves again
   * while {@link IssueRead#servesAgain} allows, and with it its check of the same agent and its skill recommendation.
   */
  public Preview preview(String connectionId, String key, String agentId, String accountId, List<String> folderIds,
      List<String> folderTokens, Map<String, String> baseBranches, String replaces) {
    Instant now = clock.instant();
    previews.values().removeIf(p -> p.expiresAt().isBefore(now));
    ConnectionView connection = trackers.connection(connectionId);
    // The connection's settings for runs: the parts of the issue its first message is made of.
    RunSettings settings = trackers.runSettings(connectionId, false);
    Set<String> wanted = new HashSet<>();
    settings.parts().stream().filter(part -> part.on() && (part.placeholder() == null
        || settings.template().contains("{" + part.placeholder() + "}"))).forEach(part -> wanted.add(part.id()));
    // Counted before the issue is read, so a change made meanwhile keeps this read from serving again.
    long changes = trackers.issueChanges(connectionId, key);
    Pending candidate = replaces == null ? null : previews.get(replaces);
    Pending earlier = candidate != null && candidate.read().servesAgain(key, connection, changes, wanted, now)
        ? candidate : null;
    // The project the key names gives the agent and account before the ticket system answers. When they are known,
    // the issue's other parts (comments, pictures, criteria) are read beside the issue itself and the rest of this
    // preview, so none of it waits for another read; when they aren't, nothing more is read until the issue says. A
    // preview refused meanwhile drops what that read answers.
    String asked = earlier != null ? null : trackers.scopeOf(connectionId, key);
    Choice early = earlier != null ? null : chooseIfAble(connectionId, asked, agentId, accountId);
    CompletableFuture<IssueContext> parts = early == null ? null
        : CompletableFuture.supplyAsync(() -> trackers.context(connectionId, key, wanted), BESIDE);
    Issue issue = earlier != null ? earlier.read().issue() : trackers.issue(connectionId, key);
    String scope = earlier != null ? earlier.read().scope() : trackers.scopeOf(connectionId, issue.key());
    // The ticket system may know the issue under another key, in another project: that project chooses.
    Choice choice = early != null && Objects.equals(scope, asked) ? early
        : choose(connectionId, scope, agentId, accountId);
    TrackerScopes.Settings set = choice.set();
    AgentSpec agent = choice.agent();
    AgentAccounts.Account account = choice.account();
    List<String> problems = new ArrayList<>();
    List<Folder> folders = set == null ? List.of() : set.folders();
    Path matched = folders.isEmpty() && git != null && "github".equals(connection.kind()) && scope != null
        ? remoteMatch(GitRemotes.gitHubHost(connection.baseUrl()), scope) : null;
    Folder match = matched == null ? null : new Folder(matched.toString(), set == null ? null : set.baseBranch());
    RunFolders selection = RunFolders.select(scopes, folders, match, folderIds, folderTokens);
    List<Folder> targets = selection.targets();
    List<String> targetIds = targets.stream().map(f -> f.equals(match) ? "remote" : f.id()).toList();
    List<String> repositoryNames = new ArrayList<>();
    List<String> remoteBranches = List.of();
    if (!targetIds.containsAll(baseBranches.keySet())) {
      throw ProblemException.unprocessable("Base branches", "Choose base branches for selected folders only.",
          "/baseBranches");
    }
    if (git == null) {
      problems.add("Git isn't installed on this computer, so GateRook can't make the run's worktree.");
    } else if (targets.isEmpty()) {
      problems.add("Choose the folder of " + (scope == null ? "this project" : scope) + " on this computer first.");
    } else {
      Worktrees trees = new Worktrees(git);
      for (int i = 0; i < targets.size(); i++) {
        Folder target = targets.get(i);
        boolean remote = target.equals(match);
        boolean picked = selection.picked().containsKey(target);
        String override = baseBranches.get(targetIds.get(i));
        try {
          Path path = trees.recordedProject(Path.of(target.path()));
          repositoryNames.add(repositoryName(connection, scope, path, folders.size() > 1 || picked || targets.size() > 1));
          if (remote || picked || override != null || target.baseBranch() == null) {
            Worktrees.Branches branches = trees.branches(path);
            if (remote) remoteBranches = branches.branches();
            if (picked && branches.branches().isEmpty()) {
              throw ProblemException.unprocessable("No branches", "Choose a repository with a commit.", "/folderTokens");
            }
            if (override != null && !branches.branches().contains(override)) {
              throw ProblemException.unprocessable("Base branch", "Choose an available base branch for the folder.",
                  "/baseBranches");
            }
            if (override != null || target.baseBranch() == null) {
              targets.set(i, new Folder(target.path(), override != null ? override
                  : Objects.requireNonNullElse(branches.defaultBranch(), "main")));
            }
          }
        } catch (GitException e) {
          if (picked) throw ProblemException.unprocessable("Repository unavailable", shown(e.getMessage()), "/folderTokens");
          if (override != null) {
            throw ProblemException.conflict("Base branch unavailable", shown(e.getMessage()));
          }
          problems.add(shown(e.getMessage()));
        }
      }
    }
    Path folder = targets.isEmpty() ? null : Path.of(targets.getFirst().path());
    String base = targets.isEmpty() ? null : targets.getFirst().baseBranch();
    // The same agent, found ready for the preview this one replaces or by a recent preview, is taken as found: asking
    // a program its version takes a second or more. The start checks it again.
    AgentDetector.Detection found = earlier != null && earlier.agent().id().equals(agent.id())
        && runnable(earlier.found()) ? earlier.found() : programs.recent(agent, now, AGENT_REUSE);
    if (found.state() == AgentDetector.State.MISSING || found.program() == null) {
      problems.add(agent.name() + " isn't installed on this computer.");
    } else if (found.state() == AgentDetector.State.TOO_OLD) {
      problems.add(agent.name() + " " + found.version() + " is older than GateRook runs (" + agent.minimum() + ").");
    }
    String full = capProblem(account);
    if (full != null) {
      problems.add(full);
    }
    // The connection's first message: the template filled from the issue and the run, then masked as a whole.
    List<String> warnings = new ArrayList<>();
    IssueRead read = earlier != null ? earlier.read() : null;
    if (read == null) {
      IssueContext got = IssueContext.NONE;
      boolean whole = true;
      try {
        got = parts != null ? joined(parts) : trackers.context(connectionId, issue.key(), wanted);
      } catch (ProblemException e) {
        whole = false;
        warnings.add("GateRook could not read more of " + issue.key() + " than its title and description: "
            + e.getMessage());
      }
      read = new IssueRead(connectionId, issue, scope, got, wanted, connection.version(), changes, now, whole);
    }
    IssueContext context = read.context();
    if (!context.leftOut().isEmpty()) {
      warnings.add(leftOutPictures(issue.key(), context.leftOut()));
    }
    String branch = Worktrees.suggestBranch(issue.key());
    // The project's rules for agents end it: the person sees them in the message and can change it before the start.
    List<TrackerScopes.Rule> rules = set == null ? List.of() : set.rules();
    Masker.MaskedText message = mask(FirstMessage.withRules(FirstMessage.compose(settings.template(),
        FirstMessage.values(issue, context, settings, repositoryNames.isEmpty() ? Objects.toString(scope, "")
            : String.join(", ", repositoryNames), branch, Issue.MAX_AGENT_DESCRIPTION)), scope, rules));
    Map<String, String> resolvedBranches = new HashMap<>();
    targets.forEach(f -> resolvedBranches.put(f.id(), f.baseBranch()));
    // A lone matched clone keeps the original preview shape. In a mixed picker it has a row like every other choice.
    boolean implicitRemote = "remote".equals(selection.source());
    List<String> selectedIds = implicitRemote ? List.of() : targetIds;
    List<Folder> available = new ArrayList<>(folders);
    if (match != null && !implicitRemote) available.add(match);
    available.addAll(selection.picked().keySet());
    List<Trackers.FolderView> choices = available.stream().map(f -> new Trackers.FolderView(
        f.equals(match) ? "remote" : f.id(), f.path(), DisplayPaths.display(Path.of(f.path()), userHome),
        resolvedBranches.getOrDefault(f.id(), f.baseBranch()))).toList();
    Instant expires = clock.instant().plus(PREVIEW_TTL);
    String id = Ids.next("rp_");
    AgentAccounts.Selection recent = accounts.lastSelection(account.id());
    // The last mode the person chose, whichever project or agent this task uses.
    Preview view = new Preview(id, connectionId, connection.kind(), issue.key(), issue.title(), issue.url(), scope,
        folder == null ? null : folder.toString(), DisplayPaths.display(folder, userHome), selection.source(), base, branch,
        agent.id(), agent.name(), account.id(), account.name(), runMode.get().id(), recent.model(), recent.effort(),
        message.text(), message.outcome().fields(), endpointChoices(), List.copyOf(problems), expires,
        "github".equals(connection.kind()) && !"Open".equals(issue.status()) ? null : settings.startStatus(),
        List.copyOf(warnings), context.images().stream().map(i -> new PreviewImage(i.id(), i.name(), i.mimeType(),
            i.data().length, i.data())).toList(), choices, selectedIds.size() == 1 ? selectedIds.getFirst() : null,
        selectedIds, remoteBranches, skills.snapshot().catalog(), rules.size());
    if (!context.images().isEmpty()) {
      // The pictures wait in memory for the start: only for the newest few previews.
      List<Map.Entry<String, Pending>> holding = previews.entrySet().stream().filter(e -> !e.getValue().images()
          .isEmpty()).sorted(Comparator.comparing(e -> e.getValue().expiresAt())).toList();
      for (int i = 0; i <= holding.size() - MAX_PREVIEWS_WITH_IMAGES; i++) {
        previews.remove(holding.get(i).getKey());
      }
    }
    // The skills recommended for the preview this one replaces, when it asked about the same issue the same way.
    Supplier<List<String>> recommended = earlier != null && earlier.view().agent().equals(view.agent())
        && earlier.view().accountId().equals(view.accountId()) && earlier.view().skills().equals(view.skills())
        && earlier.template().equals(settings.template())
        ? earlier.recommendations() : recommendations(view, issue, settings.template(), found);
    previews.put(id, new Pending(view, folder, agent, expires, context.images(), selection, List.copyOf(targets),
        recommended, read, found, settings.template()));
    return view;
  }

  /** The project's settings, and the agent and account a preview of one of its issues starts with. */
  private record Choice(TrackerScopes.Settings set, AgentSpec agent, AgentAccounts.Account account) {}

  /** An explicit choice belongs to this task. A project without a preset can reuse the last working account. */
  private Choice choose(String connectionId, String scope, String agentId, String accountId) {
    TrackerScopes.Settings set = scope == null ? null : scopes.get(connectionId, scope);
    String selected = agentId != null ? agentId : set == null ? null : set.defaultAgent();
    if (selected == null && accountId == null) {
      AgentAccounts.Account last = agents.lastUsedAccount().orElse(null);
      if (last != null) {
        AgentSpec agent = AgentCatalog.find(last.agent()).orElseThrow();
        if (runnable(programs.recent(agent, clock.instant(), AGENT_REUSE))) return new Choice(set, agent, last);
      }
    }
    AgentSpec agent = AgentCatalog.find(selected)
        .orElseThrow(() -> ProblemException.unprocessable("Agent", "Choose one of the agents GateRook knows.",
            "/agent"));
    AgentAccounts.Account account = account(agent, accountId != null ? accountId
        : set != null && set.defaultAccountId() != null ? set.defaultAccountId() : null, accountId != null);
    return new Choice(set, agent, account);
  }

  /** {@link #choose}, or null where it would be a problem: the issue's own project says once it is read. */
  private Choice chooseIfAble(String connectionId, String scope, String agentId, String accountId) {
    try {
      return choose(connectionId, scope, agentId, accountId);
    } catch (ProblemException e) {
      return null;
    }
  }

  /** What a read made beside the preview answered; its failure is the preview's. */
  private static <T> T joined(CompletableFuture<T> read) {
    try {
      return read.join();
    } catch (CompletionException e) {
      if (e.getCause() instanceof RuntimeException failure) {
        throw failure;
      }
      throw e;
    }
  }

  /** The form and an automatic start share one classification, even when their requests overlap. */
  public SkillRecommendations recommendSkills(String previewId) {
    return new SkillRecommendations(pending(previewId).recommendations().get());
  }

  private Pending pending(String previewId) {
    Pending pending = previews.get(Objects.toString(previewId, ""));
    if (pending == null || !clock.instant().isBefore(pending.expiresAt())) {
      throw ProblemException.conflict("Preview expired", "This preview is no longer valid. Open the run again.");
    }
    return pending;
  }

  private Supplier<List<String>> recommendations(Preview preview, Issue issue, String template,
      AgentDetector.Detection previewProgram) {
    String type = cut(mask(Objects.toString(issue.type(), "")).text(), 100);
    String title = includesTitle(template) ? cut(mask(Objects.toString(issue.title(), "")).text(), 384) : "";
    String description = template.contains("{description}")
        ? cut(mask(Objects.toString(issue.description(), "")).text(), 2000) : "";
    return SingletonSupplier.of(() -> {
      if (!"connected".equals(trackers.connection(preview.connectionId()).state())) {
        throw ProblemException.conflict("Connection changed", "Reconnect the ticket system before using this preview.");
      }
      String currentTemplate = trackers.runSettings(preview.connectionId(), false).template();
      TrackerScopes.Settings project = preview.scope() == null ? null : scopes.get(preview.connectionId(), preview.scope());
      boolean projectDefault = project != null && project.defaultAgent() != null;
      String agentId = projectDefault ? project.defaultAgent() : preview.agent();
      String accountId = projectDefault ? project.defaultAccountId() : preview.accountId();
      var offered = new HashSet<>(preview.skills());
      var available = skills.snapshot().catalog().stream().filter(offered::contains).toList();
      AgentCatalog.Launch launch = AgentCatalog.find(agentId).map(agent -> textModelLaunch(
          agent.id().equals(previewProgram.agent().id()) ? previewProgram : programs.find(agent), accountId)).orElse(null);
      return recommender.recommend(type, includesTitle(currentTemplate) ? title : "",
          currentTemplate.contains("{description}") ? description : "", agentId, launch, available);
    });
  }

  private static boolean includesTitle(String template) {
    return template.contains("{title}") || template.contains("{summary}");
  }

  Map<String, Long> contextCandidates() {
    Map<String, Long> snapshot = new HashMap<>();
    active.forEach((id, run) -> snapshot.put(id, run.items().seq()));
    return snapshot;
  }

  AgentCatalog.Launch contextLaunch(ContextWork work) {
    synchronized (lock(work.id())) {
      ActiveRun live = active.get(work.id());
      if (live == null || live.ending() || live.items().generation() != work.generation()
          || !contextWorkCurrent(work)) return null;
      return AgentCatalog.find(work.agent())
          .map(agent -> textModelLaunch(programs.find(agent), work.accountId())).orElse(null);
    }
  }

  private AgentCatalog.Launch textModelLaunch(AgentDetector.Detection found, String accountId) {
    if (!runnable(found)) return null;
    try {
      AgentAccounts.Account account = account(found.agent(), accountId, accountId != null);
      return AgentCatalog.launch(found.agent(), found.program(), accounts.folderFor(account.id()), System.getenv());
    } catch (ProblemException unavailable) {
      return null;
    }
  }

  /** Bind a draft to the same recipient and wait the person sees. Never hold a run lock during inference. */
  ReplySuggestions.Source replySource(ReplySuggestions.Target target) {
    var owner = verified(target.id());
    var current = view(owner);
    if (current.agentGeneration() != target.generation() || current.needsContext()
        || current.approvals() > 0 || !current.queue().isEmpty()) throw ReplySuggestions.stale();
    SessionSink.Question question = null;
    if (target.questionId() != null) {
      ActiveRun live = active.get(target.id());
      if (!"question".equals(current.waiting()) || !ActiveRun.WORKING.equals(current.state())
          || live == null || live.items().generation() != target.generation()) throw ReplySuggestions.stale();
      question = live.questionForDraft(target.questionId());
      if (question == null) throw ReplySuggestions.stale();
    } else {
      if (current.pendingWork() || current.replySeq() == null || !current.replySeq().equals(target.replySeq())) {
        throw ReplySuggestions.stale();
      }
      // A displayed plan can predate a switch or be unverified. Only a signed, open plan can trigger inference.
      var plan = rows.lastItem(target.id(), "plan").orElseThrow(ReplySuggestions::stale);
      if (!Long.valueOf(target.generation()).equals(plan.getContextGeneration())) throw ReplySuggestions.stale();
      if (!rows.verifiedContextItem(plan)) throw RunRows.changedOutside();
      var status = planSummary(plan.getPayload());
      if (status == null || status.done() >= status.total()) throw ReplySuggestions.stale();
    }
    if (!ToolFreeAgent.supports(current.agent()) || current.accountId() == null) return null;
    var launch = AgentCatalog.find(current.agent()).map(agent -> textModelLaunch(
        programs.recent(agent, clock.instant(), AGENT_REUSE), current.accountId())).orElse(null);
    if (launch == null) return null;
    var recent = rows.signedDialogueBefore(target.id(), target.generation(), List.of("user", "text"),
        rows.memory(owner).start(), Long.MAX_VALUE, 6);
    return new ReplySuggestions.Source(current.agent(), current.accountId(), launch, recent, question);
  }

  void recordReplyUsage(ReplySuggestions.Target target, String agent, String sampleId, RunItem.ModelUsage usage) {
    tryRecordUsage(target.id(), () -> usageLedger.record(target.id(), target.generation(), agent,
        "reply-suggestion", sampleId + "/" + usage.model(), usage, false, false));
  }

  /** Use only the person's selected, currently verified account for authoring a new issue. */
  AgentCatalog.Launch draftLaunch(String agentId, String accountId) {
    var agent = AgentCatalog.find(agentId).orElseThrow(() ->
        ProblemException.unprocessable("Drafting agent", "Choose an installed drafting agent.", "/agent"));
    var account = account(agent, accountId, true);
    var found = programs.find(agent);
    if (!runnable(found)) throw notInstalled(agent);
    return AgentCatalog.launch(agent, found.program(), accounts.folderFor(account.id()), System.getenv());
  }

  public Sent start(String previewId, String message, String modeId, String model, String effort, Boolean ultraMode, Boolean fastMode,
      List<String> endpointSlugs, List<String> imageIds, String confirm, List<String> skillIds, String branch,
      List<MessageAttachment> attachments, boolean turboCode, long turboConcurrency) {
    if (turboConcurrency < 1 || turboConcurrency > 25) throw ProblemException.unprocessable("Worker limit",
        "Choose between 1 and 25 parallel workers.", "/turboConcurrency");
    if (branch != null && !Worktrees.validRunBranch(branch)) {
      throw ProblemException.unprocessable("New branch", "Use a valid new branch name, such as feature/issue-42.",
          "/branch");
    }
    Mode asked = modeId == null ? null : mode(modeId);
    if (asked == Mode.BYPASS && !CONFIRM_BYPASS.equals(confirm)) {
      throw ProblemException.unprocessable("Confirm Bypass permissions", "Bypass permissions lets the agent act "
          + "without asking, outside its worktree too. Confirm it to start the run this way.", "/confirm");
    }
    String cleanModel = model(model);
    String cleanEffort = effort(effort);
    String text = message == null || message.isBlank() ? null : text(message, MAX_MESSAGE, "/message");
    List<String> chosen = endpoints(endpointSlugs);
    Pending pending = pending(previewId);
    Preview p = pending.view();
    // Without a mode, the one the preview showed: the mode chosen last, for every new task. Bypass still needs its
    // confirmation then.
    Mode mode = asked != null ? asked : Objects.requireNonNullElse(Mode.of(p.mode()), Mode.EDIT);
    if (mode == Mode.BYPASS && !CONFIRM_BYPASS.equals(confirm)) {
      throw ProblemException.unprocessable("Confirm Bypass permissions", "Bypass permissions, this preview's mode, "
          + "lets the agent act without asking, outside its worktree too. Confirm it, or name another mode.",
          "/confirm");
    }
    checkProviderSettings(p.agent(), ultraMode, fastMode);
    if (turboCode) TurboCode.requireProvider(p.agent());
    List<String> requested = skillIds == null ? pending.recommendations().get() : List.copyOf(skillIds);
    Set<String> offered = p.skills().stream().map(TaskSkills.Skill::id).collect(java.util.stream.Collectors.toSet());
    if (!offered.containsAll(requested)) {
      throw ProblemException.unprocessable("Unknown task skill", "Choose skills from this preview.", "/skills");
    }
    var available = skills.snapshot();
    if (!available.catalog().stream().map(TaskSkills.Skill::id).toList().containsAll(requested)) {
      throw ProblemException.conflict("Preview expired", "A selected skill set was disconnected. Open a new preview.");
    }
    List<IssueContext.Image> images = pending.images();
    if (imageIds != null) {
      Set<String> kept = new HashSet<>(imageIds);
      if (!images.stream().map(IssueContext.Image::id).toList().containsAll(kept)) {
        throw ProblemException.unprocessable("Pictures", "Choose among the pictures the preview showed.", "/images");
      }
      images = images.stream().filter(i -> kept.contains(i.id())).toList();
    }
    AgentSession.Factory factory = factories.get(pending.agent().protocol());
    if (git == null) {
      throw gitMissing();
    }
    if (pending.folder() == null || p.baseBranch() == null) {
      throw ProblemException.conflict("No folder", "Choose the project's folder on this computer first.");
    }
    // A preview must not grant a folder that has since been disconnected, removed or redirected.
    ConnectionView connection = trackers.connection(p.connectionId());
    if (!"connected".equals(connection.state())) {
      throw ProblemException.conflict("Connection changed", "Reconnect the ticket system before starting the run.");
    }
    TrackerScopes.Settings current = p.scope() == null ? null : scopes.get(p.connectionId(), p.scope());
    RunFolders selection = pending.selection();
    List<Folder> configured = current == null ? List.of() : current.folders();
    boolean stillChosen = selection.allConfigured() ? configured.equals(selection.configured())
        : configured.containsAll(selection.configured());
    if (selection.remote() != null) {
      stillChosen = configured.isEmpty()
          && Objects.equals(selection.remote().baseBranch(), current == null ? null : current.baseBranch())
          && pending.folder().equals(remoteMatch(GitRemotes.gitHubHost(connection.baseUrl()), p.scope()));
    }
    if (!stillChosen) {
      throw ProblemException.conflict("Project folder changed", "Open a new preview to choose the project folder.");
    }
    AgentDetector.Detection found = programs.find(pending.agent());
    if (!runnable(found)) {
      throw notInstalled(pending.agent());
    }
    AgentAccounts.Account account = account(pending.agent(), p.accountId(), true);
    Path accountFolder = accounts.folderFor(account.id());
    Map<String, String> accountEnv = AgentCatalog.launch(pending.agent(), found.program(), accountFolder,
        System.getenv()).env();
    String slot = "start:" + previewId;
    reserve(slot, account);
    RunWorkspace.Created prepared;
    RunRepository primary;
    Path workingDirectory;
    List<Path> roots;
    DevelopmentRunEntity row;
    RunTokens.Issued issued;
    PermissionBroker broker;
    List<Attachment> firstAttachments;
    Path scratch = null;
    try {
      if (!clock.instant().isBefore(pending.expiresAt())) {
        throw ProblemException.conflict("Preview expired", "This preview is no longer valid. Open the run again.");
      }
      if (previews.get(previewId) != pending) {
        throw ProblemException.conflict("Preview used", "This preview started a run already.");
      }
      List<SelectedAttachment> selected = chosen(attachments, images);
      Worktrees worktrees = new Worktrees(git);
      try {
        prepared = grants.withProjectFolders(selection.grants(), () -> {
          try {
            return RunWorkspace.create(worktrees, pending.targets(), p.branch(), branch);
          } catch (GitException e) {
            throw ProblemException.conflict("Worktree", shown(e.getMessage()));
          }
        });
      } catch (IllegalArgumentException expired) {
        throw ProblemException.unprocessable("Choose the folder again",
            "A folder choice is no longer valid. Use Add folder to choose it again.", "/folderTokens");
      }
      primary = prepared.repositories().getFirst();
      workingDirectory = RunWorkspace.workingDirectory(prepared.repositories());
      roots = RunWorkspace.roots(prepared.repositories());
      DevelopmentRunEntity draft = new DevelopmentRunEntity(p.connectionId(), p.trackerKind(), p.key(), p.url(),
          p.title(), p.scope(), primary.folder(), pending.agent().id(), account.id(), mode.id(), cleanModel,
          cleanEffort, primary.branch(), primary.baseBranch(), JSON.writeValueAsString(chosen), clock.instant());
      draft.setUltraMode(ultraMode);
      draft.setFastMode(fastMode);
      if (turboCode) draft.setTurboConcurrency((int) turboConcurrency);
      draft.setBaseSha(primary.baseSha());
      draft.setWorktree(primary.worktree());
      draft.setRepositories(RunWorkspace.encode(prepared.repositories()));
      try {
        scratch = scratch(draft.getId());
        broker = new PermissionBroker(mode, new PathPolicy(workingDirectory, List.of(), roots, scratch));
        issued = tokens.issue(draft.getId(), Worktrees.slug(p.key()), pending.agent().id(), chosen);
        try {
          firstAttachments = prepare(draft.getId(), 0, broker, selected);
          draft.setTokenIds(JSON.writeValueAsString(issued.tokenIds()));
          row = rows.insert(draft);
          runMode.remember(mode);
        } catch (RuntimeException e) {
          tokens.revoke(issued.tokenIds(), "The run could not start.");
          throw e;
        }
        previews.remove(previewId, pending);
      } catch (RuntimeException e) {
        if (!selected.isEmpty()) {
          try {
            deleteTree(privateParent(paths.home(), "attachments", false).resolve(draft.getId()));
          } catch (IOException cleanup) {
            e.addSuppressed(cleanup);
          }
        }
        deleteTree(scratch);
        try {
          RunWorkspace.remove(worktrees, prepared.repositories(), prepared.repositories().size() > 1
              ? workingDirectory : null);
        } catch (GitException removal) {
          e.addSuppressed(removal);
        }
        throw e;
      }
    } catch (RuntimeException e) {
      release(slot);
      throw e;
    }

    String said = text == null ? p.message() : text;
    if (!primary.branch().equals(p.branch()) && (text == null || branch == null)) {
      // Substitute the chosen branch in the suggestion or update the message after an automatic name collision.
      said = said.replaceAll(Pattern.quote(p.branch()) + "(?![\\w/-])", Matcher.quoteReplacement(primary.branch()));
    }
    Masker.MaskedText task = text == null && branch == null ? new Masker.MaskedText(said, Masker.Outcome.NONE)
        : mask(said);
    int masked = task.outcome().fields() + (text == null ? p.masked() : 0);
    String taskMessage = available.taskMessage(task.text(), requested, true);
    String guidance = FirstMessage.instructions(p.key(), prepared.repositories(), scratch)
        + (turboCode ? TurboCode.GUIDANCE : "")
        + (browser != null && browser.offered() ? "\n\n" + RunBrowser.GUIDANCE : "")
        + FirstMessage.workflowNotes(notesOf(prepared.repositories()));
    List<String> gitWarnings = prepared.warnings().stream().map(this::shown).toList();
    List<String> warnings = new ArrayList<>(gitWarnings);
    ActiveRun run = new ActiveRun(row.getId(), itemWriter(row.getId(), 0, 0), broker, host());
    ObjectNode user = JsonNodeFactory.instance.objectNode().put("text", taskMessage);
    if (!requested.isEmpty()) {
      user.put("requestText", task.text());
      user.set("selectedSkills", JSON.valueToTree(requested.stream().distinct().toList()));
    }
    String userItem = run.nextId("user");
    ActiveRun.recordAttachments(user, firstAttachments);
    run.items().put(userItem, "user", user, true);
    for (String warning : gitWarnings) {
      run.notice(RunItem.Notice.Level.WARNING, warning);
    }
    if (scratch == null) {
      run.notice(RunItem.Notice.Level.WARNING, NO_SCRATCH);
    }
    adopt(run, slot, account.id(), issued.tokenIds());
    try {
      Path runDir;
      try {
        runDir = runDir(row.getId());
        run.broker().paths().attach(attachmentsDir(row.getId()));
      } catch (IOException e) {
        fail(run, "GateRook could not make the run's private folders: " + e.getMessage());
        return new Sent(view(rows.get(row.getId())), masked, gitWarnings);
      }
      AgentSession session = factory.create(new AgentSession.Spec(row.getId(), pending.agent(), found.program(),
          workingDirectory, runDir, accountEnv, new AgentSession.Settings(mode, cleanModel, cleanEffort, ultraMode, fastMode),
          servers(run, issued.endpoints(), row.getTurboConcurrency() != null), run.broker().paths().readOnly(), null, roots, scratch), run);
      run.session(session);
      if (p.startStatus() != null) moveAtStart(run, p, warnings);
      run.items().flush();
      Thread.ofVirtual().name("development-run-" + row.getId())
          .start(() -> open(run, guidance, new AgentSession.Prompt(task.text(), firstAttachments, userItem), requested));
    } catch (RuntimeException e) {
      // The run gives its place and its tokens back rather than stay starting.
      fail(run, "GateRook could not start the agent (" + e.getClass().getSimpleName() + ").");
      return new Sent(view(rows.get(row.getId())), masked, gitWarnings);
    }
    return new Sent(view(rows.get(row.getId())), masked, List.copyOf(warnings));
  }

  /** Apply the previewed starting status before the agent receives its first message. */
  private void moveAtStart(ActiveRun run, Preview preview, List<String> warnings) {
    try {
      Trackers.StatusSelection selection = trackers.startSelection(preview.connectionId(), preview.key(), preview.startStatus());
      if (selection == null) return;
      IssueTransition moved = trackers.applySelectedStatus(preview.connectionId(), preview.key(), selection);
      run.notice(RunItem.Notice.Level.INFO, mask("GateRook moved " + preview.key() + " to " + moved.status() + ".").text());
    } catch (ProblemException e) {
      String warning = mask("Could not change the starting status of " + preview.key() + ". " + e.getMessage()).text();
      run.notice(RunItem.Notice.Level.WARNING, warning);
      warnings.add(warning);
    }
  }

  // ── Reading ─────────────────────────────────────────────────────────────────────────────────────────────────

  public List<RunView> list() {
    Map<String, Integer> approvals = approvalCounts();
    List<DevelopmentRunEntity> all = rows.all();
    return all.stream().map(r -> view(r, approvals, true)).toList();
  }

  public RunView get(String id) {
    return view(rows.get(id));
  }

  /** The items that changed after {@code after}, at most 500, sorted by their place in the conversation. */
  public ItemsPage items(String id, long after) {
    DevelopmentRunEntity row = rows.get(id);
    if (!verified(row)) {
      throw RunRows.changedOutside();
    }
    List<DevelopmentRunItemEntity> changed = rows.items(id, Math.max(0, after));
    long seq = Math.max(0, after);
    List<ItemView> out = new ArrayList<>(changed.size());
    for (DevelopmentRunItemEntity i : changed) {
      seq = Math.max(seq, i.getSeq());
      JsonNode payload;
      try {
        payload = JSON.readTree(i.getPayload());
      } catch (JacksonException e) {
        payload = JsonNodeFactory.instance.objectNode();
      }
      if ("turbo_worker".equals(i.getKind())) {
        rows.verifyWorker(i);
        ((ObjectNode) payload).remove(List.of("instruction", "patch", "patchTruncated", "needsRecovery", "reviewedRevision"));
      }
      var attachments = payload.path("attachments");
      if (attachments.isArray() && attachments.valueStream().anyMatch(a -> a.has("preview"))) {
        boolean trusted = !DISCARDED.equals(row.getState()) && "user".equals(i.getKind()) && rows.verifiedContextItem(i);
        for (JsonNode a : attachments) {
          if (a instanceof ObjectNode entry && entry.has("preview")) {
            boolean available = trusted && "image".equals(entry.path("kind").asString("")) && entry.get("preview").isObject();
            entry.remove("preview");
            if (available) entry.put("preview", true);
          }
        }
      }
      out.add(new ItemView(i.getItemId(), i.getSeq(), i.getPosition(), i.getKind(), payload, i.isDone(), i.getAt()));
    }
    out.sort(Comparator.comparingLong(ItemView::position));
    return new ItemsPage(id, out, seq, changed.size() == RunRows.PAGE);
  }

  /** Only copies bound to this queue entry or signed user message can be displayed. */
  public AttachmentImage attachmentImage(String id, String itemId, int index) {
    var row = verified(id);
    if (DISCARDED.equals(row.getState()) || index < 0 || index >= MAX_ATTACHMENTS) throw imageUnavailable();
    ActiveRun run = active.get(id);
    if (run != null && run.items().generation() == row.getAgentGeneration()) {
      for (var message : run.queue()) {
        if (!message.id().equals(itemId)) continue;
        if (index >= message.attachments().size()) throw imageUnavailable();
        Attachment a = message.attachments().get(index);
        if (a.kind() != Attachment.Kind.IMAGE || a.previewDigest() == null) throw imageUnavailable();
        return readImage(row.getId(), run.items().generation(), a.path().getParent().getFileName().toString(),
            a.path().getFileName().toString(), a.previewDigest());
      }
    }
    var item = items.findById(new DevelopmentRunItemEntity.Key(row.getId(), itemId)).orElseThrow(RunService::imageUnavailable);
    if (!"user".equals(item.getKind()) || !item.isDone() || !rows.verifiedContextItem(item)) throw imageUnavailable();
    long generation = item.getContextGeneration();
    if (generation < 0 || generation > row.getAgentGeneration()) throw imageUnavailable();
    JsonNode a = JSON.readTree(item.getPayload()).path("attachments").path(index);
    if (!"image".equals(a.path("kind").asString(""))) throw imageUnavailable();
    JsonNode ref = a.path("preview");
    return readImage(row.getId(), generation, ref.path("folder").asString(""), ref.path("file").asString(""),
        ref.path("sha256").asString(""));
  }

  private AttachmentImage readImage(String id, long generation, String folder, String file, String digest) {
    if (!folder.matches("m[0-9]{1,20}") || !file.matches("[A-Za-z0-9_-][A-Za-z0-9._-]{0,110}")
        || !digest.matches("[0-9a-f]{64}")) throw imageUnavailable();
    try {
      Path parent = privateParent(paths.home(), "attachments", false);
      Path run = checkedPrivateDirectory(parent.resolve(privateFolderId(id, generation)), false);
      Path copy = checkedPrivateDirectory(run.resolve(folder), false).resolve(file);
      if (!Files.isRegularFile(copy, LinkOption.NOFOLLOW_LINKS) || !copy.toRealPath().equals(copy)) throw imageUnavailable();
      try (InputStream in = Files.newInputStream(copy, LinkOption.NOFOLLOW_LINKS)) {
        byte[] bytes = in.readNBytes((int) MAX_ATTACHMENT + 1);
        if (bytes.length > MAX_ATTACHMENT || !sha256(bytes).equals(digest)) throw imageUnavailable();
        String mime = imageType(bytes);
        if (mime == null) throw imageUnavailable();
        return new AttachmentImage(mime, bytes);
      }
    } catch (IOException e) {
      throw imageUnavailable();
    }
  }

  private static ProblemException imageUnavailable() {
    return ProblemException.notFound("Image unavailable", "The original attachment preview is unavailable.");
  }

  /** The requests of the run's endpoint tokens that wait for a person on Approvals, the closest to its end first. */
  public List<ApprovalRow> approvals(String id) {
    DevelopmentRunEntity row = verified(id);
    return tokens.pending(ids(row.getTokenIds())).stream().map(a -> new ApprovalRow(a.id(), a.tool(),
        a.endpointSlug(), a.env() == null ? null : a.env().id(), a.connectionName(),
        a.action() == null || a.action().summary() == null ? null : mask(a.action().summary()).text(),
        a.createdAt(), a.expiresAt())).toList();
  }

  /** Handoff links and the latest staging and production service requests of the run's retained session tokens. */
  public DeliveryView delivery(String id) {
    DevelopmentRunEntity row = verified(id);
    Set<String> links = new LinkedHashSet<>();
    if (row.getPrUrl() != null) links.add(row.getPrUrl());
    if (row.getHandoff() != null) {
      try {
        JsonNode handoff = JSON.readTree(row.getHandoff());
        handoff.path("repositories").forEach(repo -> {
          if (repo.path("pullRequestUrl").isString()) links.add(repo.get("pullRequestUrl").asString());
        });
        if (handoff.path("pullRequestUrl").isString()) links.add(handoff.get("pullRequestUrl").asString());
      } catch (JacksonException ignored) {
        // A legacy handoff without a readable manifest can still have an independently stored PR URL.
      }
    }
    List<DeliveryRequest> requests = tokens.delivery(ids(row.getTokenIds())).stream().map(a -> {
      ToolResult result = a.result();
      String outcome = a.error();
      if (result != null && (a.resultExpiresAt() == null || a.resultExpiresAt().isAfter(clock.instant()))) {
        outcome = result.content().stream().map(ToolResult.Content::text).filter(t -> t != null && !t.isBlank())
            .findFirst().orElseGet(() -> result.structuredContent() == null ? null : result.structuredContent().toString());
      }
      String summary = a.action() == null ? null : a.action().summary();
      return new DeliveryRequest(a.id(), a.env().id(), a.endpointSlug(), a.tool(), a.status(),
          summary == null ? null : cut(mask(summary).text(), 160), outcome == null ? null : cut(mask(outcome).text(), 240));
    }).toList();
    return new DeliveryView(links.stream().map(url -> mask(url).text()).toList(), requests, deliveryWorkflows(row));
  }

  /**
   * The delivery workflows of the run's project, which Request staging and Request production send to the agent:
   * {@code null} for a run without a project, for one whose ticket system is gone or changed outside GateRook, so
   * that a workflow could be neither read nor saved, and for one whose project settings were changed outside
   * GateRook, whose workflows are never used. With {@code null} the page sends GateRook's own instruction.
   */
  private Trackers.WorkflowsView deliveryWorkflows(DevelopmentRunEntity row) {
    if (row.getScopeKey() == null || !trackers.usable(row.getConnectionId())) {
      return null;
    }
    try {
      TrackerScopes.Settings set = scopes.get(row.getConnectionId(), row.getScopeKey());
      TrackerScopes.Workflows workflows = set == null ? TrackerScopes.Workflows.NONE : set.workflows();
      return new Trackers.WorkflowsView(workflows.stage(), workflows.prod());
    } catch (ProblemException changedOutside) {
      return null;
    }
  }

  /**
   * The runs that wait for the person, counted as the task page says it, and the tasks the sidebar lists: those with
   * work in progress or a decision of the person's, newest first.
   */
  public Summary summary() {
    Set<String> waiting = new HashSet<>(approvalCounts().keySet());
    List<DevelopmentRunEntity> listed = new ArrayList<>();
    for (DevelopmentRunEntity row : rows.inStates(List.of(ActiveRun.STARTING, ActiveRun.WORKING, ActiveRun.IDLE,
        ActiveRun.READY))) {
      if (!rows.verified(row)) continue;
      if (row.getWaiting() != null) waiting.add(row.getId());
      listed.add(row);
    }
    listed.sort(Comparator.comparing(DevelopmentRunEntity::getCreatedAt).reversed()
        .thenComparing(DevelopmentRunEntity::getId));
    Set<IssueRef> seen = new HashSet<>();
    List<ActiveTask> tasks = new ArrayList<>();
    for (DevelopmentRunEntity row : listed) {
      IssueRef issue = new IssueRef(row.getConnectionId(), row.getIssueKey());
      if (seen.add(issue)) {
        tasks.add(new ActiveTask(issue.connectionId(), issue.key(), row.getIssueSummary()));
      }
    }
    return new Summary(waiting.size(), List.copyOf(tasks));
  }

  /**
   * The worktree of a run, for the desktop app to open: its real folder, still {@code <project>/.worktrees/<name>}
   * with no link on the way; 404 for an unknown, discarded or changed run, 409 when the folder is no longer the run's.
   */
  public Path worktreeOf(String id) {
    return worktreeOf(internal(id));
  }

  private Path worktreeOf(DevelopmentRunEntity row) {
    if (row.getWorktree() == null || DISCARDED.equals(row.getState())) {
      throw ProblemException.notFound("No worktree", "This run has no worktree.");
    }
    if (git == null) {
      throw gitMissing();
    }
    try {
      return checkedWorkspace(row);
    } catch (InvalidPathException e) {
      throw ProblemException.notFound("No worktree", "This run has no worktree.");
    } catch (GitException e) {
      throw ProblemException.conflict("Worktree", shown(e.getMessage()));
    }
  }

  public DocumentView document(String id, String path) {
    DevelopmentRunEntity row = internal(id);
    Path workspace = worktreeOf(row);
    return new DocumentView(mask(RunDocument.read(workspace, RunWorkspace.roots(repositories(row)),
        scratchOf(row.getId()), path)).text());
  }

  /**
   * A picture in the run's working directory or its scratchpad for its chat, as its first bytes show it. GateRook
   * can't mask one.
   */
  public AttachmentImage image(String id, String path) {
    DevelopmentRunEntity row = internal(id);
    byte[] bytes = RunDocument.picture(worktreeOf(row), RunWorkspace.roots(repositories(row)), scratchOf(row.getId()),
        path);
    String type = imageType(bytes);
    if (type == null) {
      throw ProblemException.unprocessable("Unreadable picture", "Choose a PNG, JPEG, GIF or WebP picture.", "/path");
    }
    return new AttachmentImage(type, bytes);
  }

  static List<RunRepository> repositories(DevelopmentRunEntity row) {
    return RunWorkspace.repositories(row);
  }

  /** A repository of a verified run, with its exact membership and git back-reference intact. */
  private void checkRepository(DevelopmentRunEntity row, RunRepository repo, Scope scope) throws GitException {
    List<RunRepository> all = repositories(row);
    RunWorkspace.checkLayout(all, scope);
    RunWorkspace.check(new Worktrees(git), repo, all.size() > 1 ? RunWorkspace.workingDirectory(all) : null,
        Checkout.REGISTERED);
  }

  private Path checkedWorkspace(DevelopmentRunEntity row) throws GitException {
    List<RunRepository> all = repositories(row);
    RunWorkspace.checkLayout(all, Scope.ENTIRE_WORKSPACE);
    Path directory = RunWorkspace.workingDirectory(all);
    Worktrees trees = new Worktrees(git);
    for (RunRepository repo : all) {
      RunWorkspace.check(trees, repo, all.size() > 1 ? directory : null, Checkout.REGISTERED);
    }
    return directory;
  }

  // ── The conversation ────────────────────────────────────────────────────────────────────────────────────────

  private TurboCode.Context turboContext(RunTickets.Access access) {
    ActiveRun run = access.activeRun();
    var row = access.verifiedRun();
    requireRecipient(run, row, run.items().generation());
    long epoch = run.workerEpoch();
    if (row.getTurboConcurrency() == null || !ActiveRun.WORKING.equals(run.state()) || !run.acceptsWorkerGrant(epoch)) {
      throw ProblemException.conflict("TurboCode", "Use the coordinator tools during an active TurboCode turn.");
    }
    long generation = row.getAgentGeneration();
    return new TurboCode.Context(run, generation, row.getTurboConcurrency(), repositories(row), seq -> {
      var current = active.get(run.id());
      if (current != null) current.items().observe(seq);
      if (!coreStopping) {
        if (current != null) events.changed(run.id(), current.state(), current.waiting(), current.items().seq());
        else events.changed(run.id(), rows.get(run.id()).getState(), null, seq);
      }
    }, () -> {
      var current = access.verifiedRun();
      requireRecipient(run, current, generation);
      if (coreStopping || !run.acceptsWorkerGrant(epoch) || !row.getMode().equals(current.getMode())) throw recipientChanged();
    }, () -> {
      synchronized (run) {
        if (!run.acceptsWorkerGrant(epoch)) return;
        turboReturns.add(run);
        wakeTurbo(run);
      }
    });
  }

  public ObjectNode delegateMicroAgents(RunTickets.Access access, String group, String role, JsonNode jobs, Integer requestedParallelism) {
    var context = turboContext(access);
    var entries = turbo.assignments(context, group, role, jobs);
    int parallelism = requestedParallelism == null ? context.concurrency() : requestedParallelism;
    var row = access.verifiedRun();
    String details = entries.stream().map(a -> a.key() + " · " + Path.of(a.repo().worktree()).getFileName()
        + " at " + a.assignedSha() + (a.sourceJobId() == null ? "" : " · checkpoint of " + a.sourceJobId()) + "\n" + a.title()
        + "\n" + a.instruction()).collect(Collectors.joining("\n\n"));
    if (Mode.ASK == Mode.of(row.getMode()) && details.length() > 12000)
      throw ProblemException.unprocessable("TurboCode", "Split this batch so every assignment fits in the approval.", "/jobs");
    allowAgent(access, row, "Delegate " + entries.size() + " " + role + " assignments in " + group + " (up to "
        + Math.min(entries.size(), Math.min(parallelism, context.concurrency())) + " in parallel)",
        details, "implement".equals(role) ? "Allow these workers to edit and check their assigned code"
            : "Allow these workers to inspect their assigned code and run focused checks", false);
    context.checkOwner().run();
    var selected = turboModels.computeIfAbsent(context.run(), unused -> prepareWorkers(row));
    synchronized (context.run()) {
      try {
        turboContext(access);
        return turbo.delegate(context, selected, entries, parallelism);
      } finally {
        if (active.get(context.id()) != context.run()) turboModels.remove(context.run());
      }
    }
  }

  private TurboWorker.Prepared prepareWorkers(DevelopmentRunEntity row) {
    var spec = AgentCatalog.find(row.getAgent()).orElseThrow();
    var account = runAccount(spec, row.getAccountId());
    var program = programs.find(spec);
    if (!runnable(program)) throw notInstalled(spec);
    try {
      return turboWorker.prepare(new TurboWorker.Parent(spec,
          AgentCatalog.launch(spec, program.program(), accounts.folderFor(account.id()), System.getenv()),
          runDir(privateFolderId(row.getId(), row.getAgentGeneration()))));
    } catch (IOException | SessionException e) {
      throw ProblemException.conflict("TurboCode worker model", shown(e.getMessage()));
    }
  }

  public ObjectNode microAgentResults(RunTickets.Access access, String jobId, String group, boolean wait) {
    var context = turboContext(access);
    return turbo.results(context, jobId, group, wait);
  }

  public ObjectNode processMicroAgent(RunTickets.Access access, String id, long revision, String head, String disposition) {
    var context = turboContext(access);
    synchronized (context.run()) {
      return turbo.processed(context, id, revision, head, disposition);
    }
  }

  /** A coordinator that finished its turn while workers were still busy gets their results on a fresh turn. */
  private void wakeTurbo(ActiveRun run) {
    synchronized (run) {
      if (coreStopping || active.get(run.id()) != run || run.ending()) {
        turboReturns.remove(run);
        return;
      }
      if (!ActiveRun.IDLE.equals(run.state()) || !turboReturns.remove(run)) return;
      if (!turbo.outstanding(run.id(), run.items().generation())) return;
      send(run, List.of(ActiveRun.Queued.fromGateRook(run.nextId("user"),
          "TurboCode worker results are ready. Read microagent_results, dispatch any remaining verification and review "
              + "assignments, integrate accepted checkpoints and run the combined checks in your task checkout.",
          clock.instant(), run.items().seq())));
    }
  }

  public boolean updatePlan(RunTickets.Access access, JsonNode steps) {
    ActiveRun run = access.activeRun();
    synchronized (run) {
      DevelopmentRunEntity row = access.verifiedRun();
      requireRecipient(run, row, run.items().generation());
      if (!ActiveRun.WORKING.equals(run.state())) {
        throw ProblemException.conflict("Turn ended", "Update the plan during the current turn.");
      }
      List<RunItem.Plan.Step> plan = new ArrayList<>();
      for (JsonNode step : steps) {
        plan.add(new RunItem.Plan.Step(mask(step.get("text").asString()).text(), step.get("status").asString()));
      }
      run.item(new RunItem.Plan("task-plan", plan));
      run.items().flush();
      announce(run);
      return true;
    }
  }

  /** What a ticket can be ready for when its agent offers next steps ({@code suggest_next_steps}). */
  public static final List<String> NEXT_STAGES = List.of("test", "review", "stage", "prod", "done");
  /** The most next steps an agent offers at once. */
  public static final int MAX_NEXT_STEPS = 4;
  public static final int MAX_NEXT_LABEL = 120;
  public static final int MAX_NEXT_DESCRIPTION = 300;
  public static final int MAX_NEXT_QUESTION = 200;
  /** White space and control characters of any script: a step's text keeps to one line. */
  private static final Pattern ONE_LINE = Pattern.compile("[\\s\\p{Cntrl}]+", Pattern.UNICODE_CHARACTER_CLASS);

  /** A next step an agent offers the person: its label is the message their click sends, the description says more. */
  public record NextStep(String label, String description) {}

  /**
   * Records the next steps the run's agent offers at a new stage of its ticket ({@code suggest_next_steps}), during
   * its turn, for its current generation: the task chat shows them under the agent's last message once the turn
   * ends, and a click sends a step's label as the person's message. Texts keep to one line and are masked; steps are
   * distinct by their label.
   */
  public boolean suggestNextSteps(RunTickets.Access access, String stage, String question, List<NextStep> steps) {
    if (!NEXT_STAGES.contains(stage)) {
      throw ProblemException.unprocessable("Next steps", "A stage is test, review, stage, prod or done.", "/stage");
    }
    if (steps == null || steps.isEmpty() || steps.size() > MAX_NEXT_STEPS) {
      throw ProblemException.unprocessable("Next steps", "Offer one to " + MAX_NEXT_STEPS + " next steps.",
          "/actions");
    }
    String title = question == null ? null : oneLine(question, MAX_NEXT_QUESTION, "/question");
    ArrayNode actions = JsonNodeFactory.instance.arrayNode();
    Set<String> labels = new HashSet<>();
    for (NextStep step : steps) {
      String label = oneLine(step.label(), MAX_NEXT_LABEL, "/actions");
      if (label == null || !labels.add(label.toLowerCase(Locale.ROOT))) {
        throw ProblemException.unprocessable("Next steps", "Give each next step a label of its own.", "/actions");
      }
      ObjectNode action = actions.addObject().put("label", label);
      String detail = oneLine(step.description(), MAX_NEXT_DESCRIPTION, "/actions");
      if (detail != null) {
        action.put("detail", detail);
      }
    }
    ActiveRun run = access.activeRun();
    synchronized (run) {
      DevelopmentRunEntity row = access.verifiedRun();
      long generation = run.items().generation();
      requireRecipient(run, row, generation);
      if (!ActiveRun.WORKING.equals(run.state())) {
        throw ProblemException.conflict("Turn ended", "Offer next steps during the current turn.");
      }
      ObjectNode fields = JsonNodeFactory.instance.objectNode().put("stage", stage).put("agentGeneration", generation);
      if (title != null) {
        fields.put("title", title);
      }
      fields.set("actions", actions);
      run.items().put(run.nextId("next-steps"), "next-steps", fields, true);
      run.items().flush();
      announce(run);
      return true;
    }
  }

  /** {@code text} on one line, without invisible characters, and masked; {@code null} when nothing is left. */
  private String oneLine(String text, int max, String pointer) {
    if (text == null) {
      return null;
    }
    String plain = ONE_LINE.matcher(InvisibleText.strip(text)).replaceAll(" ").strip();
    if (plain.isEmpty()) {
      return null;
    }
    if (plain.length() > max) {
      throw ProblemException.unprocessable("Next steps", "Keep this text to " + max + " characters.", pointer);
    }
    return mask(plain).text();
  }

  /** The workflow notes of {@code repositories}, masked again with the secrets GateRook knows now. */
  private List<RepositoryWorkflow> notesOf(List<RunRepository> repositories) {
    if (workflowNotes == null) {
      return List.of();
    }
    return repositories.stream().map(r -> RepositoryWorkflow.of(r, workflowNotes.of(r.id()).stream()
        .map(n -> new WorkflowNote(n.kind(), mask(n.text()).text(), n.author(), n.agent(), n.issueKey(), n.runId(),
            n.updatedAt())).toList())).toList();
  }

  /**
   * The authenticated run's conversation as GateRook recorded it for its current agent ({@code read_conversation}): only
   * the dialogue signed for this agent generation and the summary saved for it, masked again. An agent never reads
   * what an earlier agent or account of the run said, beyond the summary the person approved when switching to it.
   */
  public RunConversation.Page conversation(RunTickets.Access access, String query, Long before) {
    ActiveRun run = access.activeRun();
    DevelopmentRunEntity row;
    long generation;
    synchronized (run) {
      row = access.verifiedRun();
      generation = run.items().generation();
      requireRecipient(run, row, generation);
    }
    RunRows.Memory memory = rows.memory(row);
    return RunConversation.read((under, limit) -> rows.signedDialogueBefore(row.getId(), generation,
        RunConversation.KINDS, memory.start(), under, limit), query, before, memory.text(), s -> mask(s).text());
  }

  /**
   * The person's next message, with pasted screenshots and chosen files and folders ({@code agent-file} and
   * {@code agent-folder} grants). An idle agent takes it at once. A working agent can take it during the turn or
   * after the turn ends; a {@code later} message waits for the end. Up to ten messages wait. Files are copied into
   * the run's private folder (pictures go to the agent as pictures). Folders are read-only for the run. A
   * conversation whose agent finished reopens on a message. Other resumable states require the person's request to
   * restart the agent.
   */
  public Sent message(String id, String text, List<MessageAttachment> attachments, long agentGeneration,
      boolean onlyAfterSwitch, boolean resumeIfNeeded, boolean later) {
    DevelopmentRunEntity seen = verified(id);

    Masker.MaskedText masked = mask(text(text, MAX_MESSAGE, "/text"));
    MessageDraft draft = new MessageDraft(masked.text(), chosen(attachments, List.of()), later);
    boolean queued;
    synchronized (lock(id)) {
      queued = deliverMessage(seen, draft, agentGeneration, onlyAfterSwitch, resumeIfNeeded);
    }
    return new Sent(get(id), masked.outcome().fields(), List.of(), queued);
  }

  private boolean deliverMessage(DevelopmentRunEntity seen, MessageDraft draft, long agentGeneration,
      boolean onlyAfterSwitch, boolean resumeIfNeeded) {
    String id = seen.getId();
    ActiveRun run = active.get(id);
    if (run != null) {
      synchronized (run) {
        if (active.get(id) == run && !run.madeRoom()) {
          return acceptMessage(run, draft, agentGeneration, onlyAfterSwitch);
        }
        // The process exited between the lookup and taking its monitor, or it ends to make room for another run.
      }
      // That conversation is ready once its program has closed, and this message reopens it.
      if (run.madeRoom()) run.awaitReleased(ROOM_MADE);
    }
    DevelopmentRunEntity row = verified(id);
    if (row.getAgentGeneration() != agentGeneration) throw recipientChanged();
    // A normal exit can race a send from a live conversation. Other endings require an explicit
    // restart request and must still match the state observed when accepting that request.
    boolean canResume = ActiveRun.READY.equals(row.getState())
        || resumeIfNeeded && row.getState().equals(seen.getState()) && RESUMABLE.contains(row.getState());
    if (onlyAfterSwitch || !canResume) {
      throw ProblemException.conflict("Run not active", "Review the run before sending another message.");
    }
    restart(id, null, draft);
    return true;
  }

  /** Called while holding the run monitor, after any restart and before a concurrent send or switch. */
  private boolean acceptMessage(ActiveRun run, MessageDraft draft, long agentGeneration,
      boolean onlyAfterSwitch) {
    DevelopmentRunEntity row = verified(run.id());
    requireRecipient(run, row, agentGeneration);
    boolean queued = !ActiveRun.IDLE.equals(sendable(run));
    if (onlyAfterSwitch && (queued || !row.needsContext() || run.switchContextClaimed())) {
      throw ProblemException.conflict("Can't continue", "The agent is no longer waiting for its first message.");
    }
    if (queued && run.queue().size() >= ActiveRun.MAX_QUEUED) {
      throw ProblemException.conflict("Too many waiting messages", "At most " + ActiveRun.MAX_QUEUED + " messages "
          + "wait for the agent at once. Send one of them now or remove one.");
    }
    List<Attachment> files = prepare(run.id(), agentGeneration, run.broker(), draft.attachments());
    // Only a turn in progress has an end to wait for.
    ActiveRun.Queued message = new ActiveRun.Queued(run.nextId("user"), draft.text(), files, clock.instant(),
        run.items().seq(), draft.later() && ActiveRun.WORKING.equals(run.state()), false, draft.reviewedBranchAction());
    if (!queued) {
      send(run, List.of(message));
    } else if (!message.later() && run.restartsFor(clock.instant(), restartWindow)) {
      interruptFor(run, message);
    } else {
      run.enqueue(message);
      announce(run);
    }
    return queued;
  }

  /**
   * Sends a waiting message now. A turn in progress that takes the person's messages gets it first, at the agent's
   * next step. Any other turn in progress is interrupted, and its end starts the next one with this message; an agent
   * that waits for the person takes it at once. 404 for a message that no longer waits (sent or removed meanwhile).
   */
  public RunView sendNow(String id, String messageId) {
    ActiveRun run = active(id);
    synchronized (run) {
      requireRecipient(run, verified(id), run.items().generation());
      String state = sendable(run);
      if (ActiveRun.STARTING.equals(state)) {
        throw ProblemException.conflict("Nothing to interrupt", "The agent is starting. Your message will be delivered "
            + "as soon as the agent can accept it.");
      }
      ActiveRun.Queued message = waiting(run, messageId);
      if (ActiveRun.IDLE.equals(state)) {
        send(run, List.of(message));
      } else if (run.promote(message)) {
        announce(run);
      } else {
        interruptFor(run, message);
      }
    }
    return get(id);
  }

  /**
   * Applies the mode the person chose during a turn at once, where the agent would follow it from its next turn: the
   * turn is interrupted, and the next one starts in that mode with a message of the person's that says so. 409 when
   * the agent isn't working on a turn or its turn already runs in the run's mode.
   */
  public RunView applyMode(String id) {
    ActiveRun run = active(id);
    synchronized (run) {
      DevelopmentRunEntity row = verified(id);
      requireRecipient(run, row, run.items().generation());
      AgentSession session = run.session();
      if (!ActiveRun.WORKING.equals(sendable(run)) || session == null || !session.modePending()) {
        throw ProblemException.conflict("Nothing to apply", "The agent already works in this run's mode, or takes "
            + "it with its next turn.");
      }
      interruptFor(run, new ActiveRun.Queued(run.nextId("user"), "This run's mode is now "
          + label(Mode.of(row.getMode())) + ". Continue from where you stopped.", List.of(), clock.instant(),
          run.items().seq()));
    }
    return get(id);
  }

  /** Interrupts the turn in progress; {@code message} starts the next one. Under the run's lock. */
  private void interruptFor(ActiveRun run, ActiveRun.Queued message) {
    run.sendNow(message);
    announce(run);
    // Under the run's lock: the turn in progress can't end and the message's own turn start before the interrupt.
    synchronized (run) {
      if (browser != null) browser.releasePersonalControls(run);
      run.revokeWorkerGrants();
      turbo.cancel(run);
      turboReturns.remove(run);
    }
    run.endWaits("The person interrupted the turn.");
    run.session().cancel();
  }

  /** Takes a waiting message back: it is never sent. 404 for one that no longer waits. */
  public RunView unqueue(String id, String messageId) {
    ActiveRun run = active(id);
    synchronized (run) {
      requireRecipient(run, verified(id), run.items().generation());
      if (waiting(run, messageId).reviewedBranchAction()) endPublication(run);
      run.steerable();
      announce(run);
    }
    return get(id);
  }

  private String sendable(ActiveRun run) {

    String state = run.state();
    if (run.ending() || !ActiveRun.UNFINISHED.contains(state)) {
      throw ProblemException.conflict("Run not active", "This run is ending. Its conversation stays as it was.");
    }
    return state;
  }

  private static ActiveRun.Queued waiting(ActiveRun run, String messageId) {
    ActiveRun.Queued message = run.unqueue(messageId == null ? "" : messageId);
    if (message == null) {
      throw ProblemException.notFound("No such message", "This message no longer waits: it was sent or removed.");
    }
    return message;
  }

  /**
   * Starts a turn with the person's messages: each joins the conversation, and they go to the agent as one message.
   * Under the run's lock.
   */
  private void send(ActiveRun run, List<ActiveRun.Queued> messages) {
    messages.forEach(m -> run.recordSent(m, false));
    // Persist the turn boundary before the provider can update an existing quota item.
    run.items().flush();
    run.working(clock.instant());
    AgentSession.Prompt sent = ActiveRun.Queued.prompt(messages);
    AgentSession.Prompt prompt = sent;
    Thread.ofVirtual().name("development-run-" + run.id()).start(() -> prompt(run, prompt));
  }

  /** Tells the pages that the run's waiting messages changed; its state stays as it is. */
  private void announce(ActiveRun run) {
    events.changed(run.id(), run.state(), run.waiting(), run.items().seq());
  }

  /** Check under the same monitor the switch uses to retire the prior agent. */
  private void requireRecipient(ActiveRun run, DevelopmentRunEntity row, long generation) {
    if (active.get(run.id()) != run || run.ending() || row.getAgentGeneration() != generation
        || run.items().generation() != generation) {
      throw recipientChanged();
    }
  }

  private static ProblemException recipientChanged() {
    return ProblemException.conflict("Agent changed", "Review the current agent before sending this request.");
  }

  /** The person's answer to the agent's question {@code itemId}. */
  public RunView answer(String id, String itemId, String text) {
    ActiveRun run = active(id);
    run.answer(itemId == null ? "" : itemId, text(text, MAX_ANSWER, "/text"));
    return get(id);
  }

  /** Resolve the current agent's permission request with an offered option and a masked note. */
  public RunView permission(String id, String itemId, String optionId, String message) {
    ActiveRun run = active(id);
    String note = message == null ? null : mask(text(message, MAX_ANSWER, "/message")).text();
    run.broker().answer(itemId == null ? "" : itemId, optionId, note);
    return get(id);
  }

  /**
   * A new mode, model or effort; {@code null} keeps one, a blank model or effort is the agent's default. The agent
   * follows it from its next turn; GateRook's own decisions on its requests follow the new mode at once. A run
   * waiting to resume can store the model and effort for its next launch.
   */
  public RunView configure(String id, String modeId, String model, String effort, Boolean ultraMode, Boolean fastMode,
      String confirm, long agentGeneration) {
    ActiveRun run = active.get(id == null ? "" : id);
    if (run == null || run.ending()) {
      DevelopmentRunEntity seen = verified(id);
      synchronized (lock(seen.getId())) {
        // A message, agent switch or explicit resume may have opened a session in the meantime.
        run = active.get(id);
        if (run == null || run.ending()) {
          return configureForResume(id, modeId, model, effort, ultraMode, fastMode, agentGeneration);
        }
      }
    }
    Mode was;
    Mode mode;
    RuntimeException failure = null;
    synchronized (run) {
      DevelopmentRunEntity row = verified(id);
      requireRecipient(run, row, agentGeneration);
      was = Mode.of(row.getMode());
      mode = modeId == null ? was : mode(modeId);
      String nextModel = model == null ? row.getModel() : model(model);
      String nextEffort = effort == null ? row.getEffort() : effort(effort);
      checkProviderSettings(row.getAgent(), ultraMode, fastMode);
      Boolean nextUltra = ultraMode == null ? row.getUltraMode() : ultraMode;
      Boolean nextFast = fastMode == null ? row.getFastMode() : fastMode;
      if (mode == Mode.BYPASS && was != Mode.BYPASS && !CONFIRM_BYPASS.equals(confirm)) {
        throw ProblemException.unprocessable("Confirm Bypass permissions", "Bypass permissions lets the agent act "
            + "without asking, outside its worktree too. Confirm it to switch.", "/confirm");
      }
      AgentSession session = run.session();
      if (session == null) {
        throw ProblemException.conflict("Can't change now", "This agent can't take that change now.");
      }
      var previous = settings(row, was);
      boolean wider = mode.compareTo(was) > 0;
      // An already-dispatched turn can read the provider's settings without this monitor.
      // Commit a wider grant before exposing it there. A failed write leaves the old session intact.
      if (wider) rows.update(id, r -> r.setMode(mode.id()));
      if (mode.compareTo(was) < 0) run.broker().mode(mode);
      try {
        if (!session.configure(new AgentSession.Settings(mode, nextModel, nextEffort, nextUltra, nextFast))) {
          throw ProblemException.conflict("Can't change now", "This agent can't take that change now.");
        }
        if (!wider || model != null || effort != null || ultraMode != null || fastMode != null) {
          rows.update(id, r -> {
            if (model != null || effort != null) accounts.rememberSelection(r.getAccountId(), nextModel, nextEffort);
            r.setMode(mode.id());
            r.setModel(nextModel);
            r.setEffort(nextEffort);
            r.setUltraMode(nextUltra);
            r.setFastMode(nextFast);
          });
        }
        if (mode != was) {
          if (browser != null) browser.releasePersonalControls(run);
          run.revokeWorkerGrants();
          turbo.cancel(run);
          turboReturns.remove(run);
        }
        run.broker().mode(mode);
      } catch (RuntimeException e) {
        // Never restore wider permissions after a downgrade, or keep a dispatched turn that
        // might have captured a wider mode before a failed configuration completed.
        if (mode != was) run.end(ActiveRun.STOPPED);
        boolean restored = false;
        try {
          if (mode == was) restored = session.configure(previous);
          else rows.update(id, r -> r.setMode(wider ? was.id() : mode.id()));
        } catch (RuntimeException rollback) {
          if (rollback != e) e.addSuppressed(rollback);
        }
        if (restored) throw e;
        if (mode == was) run.end(ActiveRun.STOPPED);
        failure = e;
      }
    }
    if (failure != null) {
      // The provider's exit callback needs the run monitor.
      try {
        closeEndedRun(run, ActiveRun.STOPPED);
      } catch (RuntimeException cleanup) {
        if (cleanup != failure) failure.addSuppressed(cleanup);
      }
      throw failure;
    }
    if (mode != was) {
      runMode.remember(mode);
      run.items().put(run.nextId("notice"), "notice", JsonNodeFactory.instance.objectNode().put("level", "info")
          .put("text", "Mode: " + label(mode) + ". GateRook decides the agent's requests this way from now on; "
              + "the agent follows it from its next turn.")
          .put("apply", true), true);
      run.items().flush();
      synchronized (run) {
        // The pages read the run again: whether its turn still runs in the earlier mode.
        if (active.get(id) == run) announce(run);
      }
    }
    return get(id);
  }

  /** Shares the lifecycle lock with restart so the next agent sees every accepted choice. */
  private RunView configureForResume(String id, String modeId, String model, String effort, Boolean ultraMode,
      Boolean fastMode, long agentGeneration) {
    DevelopmentRunEntity saved = rows.update(id, row -> {
      if (row.getAgentGeneration() != agentGeneration) throw recipientChanged();
      boolean hasSettings = model != null || effort != null || ultraMode != null || fastMode != null;
      if (!RESUMABLE.contains(row.getState()) || modeId != null || !hasSettings) {
        throw ProblemException.conflict("Run not active", "Only a resumable run can accept model or effort settings "
            + "while its agent is stopped.");
      }
      checkProviderSettings(row.getAgent(), ultraMode, fastMode);
      if (ultraMode != null) row.setUltraMode(ultraMode);
      if (fastMode != null) row.setFastMode(fastMode);
      if (effort != null) row.setEffort(effort(effort));
      if (model != null) row.setModel(model(model));
      if (model != null || effort != null) {
        accounts.rememberSelection(row.getAccountId(), row.getModel(), row.getEffort());
      }
    });
    events.changed(id, saved.getState(), saved.getWaiting(), saved.getLastSeq());
    return view(saved);
  }

  /** Stops the agent's turn in progress; the run goes on with the person's next message. */
  public RunView interrupt(String id) {
    ActiveRun run = active(id);
    if (!ActiveRun.WORKING.equals(run.state())) {
      throw ProblemException.conflict("Nothing to interrupt", "The agent isn't working on a turn now.");
    }
    synchronized (run) {
      if (browser != null) browser.releasePersonalControls(run);
      run.revokeWorkerGrants();
      turbo.cancel(run);
      turboReturns.remove(run);
    }
    run.endWaits("The person interrupted the turn.");
    run.session().cancel();
    return get(id);
  }

  /**
   * Stops one of the agent's subagents, the run item of its call; the agent goes on. 409 when the agent can't stop it
   * (it can't stop subagents, the subagent ended, or the run isn't active).
   */
  public RunView stopSubagent(String id, String itemId) {
    ActiveRun run = active(id);
    AgentSession session = run.session();
    if (run.ending() || ActiveRun.STARTING.equals(run.state()) || !ActiveRun.UNFINISHED.contains(run.state())
        || session == null) {
      throw ProblemException.conflict("Nothing to stop", "The agent isn't running now.");
    }
    try {
      session.stopSubagent(raw -> run.items().agentId(raw).equals(itemId));
    } catch (SessionException e) {
      throw ProblemException.conflict("Can't stop the subagent", shown(e.getMessage()));
    }
    return get(id);
  }



  private void checkWorkersProcessed(DevelopmentRunEntity row) {
    if (row.getTurboConcurrency() != null && turbo.outstanding(row.getId(), row.getAgentGeneration())) {
      throw ProblemException.conflict("TurboCode worktrees still in use",
          "The current coordinator needs to process its worker results before switching agents.");
    }
  }

  private static String agentName(String agentId) {
    return AgentCatalog.find(agentId).map(AgentSpec::name).orElse(agentId);
  }

  // ── Stop, resume, discard ───────────────────────────────────────────────────────────────────────────────────

  /** Stops the run: the agent's program ends and its tokens are revoked; the worktree and the conversation stay. */
  public RunView stop(String id) {
    rows.get(id);
    synchronized (lock(id)) {
      return stopLocked(id);
    }
  }

  private RunView stopLocked(String id) {
    ActiveRun run = active.get(id == null ? "" : id);
    if (run == null) {
      DevelopmentRunEntity row = rows.get(id);
      if (!ActiveRun.UNFINISHED.contains(row.getState())) {
        throw ProblemException.conflict("Already ended", "This run has ended already.");
      }
      rows.update(id, r -> {
        r.setState(ActiveRun.STOPPED);
        r.setWaiting(null);
        r.setEndedAt(clock.instant());
      });
      revoke(row, "The run was stopped.");
      return get(id);
    }
    stopActive(run);
    return get(id);
  }

  public RunView resume(String id) {
    synchronized (lock(id)) {
      restart(id, null, null);
      return get(id);
    }
  }

  public record SwitchContext(String text, String digest) {}

  public SwitchContext switchContext(String id) {
    rows.get(id);
    synchronized (lock(id)) {
      return switchContext(verified(id));
    }
  }

  private SwitchContext switchContext(DevelopmentRunEntity row) {
    RunRows.Memory memory = rows.memory(row);
    RunHandoffSummary history = new RunHandoffSummary(s -> mask(s).text());
    rows.readHistory(row.getId(), row.getAgentGeneration(), RunHandoffSummary.KINDS, memory, history::accept);
    // Later generations can share only their own history and the summary approved for them.
    List<String> selected = row.getAgentGeneration() == 0 ? connectedSelectedSkills(row.getId()) : List.of();
    String text = mask(summaryWithSkills(selected, memory.text(), history.text())).text();
    String digest = CanonicalJson.sha256Hex(JSON.createArrayNode().add("switch-context-v1")
        .add(row.getId()).add(row.getAgentGeneration()).add(row.getVersion()).add(text));
    return new SwitchContext(text, digest);
  }

  /** Whether the agent opened the conversation it was asked to reopen. */
  private static boolean sameConversation(String opened, String earlier) {
    return opened != null && opened.equals(earlier);
  }

  /**
   * The first ordinary prompt of a new conversation that takes the place of one its agent couldn't reopen: the task's
   * context, the summary of the earlier conversation read when it opened, and the person's message. A slash command
   * goes as it is.
   */
  private AgentSession.Prompt newConversation(ActiveRun run, DevelopmentRunEntity row, AgentSession.Prompt prompt) {
    if (FirstMessage.slashCommand(prompt)) return prompt;
    if (row.getTurboConcurrency() != null) prompt = new AgentSession.Prompt(TurboCode.GUIDANCE + "\n" + prompt.text(),
        prompt.attachments(), prompt.itemId(), prompt.reviewedBranchAction());
    List<RunRepository> repositories = repositories(row);
    return FirstMessage.newConversation(row.getIssueKey(), repositories, run.broker().paths().scratch(),
        FirstMessage.workflowNotes(notesOf(repositories)), run.conversationSummary(), run.turnCutShort(), prompt);
  }

  /**
   * The summary of a run's conversation for a new conversation of the same agent and account: the summary saved for
   * this agent generation, the dialogue signed for it since, and the skills selected at the start. Unlike the switch
   * preview it holds nothing unsigned, since it goes to the agent without the person's review.
   */
  private String conversationSummary(DevelopmentRunEntity row) {
    RunRows.Memory memory = rows.memory(row);
    RunHandoffSummary history = new RunHandoffSummary(s -> mask(s).text());
    rows.readSignedHistory(row.getId(), row.getAgentGeneration(), RunHandoffSummary.KINDS, memory, history::accept);
    List<String> selected = row.getAgentGeneration() == 0 ? connectedSelectedSkills(row.getId()) : List.of();
    return mask(summaryWithSkills(selected, memory.text(), history.text())).text();
  }

  private List<String> connectedSelectedSkills(String id) {
    List<String> selected = rows.initialSkills(id);
    if (selected.isEmpty()) return List.of();
    Set<String> connected = skills.snapshot().catalog().stream().map(TaskSkills.Skill::id).collect(Collectors.toSet());
    return selected.stream().filter(connected::contains).toList();
  }

  static String summaryWithSkills(List<String> ids, String memory, String tail) {
    int limit = RunContextCompressor.MAX_MEMORY_CHARS;
    if (ids.isEmpty()) return summaryWithTail(memory, tail, limit);
    StringBuilder header = new StringBuilder("Selected task skills (read with get_skill)");
    for (int i = 0; i < ids.size(); i++) {
      String id = ids.get(i);
      if (header.length() + 2 + id.length() > limit / 2) {
        header.append(" (").append(ids.size() - i).append(" more)");
        break;
      }
      header.append(i == 0 ? "\n" : ", ").append(id);
    }
    String history = summaryWithTail(memory, tail, limit - header.length() - 2);
    return history.isEmpty() ? header.toString() : header + "\n\n" + history;
  }

  private static String summaryWithTail(String memory, String tail, int max) {
    if (memory.isEmpty()) return cut(tail, max);
    if (tail.isEmpty()) return cut(memory, max);
    String boundary = "\n\nConversation excerpts\n";
    int room = max - boundary.length();
    int tailRoom = Math.min(tail.length(), Math.max(room / 2, room - memory.length()));
    return cut(memory, room - tailRoom) + boundary + cut(tail, tailRoom);
  }

  /** A bounded snapshot for the maintenance worker. Positions are change sequences, including edits to older items. */
  public record ContextWork(String id, String agent, String accountId, long generation, String model,
      long afterPosition, long throughPosition, String memory, List<String> chunks) {
    public ContextWork { chunks = List.copyOf(chunks); }
  }

  public ContextWork contextWork(String id) {
    DevelopmentRunEntity owner;
    RunRows.Memory memory;
    synchronized (lock(id)) {
      owner = verified(id);
      if (!ToolFreeAgent.supports(owner.getAgent()) || !ActiveRun.UNFINISHED.contains(owner.getState())) return null;
      memory = rows.memory(owner);
    }
    long generation = owner.getAgentGeneration();
    long threshold = ConversationSummaryInput.TOKEN_THRESHOLD;
    // JSON bytes bound the token estimate from above. Avoid parsing or masking a short conversation on every turn.
    if (rows.contextBytes(id, generation, memory.covered()) < threshold) return null;
    List<String> chunks = new ArrayList<>();
    ConversationSummaryInput input = new ConversationSummaryInput(s -> mask(s).text(), chunks::add);
    long through = rows.readSource(id, generation, memory, item -> {
      input.accept(item.getKind(), item.getPayload());
      return input.estimatedTokens() < threshold;
    });
    if (input.estimatedTokens() < threshold) return null;
    input.finish();
    return new ContextWork(id, owner.getAgent(), owner.getAccountId(), generation, owner.getModel(),
        memory.covered(), through, mask(memory.text()).text(), chunks);
  }

  public boolean contextWorkCurrent(ContextWork work) {
    DevelopmentRunEntity owner = verified(work.id());
    return sameContextOwner(owner, work) && rows.memory(owner).covered() == work.afterPosition();
  }

  void recordContextUsage(ContextWork work, String sampleId, RunItem.ModelUsage usage) {
    tryRecordUsage(work.id(), () -> {
      synchronized (lock(work.id())) {
        if (contextWorkCurrent(work)) {
          usageLedger.record(work.id(), work.generation(), work.agent(), "memory",
              sampleId + "/" + Objects.toString(usage.model(), ""), usage, false, false);
        }
      }
    });
  }

  /** A missing measurement does not interrupt the CLI or repeat a paid summary request. */
  private static void tryRecordUsage(String runId, Runnable write) {
    try {
      write.run();
    } catch (DataAccessException | TransactionException | ProblemException e) {
      LOG.warn("Development run {}: could not record model usage ({})", runId, e.getClass().getSimpleName());
    }
  }

  public boolean saveContext(ContextWork work, String summary) {
    if (summary == null || summary.isBlank() || summary.length() > RunContextCompressor.MAX_MEMORY_CHARS) return false;
    String text = mask(summary).text();
    if (text.length() > RunContextCompressor.MAX_MEMORY_CHARS) return false;
    synchronized (lock(work.id())) {
      ActiveRun live = active.get(work.id());
      if (live != null && live.ending()) return false;
      return rows.advanceMemory(work.id(), owner -> sameContextOwner(owner, work), work.afterPosition(),
          work.throughPosition(), text);
    }
  }

  private static boolean sameContextOwner(DevelopmentRunEntity row, ContextWork work) {
    return ActiveRun.UNFINISHED.contains(row.getState()) && row.getAgentGeneration() == work.generation()
        && Objects.equals(row.getAgent(), work.agent()) && Objects.equals(row.getAccountId(), work.accountId())
        && Objects.equals(row.getModel(), work.model());
  }

  private String reviewedContext(DevelopmentRunEntity row, AgentChange change) {
    if (change == null || change.contextDigest() == null) return null;
    SwitchContext current = switchContext(row);
    if (current.text().isEmpty() || !current.digest().equals(change.contextDigest())) {
      throw ProblemException.conflict("Conversation changed", "Review the current conversation summary before "
          + "sharing it with the new agent.");
    }
    return current.text();
  }

  private record AgentChange(String agent, String accountId, String fromAgent, String fromAccountId, long version,
      String contextDigest, boolean interruptActiveTurn) {
    void check(DevelopmentRunEntity row) {
      if (version != row.getVersion() || !fromAgent.equals(row.getAgent())
          || !Objects.equals(fromAccountId, row.getAccountId())) {
        throw ProblemException.conflict("Run changed", "Review the current run before switching agents.");
      }
      if (agent.equals(fromAgent) && accountId.equals(fromAccountId)) {
        throw ProblemException.unprocessable("Agent", "Choose a different agent or account.", "/agent");
      }
    }

    void checkLive(ActiveRun run) {
      String state = run.state();
      if (run.ending() || !(ActiveRun.IDLE.equals(state) || interruptActiveTurn && ActiveRun.WORKING.equals(state))) {
        throw ProblemException.conflict("Agent working", "Wait for the current turn to finish or interrupt it first.");
      }
    }
  }

  public RunView switchAgent(String id, String agent, String accountId, String fromAgent, String fromAccountId,
      long version, String contextDigest, boolean interruptActiveTurn) {
    if (contextDigest != null && !contextDigest.matches("[0-9a-f]{64}")) {
      throw ProblemException.unprocessable("Conversation summary", "Use the digest of the reviewed summary.",
          "/contextDigest");
    }
    restart(id, new AgentChange(agent, accountId, fromAgent, fromAccountId, version, contextDigest, interruptActiveTurn),
        null);
    return get(id);
  }

  private void restart(String id, AgentChange change, MessageDraft first) {
    restart(id, change, first, null);
  }

  private void restart(String id, AgentChange change, MessageDraft first, Runnable onAdopted) {
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      ActiveRun previous = active.get(id);
      if (change != null) {
        if (row.getTurboConcurrency() != null) {
          TurboCode.requireProvider(change.agent());
          checkWorkersProcessed(row);
        }
        change.check(row);
      }
      if (previous != null && change == null) {
        throw ProblemException.conflict("Already running", "This run is running already.");
      }
      if (DISCARDED.equals(row.getState())) {
        throw discarded();
      }

      if (previous == null && !RESUMABLE.contains(row.getState())) {
        throw ProblemException.conflict("Can't resume", "This run is still starting.");
      }
      if (previous != null) {
        change.checkLive(previous);
      }
      if (git == null) {
        throw gitMissing();
      }
      AgentSpec agent = change == null ? AgentCatalog.find(row.getAgent()).orElseThrow(() ->
          ProblemException.conflict("Agent", "GateRook no longer knows this run's agent."))
          : AgentCatalog.find(change.agent()).orElseThrow(() ->
              ProblemException.unprocessable("Agent", "Choose a known coding agent.", "/agent"));
      AgentDetector.Detection found = programs.find(agent);
      if (!runnable(found)) {
        throw notInstalled(agent);
      }
      AgentAccounts.Account account = change == null ? runAccount(agent, row.getAccountId())
          : account(agent, change.accountId(), true);
      Mode mode = Mode.of(row.getMode());
      Path worktree;
      List<Path> roots = RunWorkspace.roots(repositories(row));
      try {
        worktree = checkedWorkspace(row);
      } catch (GitException e) {
        throw ProblemException.conflict("Worktree", shown(e.getMessage()));
      }
      Set<String> available = new HashSet<>();
      endpointChoices().forEach(e -> available.add(e.slug()));
      List<String> wanted = strings(row.getEndpoints());
      List<String> slugs = wanted.stream().filter(available::contains).toList();
      Path scratch = scratch(id);
      PermissionBroker broker = new PermissionBroker(mode, new PathPolicy(worktree, List.of(), roots, scratch));
      String slot = change == null ? id : "switch:" + id;
      reserve(slot, account, previous == null ? null : id);
      List<Attachment> attachments = List.of();
      RunTokens.Issued issued;
      DevelopmentRunEntity starting;
      Map<String, String> accountEnv;
      try {
        accountEnv = AgentCatalog.launch(agent, found.program(), accounts.folderFor(account.id()),
            System.getenv()).env();
        String context;
        if (previous != null) {
          synchronized (previous) {
            DevelopmentRunEntity reviewed = verified(id);
            checkWorkersProcessed(reviewed);
            change.check(reviewed);
            change.checkLive(previous);
            context = reviewedContext(reviewed, change);
            previous.end(ActiveRun.STOPPED);
          }
          stopActive(previous);
        } else {
          context = reviewedContext(row, change);
        }
        if (first != null) {
          attachments = prepare(id, row.getAgentGeneration(), broker, first.attachments());
        }
        // Verify the old tokens have been retired, including after a failed earlier revocation.
        tokens.revoke(ids(row.getTokenIds()), change == null ? "The run was resumed." : "The user switched agents.");
        issued = tokens.issue(id, Worktrees.slug(row.getIssueKey()), agent.id(), slugs);
        try {
          starting = rows.restart(id, JSON.writeValueAsString(issued.tokenIds()),
              change == null ? null : agent.id(), account.id(), context);
        } catch (RuntimeException e) {
          tokens.revoke(issued.tokenIds(), "The run could not resume.");
          throw e;
        }
      } catch (RuntimeException e) {
        // Only copies from this message live in this temporary directory. Chosen folders stay in place.
        attachments.stream().filter(a -> a.kind() != Attachment.Kind.FOLDER).findFirst()
            .ifPresent(a -> deleteTree(a.path().getParent()));
        release(slot);
        throw e;
      }
      ActiveRun run = new ActiveRun(id, itemWriter(id, starting.getLastSeq(), starting.getAgentGeneration()),
          broker, host());
      // Only GateRook's stop interrupts a run: the same agent hears that its last turn was cut short.
      if (change == null && ActiveRun.INTERRUPTED.equals(row.getState())) run.noteTurnCutShort();
      if (first != null) {
        // The turn that woke the conversation must be waiting before the reopened process can finish or fail.
        run.enqueue(new ActiveRun.Queued(run.nextId("user"), first.text(), attachments, clock.instant(),
            run.items().seq(), false, false, first.reviewedBranchAction()));
      }
      adopt(run, slot, account.id(), issued.tokenIds());
      try {
        if (onAdopted != null) onAdopted.run();
        if (change == null) {
          run.notice(RunItem.Notice.Level.INFO, "The run was resumed: " + agent.name() + " continues its "
              + "conversation.");
        }
        if (slugs.size() < wanted.size()) {
          run.notice(RunItem.Notice.Level.WARNING, "No longer available, so the agent works without them: "
              + String.join(", ", wanted.stream().filter(s -> !available.contains(s)).toList()) + ".");
        }
        if (scratch == null) {
          run.notice(RunItem.Notice.Level.WARNING, NO_SCRATCH);
        }
        Path runDir;
        try {
          String folderId = privateFolderId(id, starting.getAgentGeneration());
          runDir = runDir(folderId);
          run.broker().paths().attach(attachmentsDir(folderId));
        } catch (IOException e) {
          fail(run, "GateRook could not make the run's private folders: " + e.getMessage());
          return;
        }
        AgentSession session = factories.get(agent.protocol()).create(new AgentSession.Spec(id, agent,
            found.program(), worktree, runDir, accountEnv, settings(starting, mode),
            servers(run, issued.endpoints(), starting.getTurboConcurrency() != null), run.broker().paths().readOnly(),
            starting.getSessionId(), roots, scratch), run);
        run.session(session);
        run.items().flush();
        boolean switched = change != null;
        Thread.ofVirtual().name("development-run-" + id).start(() -> reopen(run, switched));
      } catch (RuntimeException e) {
        // The run gives its place and its tokens back rather than stay starting.
        fail(run, "GateRook could not start the agent again (" + e.getClass().getSimpleName() + ").");
      }
    }
  }

  /**
   * Brings into a run that isn't running what was said meanwhile in its agent's conversation in another app, such as
   * Codex in Cursor or VS Code: the agent's program reads the conversation without taking it over, then ends. It
   * reads in the background, once at a time per run, and the page hears of the new items as of any change. A run that
   * is running, has no conversation yet or whose agent GateRook can't read this way stays as it is.
   */
  public void catchUp(String id) {
    if (!readable(verified(id)) || !catchingUp.add(id)) {
      return;
    }
    Thread.ofVirtual().name("development-catch-up-" + id).start(() -> {
      try {
        synchronized (lock(id)) {
          catchUpNow(id);
        }
      } finally {
        catchingUp.remove(id);
      }
    });
  }

  private boolean readable(DevelopmentRunEntity row) {
    return !active.containsKey(row.getId()) && RESUMABLE.contains(row.getState()) && row.getSessionId() != null
        && AgentCatalog.find(row.getAgent()).filter(a -> CATCH_UP_PROTOCOL.equals(a.protocol())).isPresent();
  }

  private void catchUpNow(String id) {
    try {
      DevelopmentRunEntity row = rows.get(id);
      if (!verified(row) || !readable(row)) {
        return;
      }
      AgentSpec agent = AgentCatalog.find(row.getAgent()).orElseThrow();
      AgentDetector.Detection found = programs.find(agent);
      if (!runnable(found)) {
        return;
      }
      AgentAccounts.Account account = runAccount(agent, row.getAccountId());
      Map<String, String> accountEnv = AgentCatalog.launch(agent, found.program(), accounts.folderFor(account.id()),
          System.getenv()).env();
      // The program works in the run's private folder: it reads no project settings, and the worktree may be gone.
      Path dir = runDir(privateFolderId(id, row.getAgentGeneration()));
      ItemWriter written = itemWriter(id, rows.maxSeq(id), row.getAgentGeneration());
      try (AgentSession reader = factories.get(agent.protocol()).create(new AgentSession.Spec(id, agent,
          found.program(), dir, dir, accountEnv, settings(row, Mode.of(row.getMode())), List.of(), List.of(), row.getSessionId()), new Reader(written))) {
        reader.catchUp();
      }
      if (written.flush()) {
        long seq = written.seq();
        DevelopmentRunEntity done = rows.update(id, r -> r.setLastSeq(seq));
        events.changed(id, done.getState(), null, seq);
      }
    } catch (SessionException | IOException | RuntimeException e) {
      LOG.info("Development run {}: its conversation in another app wasn't read: {}", id,
          mask(String.valueOf(e.getMessage())).text());
    }
  }

  /** What a run that isn't running hears while its conversation is read: items, and nothing it would have to decide. */
  private record Reader(ItemWriter items) implements SessionSink {

    @Override
    public void item(RunItem item) {
      items.write(item);
    }

    @Override
    public boolean known(String itemId) {
      return itemId != null && items.has(itemId);
    }

    @Override
    public void restoreSubagentOutcome(RunItem.ToolCall outcome) {
      items.restoreSubagentOutcome(outcome);
    }

    @Override
    public SessionSink.PermissionDecision permission(SessionSink.PermissionAsk ask) {
      return SessionSink.PermissionDecision.deny(ask.options().stream().filter(o -> o.kind()
          == SessionSink.PermissionOption.Kind.REJECT_ONCE).map(SessionSink.PermissionOption::id).findFirst()
          .orElse(null), "The run isn't running.");
    }

    @Override
    public String question(SessionSink.Question question) {
      return null;
    }

    @Override
    public void turnEnded(SessionSink.TurnEnd end) {}

    @Override
    public void exited(Integer exitCode, List<String> lastLines) {}
  }

  /**
   * Deletes the run's work: its worktree with every change and its branch, after the person typed the branch's name.
   * Only a worktree under the project's {@code .worktrees} whose {@code .git} points at the project is removed. The
   * agent stops, its tokens are revoked, the run's private folders go; the conversation stays.
   */
  public RunView discard(String id, String confirm) {
    rows.get(id);
    synchronized (lock(id)) {
      merges.requireFree(id);
      DevelopmentRunEntity row = verified(id);
      if (DISCARDED.equals(row.getState())) {
        throw discarded();
      }
      if (confirm == null || !confirm.equals(row.getBranch())) {
        throw ProblemException.unprocessable("Confirm the branch", "Type the branch name " + row.getBranch()
            + " to discard the run: its worktree and its branch are deleted with every change.", "/confirm");
      }
      if (git == null) {
        throw gitMissing();
      }
      // A redirected private tree blocks discard before any worktree or branch is removed.
      discardParents();
      ActiveRun run = active.get(id);
      if (run != null) stopActive(run);
      List<RunRepository> all = repositories(row);
      Path workspace = all.size() > 1 ? RunWorkspace.workingDirectory(all) : null;
      Worktrees worktrees = new Worktrees(git);
      try {
        if (row.getTurboConcurrency() != null && turbo.outstanding(id, row.getAgentGeneration())) {
          RunWorkspace.checkLayout(all, Scope.ENTIRE_WORKSPACE);
          for (RunRepository repo : all) RunWorkspace.check(worktrees, repo, workspace, Checkout.RUN_BRANCH);
          turbo.discard(id, row.getAgentGeneration(), all);
        }
        RunWorkspace.remove(worktrees, all, workspace);
      } catch (GitException e) {
        throw ProblemException.conflict("Not discarded", shown(e.getMessage()));
      }
      revoke(row, "The run was discarded.");
      if (browser != null) {
        browser.closeBrowser(id);
      }
      for (Path parent : discardParents()) {
        for (long generation = 0; generation <= row.getAgentGeneration(); generation++) {
          deleteTree(parent.resolve(privateFolderId(id, generation)));
        }
      }
      RunScratch scratches = scratches();
      if (scratches != null) {
        scratches.delete(id);
      }
      long finalSeq = rows.maxSeq(id);
      DevelopmentRunEntity done = rows.update(id, r -> {
        r.setState(DISCARDED);
        r.setWaiting(null);
        r.setLastSeq(Math.max(r.getLastSeq(), finalSeq));
        if (r.getEndedAt() == null) {
          r.setEndedAt(clock.instant());
        }
      });
      events.changed(id, DISCARDED, null, done.getLastSeq());
      diffSnapshots.remove(id);
      events.forget(id);
    }
    return get(id);
  }

  // ── Changes and branch actions ─────────────────────────────────────────────────────────────────────────────────────

  public DiffView diff(String id) {
    DevelopmentRunEntity row = reviewable(id);
    List<Reviewed> checked = reviewed(row, false);
    DiffView result = diff(row, checked);
    rememberDiff(row.getId(), result.treeSha(), checked);
    return result;
  }

  private List<RunDiffSnapshots.Repository> rememberDiff(String runId, String treeSha, List<Reviewed> checked) {
    var repos = checked.stream().map(target -> {
      Changes.Review r = target.changes();
      return new RunDiffSnapshots.Repository(target.repo(), r.baseSha(), r.treeSha(), r.files());
    }).toList();
    diffSnapshots.put(runId, treeSha, repos);
    return repos;
  }

  private DevelopmentRunEntity reviewable(String id) {
    DevelopmentRunEntity row = verified(id);
    if (DISCARDED.equals(row.getState())) {
      throw discarded();
    }
    return row;
  }

  public FileDiffView fileDiff(String id, String path, String treeSha) {
    DevelopmentRunEntity row = reviewable(id);
    List<RunRepository> repos = repositories(row);
    for (int i = 0; i < repos.size(); i++) {
      RunRepository repo = repos.get(i);
      String label = repositoryLabel(repo, repos.size() > 1);
      String prefix = label.isEmpty() ? "" : label + "/";
      if (path.startsWith(prefix)) {
        String name = path.substring(prefix.length());
        if (treeSha != null) {
          RunDiffSnapshots.Repository snapshot = snapshot(row, treeSha, repos).get(i);
          try {
            checkRepository(row, repo, Scope.RECORDED_REPOSITORIES);
            Changes.File selected = Changes.selectedFile(snapshot.files(), name);
            if (selected != null) {
              Changes.Patch patch = changes.patch(Path.of(repo.worktree()), snapshot.base(), snapshot.tree(), selected);
              return fileDiff(file(selected, prefix), patch.text(), patch.truncated());
            }
          } catch (GitException e) {
            throw ProblemException.conflict("Worktree", shown(e.getMessage()));
          }
          break;
        }
        Changes.Review r = review(row, repo, name, Scope.RECORDED_REPOSITORIES);
        if (!r.files().isEmpty()) {
          return fileDiff(file(r.files().getFirst(), prefix), r.diff(), r.truncated());
        }
        break;
      }
    }
    throw ProblemException.notFound("Changed file not found", "This file is absent from the reviewed changes.");
  }

  private FileDiffView fileDiff(ChangedFile file, String diff, boolean truncated) {
    Masker.MaskedText safe = mask(diff);
    return new FileDiffView(file, cut(safe.text(), Changes.MAX_DIFF), truncated || safe.text().length() > Changes.MAX_DIFF,
        safe.outcome().fields());
  }

  private List<RunDiffSnapshots.Repository> snapshot(DevelopmentRunEntity row, String treeSha, List<RunRepository> repos) {
    if (!treeSha.matches("[0-9a-f]{40}|[0-9a-f]{64}")) {
      throw ProblemException.unprocessable("Invalid review", "Use the tree identifier from the changes.", "/treeSha");
    }
    var cached = diffSnapshots.get(row.getId(), treeSha);
    if (cached != null && repos.equals(cached.stream().map(RunDiffSnapshots.Repository::repo).toList())) {
      return cached;
    }
    // An evicted snapshot may still be current. Recreate it only from the verified run's own worktrees.
    var checked = reviewed(row, false);
    if (!localFingerprint(checked, false).equals(treeSha)) {
      throw new ProblemException(ProblemException.Kind.CONFLICT, "Review expired",
          "Refresh the changes to review the current version of this file.", "/treeSha", null);
    }
    return rememberDiff(row.getId(), treeSha, checked);
  }

  private static String repositoryLabel(RunRepository repo, boolean multi) {
    return multi ? Path.of(repo.worktree()).getFileName().toString() : "";
  }

  private DiffView diff(DevelopmentRunEntity row, List<Reviewed> checked) {
    boolean multi = checked.size() > 1;
    List<ChangedFile> files = new ArrayList<>();
    List<RepositoryPatch> repositoryPatches = new ArrayList<>();
    StringBuilder patch = new StringBuilder();
    int insertions = 0, deletions = 0, masked = 0, ahead = 0;
    boolean truncated = false, uncommitted = false;
    for (Reviewed target : checked) {
      Changes.Review r = target.changes();
      String label = repositoryLabel(target.repo(), multi);
      files.addAll(files(r, label));
      Masker.MaskedText safe = mask(r.diff());
      String header = multi && !safe.text().isEmpty() ? "Repository " + label + "\n" : "";
      int headerLength = Math.min(header.length(), Changes.MAX_DIFF - patch.length());
      patch.append(header, 0, headerLength);
      int length = Math.min(safe.text().length(), Changes.MAX_DIFF - patch.length());
      if (multi) {
        repositoryPatches.add(new RepositoryPatch(target.repo().id(), label, patch.length(), length,
            r.insertions(), r.deletions()));
      }
      patch.append(safe.text(), 0, length);
      truncated |= r.truncated() || headerLength < header.length() || length < safe.text().length();
      uncommitted |= r.uncommitted();
      insertions += r.insertions();
      deletions += r.deletions();
      masked += safe.outcome().fields();
      ahead += r.commitsAhead();
    }
    return new DiffView(row.getId(), checked.getFirst().repo().baseSha(), checked.size() == 1 ? checked.getFirst().changes().headSha()
        : publicationHead(checked), localFingerprint(checked, false),
        List.copyOf(files), insertions, deletions, patch.toString(), truncated, masked, uncommitted, ahead,
        List.copyOf(repositoryPatches));
  }

  /** One confirmation covers every worktree, branch and push target in this run. */
  private static String publicationHead(List<Reviewed> checked) {
    return digest(checked.stream().map(t -> List.of(t.repo().id(), t.repo().branch(), t.repo().baseBranch(),
        Objects.toString(t.origin(), ""), Objects.toString(t.pushTarget(), ""), t.changes().headRef(),
        revision(t, true))).toList());
  }

  /** Bind bulk PR destinations in reviewed repository order. Their tips can advance on the same branches. */
  private static String quickPullHead(List<Reviewed> checked, List<String> branches) {
    return digest(List.of(publicationHead(checked), branches));
  }

  /** Binds the reviewed checkout and revision to its local repository, independent of any remote configuration. */
  private static String localFingerprint(List<Reviewed> checked, boolean head) {
    if (!head && checked.size() == 1) return revision(checked.getFirst(), false);
    return digest(checked.stream().map(t -> List.of(t.repo().id(), t.repo().branch(), t.repo().baseBranch(),
        t.repo().worktree(), t.changes().headRef(), revision(t, head))).toList());
  }

  private static String revision(Reviewed target, boolean head) {
    Changes.Review r = target.changes();
    if (head) return r.headSha();
    // An upstream change can produce a different patch for the very same working tree.
    return digest(List.of(r.baseSha(), r.treeSha()));
  }

  static String digest(List<?> identities) {
    return sha256(JSON.writeValueAsBytes(identities));
  }

  private static String sha256(byte[] bytes) {
    return HexFormat.of().formatHex(sha256Digest().digest(bytes));
  }

  private static MessageDigest sha256Digest() {
    try {
      return MessageDigest.getInstance("SHA-256");
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private List<Reviewed> reviewed(DevelopmentRunEntity row, boolean wholeWorkspace) {
    row = refreshLocalBases(row);
    List<RunRepository> repos = repositories(row);
    List<Reviewed> out = new ArrayList<>();
    Scope scope = wholeWorkspace ? Scope.ENTIRE_WORKSPACE : Scope.RECORDED_REPOSITORIES;
    for (RunRepository repo : repos) {
      out.add(reviewed(row, repo, scope));
    }
    return out;
  }

  private Reviewed reviewed(DevelopmentRunEntity row, RunRepository repo, Scope scope) {
    Changes.Review r = review(row, repo, null, scope);
    Path worktree = Path.of(repo.worktree());
    return new Reviewed(repo, r, pushTarget(worktree), new GitRemotes(git).origin(worktree).orElse(null));
  }

  private RunRepository repository(DevelopmentRunEntity row, String key) {
    return repositories(row).stream().filter(repo -> repo.id().equals(key)).findFirst().orElseThrow(RunService::stale);
  }

  private static final Pattern PULL_TREE = Pattern.compile("[0-9a-f]{64}\\.([0-9a-f]{40}|[0-9a-f]{64})");

  /** Carry the original target tip through the agent's commit so the manual form can recheck its ancestry. */
  private static String pullTree(Reviewed t, String branch, String sha) {
    String hash = digest(List.of(t.repo().id(), t.repo().branch(), t.repo().baseBranch(), revision(t, false),
        Objects.toString(t.origin(), ""), Objects.toString(t.pushTarget(), ""), Objects.toString(branch, ""),
        Objects.toString(sha, "")));
    return sha == null ? hash : hash + "." + sha;
  }

  private static BranchTip reviewedPullTarget(Reviewed t, String branch, String tree) {
    Matcher token = PULL_TREE.matcher(tree);
    if (branch == null || !token.matches() || !tree.equals(pullTree(t, branch, token.group(1)))) throw stale();
    return new BranchTip(branch, token.group(1));
  }

  private boolean github(GitRemotes.Remote origin) {
    return origin != null && (origin.host().equals("github.com") || trackers.connections().stream()
        .anyMatch(c -> "github".equals(c.kind()) && "connected".equals(c.state())
            && origin.host().equals(GitRemotes.gitHubHost(c.baseUrl()))));
  }

  private static boolean sameDestination(GitRemotes.Remote origin, String push) {
    return push != null && push.lines().count() == 1 &&
        GitRemotes.parse(push).filter(r -> r.is(origin.host(), origin.owner() + "/" + origin.repo())).isPresent();
  }

  /** A fork can have another open PR with the same branch name. Only a matching origin identifies this task's PR. */
  private PullReview pullReview(Reviewed t, Map<String, String> tips, String problem) {
    String targetBranch = tips.keySet().stream().findFirst().orElse(null);
    String repository = null;
    if (!github(t.origin())) {
      problem = "Use a GitHub origin or connect its GitHub Enterprise Server.";
    } else if (!sameDestination(t.origin(), t.pushTarget())) {
      problem = "Set one push destination matching the GitHub origin.";
    } else {
      repository = t.baseRepository();
      if (!t.hasReviewedDelta()) problem = "No changes to publish.";
      else if (problem == null && targetBranch == null) {
        problem = "Fetch main or master from origin before creating a PR.";
      }
    }
    String tip = targetBranch == null ? null : tips.get(targetBranch);
    return new PullReview(publicationHead(List.of(t)), pullTree(t, targetBranch, tip), repository, targetBranch, problem);
  }

  /** Find only pull requests of the run's own branch. A manual request also needs the published, reviewed tree. */
  public PullStatus repositoryPull(String id, String key, String manualTree) {
    DevelopmentRunEntity row = mergeable(id);
    RunRepository repo = repository(row, key);
    try {
      checkRepository(row, repo, Scope.RECORDED_REPOSITORIES);
      Path tree = Path.of(repo.worktree());
      GitRemotes.Remote origin = new GitRemotes(git).origin(tree).orElse(null);
      if (!github(origin) || !sameDestination(origin, pushTarget(tree))) {
        throw ProblemException.conflict("GitHub unavailable", "Check this repository's origin and push destination.");
      }
      PullRequestHost host = new PullRequestHost(programs.gitHubCli());
      String repository = PullRequestHost.repository(origin);
      String target = repo.baseBranch();
      String publishedHead = null;
      if (manualTree != null) {
        requireIdle(row, active.get(id));
        checkedGitWorktree(scratchOf(id), repositories(row), repo);
        Reviewed t = reviewed(row, repo, Scope.ENTIRE_WORKSPACE);
        Map<String, String> tips = publicationBranches(t, false);
        PullReview pr = pullReview(t, tips, branchActionProblem(t));
        target = pr.targetBranch();
        BranchTip chosen = reviewedPullTarget(t, target, manualTree);
        if (!origin.equals(t.origin()) || t.changes().uncommitted() || pr.problem() != null
            || !movedOn(t, chosen, tips).sha().equals(tips.get(target))) throw stale();
        publishedHead = t.changes().headSha();
      }
      List<PullView> pulls = host.find(paths.tmp(), origin, repo.branch(), target).stream().map(this::pullView).toList();
      PullView first = pulls.isEmpty() ? null : pulls.getFirst();
      // A PR into a different target can coexist with the one the person wants to open on GitHub.
      if (publishedHead != null && (first == null || !PullState.OPEN.equals(first.state())
          || !first.base().equals(target))) {
        String form = host.compare(paths.tmp(), origin, repo.branch(), target, publishedHead);
        return new PullStatus(repository, null, form, pulls.stream().filter(p -> PullState.OPEN.equals(p.state())).toList());
      }
      return new PullStatus(repository, first, null, pulls.stream().skip(1).toList());
    } catch (GitException e) {
      throw ProblemException.conflict("Could not check the pull request", shown(e.getMessage()));
    }
  }

  private PullView pullView(PullRequestHost.Pull pull) {
    var target = pull.target();
    String title = InvisibleText.strip(pull.title()).replaceAll("(?U)[\\s\\p{Cntrl}]+", " ").strip();
    return new PullView(target.url(), target.number(), pull.state(), target.base(), target.headSha(), pull.draft(),
        cut(mask(title).text(), 384), pull.additions(), pull.deletions());
  }

  /** GitHub must still report the exact confirmed PR, including its actual target when that differs from the task base. */
  public PullView changePull(String id, String key, PullAction action, long generation, long number,
      String url, String base, String headSha) {
    synchronized (lock(id)) {
      DevelopmentRunEntity row = mergeable(id);
      if (generation != row.getAgentGeneration()) throw recipientChanged();
      requirePublicationMode(row);
      requireIdle(row, active.get(id));
      row = refreshLocalBases(row);
      RunRepository repo = repository(row, key);
      try {
        checkedGitWorktree(scratchOf(id), repositories(row), repo);
      } catch (GitException e) {
        throw ProblemException.conflict("Worktree", shown(e.getMessage()));
      }
      Reviewed t = reviewed(row, repo, Scope.ENTIRE_WORKSPACE);
      if (!github(t.origin()) || !sameDestination(t.origin(), t.pushTarget())
          || number < 1 || number > Integer.MAX_VALUE ||
          !url.equals("https://" + t.baseRepository() + "/pull/" + number) || !Worktrees.validBranch(base)
          || !headSha.equals(t.changes().headSha()) || t.changes().uncommitted() || branchActionProblem(t) != null) {
        throw ProblemException.conflict("Pull request changed",
            "Refresh the pull request. Commit and publish any outstanding changes first.");
      }
      try {
        var expected = new PullRequestHost.Target(url, (int) number, base, headSha);
        PullRequestHost host = new PullRequestHost(programs.gitHubCli());
        return pullView(switch (action) {
          case MERGE -> host.merge(paths.tmp(), t.origin(), repo.branch(), expected);
          case DRAFT -> host.draft(paths.tmp(), t.origin(), repo.branch(), expected);
        });
      } catch (GitException e) {
        throw ProblemException.conflict(action == PullAction.MERGE ? "Could not merge the pull request"
            : "Could not confirm conversion to draft", shown(e.getMessage()));
      }
    }
  }

  /** Coalesce command completions. A command that finishes during a check schedules another pass. */
  private void refreshCommandBases() {
    for (ActiveRun run : List.copyOf(pendingBaseChecks)) {
      pendingBaseChecks.remove(run);
      if (coreStopping || active.get(run.id()) != run || run.ending()) continue;
      try {
        DevelopmentRunEntity row = verified(run.id());
        if (row.getAgentGeneration() == run.items().generation()) refreshLocalBases(row);
      } catch (RuntimeException e) {
        LOG.debug("Development run {}: live base check unavailable ({})", run.id(), e.getClass().getSimpleName());
      }
    }
  }

  /** Observe direct Git operations only in the signed worktrees and persist the same bases Review will use. */
  private DevelopmentRunEntity refreshLocalBases(DevelopmentRunEntity row) {
    if (git == null || row.getWorktree() == null || DISCARDED.equals(row.getState())) return row;
    List<RunRepository> before = repositories(row);
    List<RunRepository> after = new ArrayList<>();
    Worktrees trees = new Worktrees(git);
    try {
      RunWorkspace.checkLayout(before, Scope.RECORDED_REPOSITORIES);
      Path workspace = before.size() > 1 ? RunWorkspace.workingDirectory(before) : null;
      for (RunRepository repo : before) {
        RunWorkspace.check(trees, repo, workspace, Checkout.REGISTERED);
        Path tree = Path.of(repo.worktree());
        RunRepository next = repo;
        if (repo.mergingBase() != null && changes.mergingFrom(tree) == null) {
          next = trees.containsOnTaskBranch(tree, repo.branch(), repo.mergingBase().sha())
              ? repo.withBase(repo.mergingBase()) : repo.withMergingBase(null);
        }
        BranchTip upstream = trees.appliedLocalUpstream(tree, repo.branch());
        if (upstream != null && next.mergingBase() == null) next = next.withBase(upstream);
        after.add(next);
      }
    } catch (GitException e) {
      throw ProblemException.conflict("Worktree", shown(e.getMessage()));
    }
    if (before.equals(after)) return row;
    DevelopmentRunEntity saved = rows.update(row.getId(), x -> {
      if (DISCARDED.equals(x.getState()) || x.getAgentGeneration() != row.getAgentGeneration()
          || !Objects.equals(x.getHandoff(), row.getHandoff())
          || !repositories(x).equals(before) && !repositories(x).equals(after)) throw stale();
      storeBases(x, after);
    });
    events.changed(saved.getId(), saved.getState(), saved.getWaiting(), saved.getLastSeq());
    return saved;
  }

  private static void storeBases(DevelopmentRunEntity row, List<RunRepository> repos) {
    RunRepository first = repos.getFirst();
    row.setBaseBranch(first.baseBranch());
    row.setBaseSha(first.baseSha());
    row.setRepositories(RunWorkspace.encode(repos));
  }

  private String pushTarget(Path worktree) {
    try {
      GitRunner.Result target = git.run(worktree, "remote", "get-url", "--push", "--all", "origin");
      return target.ok() && !target.cut() ? target.out() : null;
    } catch (GitException e) {
      return null;
    }
  }

  /** Keep authority and path visible without echoing a Git credential, query, or remote helper's command. */
  private List<String> pushDestinations(Reviewed target) {
    if (target.pushTarget() == null) {
      return List.of();
    }
    List<String> out = new ArrayList<>();
    for (String raw : target.pushTarget().lines().toList()) {
      if (raw.isBlank() || raw.chars().anyMatch(Character::isISOControl) || raw.matches("^[a-zA-Z0-9.+-]+::.*")) {
        return List.of();
      }
      String label;
      if (raw.contains("://")) {
        try {
          java.net.URI uri = java.net.URI.create(raw);
          if ("file".equalsIgnoreCase(uri.getScheme()) && uri.getRawAuthority() == null) {
            label = display(Path.of(uri).toString());
          } else if (uri.getHost() != null) {
            label = uri.getScheme() + "://" + uri.getHost() + (uri.getPort() < 0 ? "" : ":" + uri.getPort())
                + Objects.toString(uri.getRawPath(), "");
          } else {
            return List.of();
          }
        } catch (IllegalArgumentException e) {
          return List.of();
        }
      } else {
        // Git's scp-like SSH syntax permits user@host:path in addition to ordinary filesystem paths.
        int colon = raw.indexOf(':');
        int at = raw.indexOf('@');
        label = colon > 0 && at >= 0 && at < colon ? raw.substring(at + 1) : shown(raw);
      }
      out.add(masker.url(label));
    }
    return List.copyOf(out);
  }

  public ActionChoices actions(String id) {
    DevelopmentRunEntity row = mergeable(id);
    List<Reviewed> checked = reviewed(row, true);
    List<String> localProblems = new ArrayList<>();
    List<String> prProblems = new ArrayList<>();
    List<String> warnings = new ArrayList<>();
    List<RepositoryPlan> plans = new ArrayList<>();
    for (Reviewed target : checked) {
      RunRepository repo = target.repo();
      boolean changed = target.hasReviewedDelta();
      Map<String, String> remote = publicationBranches(target, false);
      Map<String, String> local = publicationBranches(target, true);
      // The right-side merge offers a repository only when the selected local base does not already contain its work.
      boolean localMergeChanged = needsLocalMerge(target, local.get(repo.baseBranch()));
      String problem = changed ? branchActionProblem(target) : null;
      if (problem != null && localMergeChanged) localProblems.add(problem);
      if (problem != null) prProblems.add(problem);
      if (changed && remote.isEmpty()) {
        prProblems.add("No pull request targets available for " + display(repo.folder()) + ". Fetch main or master from origin.");
      }
      PullReview pr = pullReview(target, remote, problem);
      plans.add(new RepositoryPlan(repo.id(), display(repo.folder()), repo.branch(), repo.baseBranch(), changed,
          localMergeChanged, remote, local, pr.targetBranch(), pushDestinations(target), pr));
    }
    if (plans.stream().noneMatch(RepositoryPlan::localMergeChanged)) {
      localProblems.add("There are no changes to merge.");
    }
    if (checked.stream().noneMatch(Reviewed::hasReviewedDelta)) {
      prProblems.add("There are no changes to publish.");
    }
    DiffView diff = diff(row, checked);
    List<String> protectedFiles = diff.files().stream().filter(ChangedFile::protectedPlace).map(ChangedFile::path).toList();
    if (!protectedFiles.isEmpty()) warnings.add(protectedPlaces(protectedFiles));
    if (diff.masked() > 0) warnings.add("The reviewed changes contain values that look like secrets.");
    List<String> branches = plans.stream().filter(RepositoryPlan::changed).map(RepositoryPlan::defaultTarget).toList();
    return new ActionChoices(id, quickPullHead(checked, branches), diff.treeSha(), localFingerprint(checked, true),
        List.copyOf(prProblems), List.copyOf(localProblems), List.copyOf(warnings), List.copyOf(plans));
  }

  private String branchActionProblem(Reviewed target) {
    String folder = display(target.repo().folder());
    if (!target.changes().headRef().equals("refs/heads/" + target.repo().branch())) {
      return "Check out the task branch in " + folder + " before requesting a branch action.";
    }
    if (target.changes().hooks() != null) {
      return "Git hooks are configured inside the task worktree in " + folder + ". Use a trusted hooks directory.";
    }
    if (conflictMarkers(target) != null) return "Finish the pending merge in " + folder + " first.";
    return null;
  }

  /**
   * Whether merging this review into {@code targetSha} would change that branch. A clean task branch already contained
   * in the target, including one that only differs from the run's original base, is not a local merge.
   */
  private boolean needsLocalMerge(Reviewed target, String targetSha) {
    if (!target.hasReviewedDelta()) return false;
    if (target.changes().uncommitted() || targetSha == null) return true;
    if (targetSha.equals(target.changes().headSha())) return false;
    try {
      return !changes.contains(Path.of(target.repo().worktree()), targetSha, target.changes().headSha());
    } catch (GitException e) {
      return true;
    }
  }

  private Map<String, String> publicationBranches(Reviewed target, boolean localMerge) {
    if (!target.hasReviewedDelta() || !localMerge && (target.origin() == null || pushDestinations(target).size() != 1)) {
      return Map.of();
    }
    try {
      Worktrees trees = new Worktrees(git);
      Path path = Path.of(target.repo().worktree());
      String branch = target.repo().branch();
      return localMerge ? trees.localReviewBranches(path, branch) : trees.reviewBranches(path, branch);
    } catch (GitException ignored) {
      return Map.of();
    }
  }

  /**
   * The target the person chose, at its current tip in {@code tips} when merges into it moved it on since the choices
   * loaded, as other agents' merges into develop do: the person chose the branch, and the action is bound to the tip it
   * has now. A target that no longer holds the chosen tip stays as chosen, which the caller finds stale.
   */
  private BranchTip movedOn(Reviewed t, BranchTip chosen, Map<String, String> tips) {
    if (chosen == null) return null;
    String tip = tips.get(chosen.branch());
    if (tip == null || tip.equals(chosen.sha())) return chosen;
    try {
      return changes.contains(Path.of(t.repo().worktree()), tip, chosen.sha()) ? new BranchTip(chosen.branch(), tip)
          : chosen;
    } catch (GitException e) {
      return chosen;
    }
  }

  /** Start an ordinary conversation turn with the selected Git action, bound to this review. */
  public Sent publishWithAgent(String id, String action, long generation, String headSha, String treeSha,
      Map<String, BranchTip> targets, String prMode) {
    boolean local = "merge".equals(action);
    if (prMode != null && (!"pr".equals(action) || targets.size() != 1 ||
        !Set.of("regular", "draft", "manual").contains(prMode))) {
      throw ProblemException.unprocessable("Pull request mode",
          "Select one repository and a regular, draft or manual pull request.", "/prMode");
    }
    if (!local && !"pr".equals(action)) {
      throw ProblemException.unprocessable("Publication action", "Choose merge or pr.", "/action");
    }
    synchronized (lock(id)) {
      DevelopmentRunEntity row = mergeable(id);
      if (generation != row.getAgentGeneration()) throw recipientChanged();
      requirePublicationMode(row);
      merges.requireFree(id);
      ActiveRun run = active.get(id);
      requireIdle(row, run);
      List<Reviewed> checked;
      if (prMode != null) {
        row = refreshLocalBases(row);
        RunRepository repo = repository(row, targets.keySet().iterator().next());
        checked = List.of(reviewed(row, repo, Scope.ENTIRE_WORKSPACE));
      } else {
        checked = reviewed(row, true);
      }
      String head;
      if (local) head = localFingerprint(checked, true);
      else if (prMode != null) head = publicationHead(checked);
      else {
        List<String> branches = checked.stream().filter(Reviewed::hasReviewedDelta)
            .map(t -> targets.get(t.repo().id())).filter(Objects::nonNull).map(BranchTip::branch).toList();
        head = quickPullHead(checked, branches);
      }
      if (!head.equals(headSha) || prMode == null && !localFingerprint(checked, false).equals(treeSha)) throw stale();
      List<AgentPublication.Repository> selected = new ArrayList<>();
      List<MergeQueue.Selection> localSelections = new ArrayList<>();
      for (Reviewed t : checked) {
        if (!t.hasReviewedDelta()) continue;
        RunRepository repo = t.repo();
        Map<String, String> tips = publicationBranches(t, local);
        BranchTip chosen = targets.get(repo.id());
        String problem = branchActionProblem(t);
        if (prMode != null) {
          PullReview pr = pullReview(t, tips, problem);
          if (!reviewedPullTarget(t, pr.targetBranch(), treeSha).equals(chosen)) throw stale();
          problem = pr.problem();
        }
        BranchTip target = movedOn(t, chosen, tips);
        if (local && !needsLocalMerge(t, target == null ? tips.get(repo.baseBranch()) : target.sha())) continue;
        if (problem != null) throw ProblemException.conflict("Branch action unavailable", problem);
        if (target == null || !target.sha().equals(tips.get(target.branch()))) {
          throw ProblemException.conflict("Target branch unavailable", "Refresh the changes and choose a current target for each repository.");
        }
        AgentPublication.PullRequestRemote remote = local ? null : new AgentPublication.PullRequestRemote(
            mask(pushDestinations(t).getFirst()).text(), t.baseRepository(), sha256(t.pushTarget().getBytes(StandardCharsets.UTF_8)));
        String folder = repositories(row).size() == 1 ? "." : Path.of(repo.worktree()).getFileName().toString();
        selected.add(new AgentPublication.Repository(folder, repo.branch(), t.changes().baseSha(),
            t.changes().headSha(), t.changes().treeSha(), target.branch(), target.sha(), remote));
        if (local) localSelections.add(mergeSelection(repo, selected.getLast()));
      }
      if (selected.isEmpty() || selected.size() != targets.size()) {
        throw ProblemException.conflict("Branch selection changed", "Choose one target for every changed repository in this review.");
      }
      String issue = row.getIssueKey();
      var request = new RequestedPublication(generation, List.copyOf(selected), new CompletableFuture<>());
      if (local) {
        // Each review goes to its own agent, even when another run is merging into the same branch.
        var selections = List.copyOf(localSelections);
        request.ended().thenRunAsync(() -> finishDirect(id, generation, issue, selections), Thread::startVirtualThread);
      }
      String message = local ? AgentPublication.merge(issue, selected) : AgentPublication.message(issue, selected, prMode);
      boolean queued = startPublication(row, request, message);
      return new Sent(get(id), 0, List.of(), queued);
    }
  }

  private String publicationText(String instruction) {
    if (!instruction.equals(mask(instruction).text())) {
      throw ProblemException.conflict("Publication details masked", "A repository name, path or branch contains sensitive data. Review its configuration before publishing.");
    }
    return text(instruction, MAX_MESSAGE, "/targets");
  }

  /** One generation-bound turn. Only its own worktrees can receive existing reviewed Git grants. */
  private boolean startPublication(DevelopmentRunEntity row, RequestedPublication request, String instruction) {
    String id = row.getId();
    MessageDraft draft = new MessageDraft(publicationText(instruction), List.of(), false, true);
    ActiveRun run = active.get(id);
    requireIdle(row, run);
    // Endpoint approvals and TurboCode work can outlive the turn. Check this run only, outside its monitor.
    if (run != null) {
      List<String> principals = liveTokens.getOrDefault(id, List.of());
      if (!principals.isEmpty() && !tokens.pending(principals).isEmpty()) {
        throw ProblemException.conflict("Approval pending", "Resolve the approval in the conversation before publishing.");
      }
    }
    if (row.getTurboConcurrency() != null &&
        ((run != null && turboReturns.contains(run)) || turbo.outstanding(id, request.generation()))) {
      throw ProblemException.conflict("TurboCode work pending", "Wait for the agent to process the worker results.");
    }
    if (coreStopping || requestedPublications.putIfAbsent(id, request) != null) throw publicationBusy();
    try {
      if (run == null) return deliverMessage(row, draft, request.generation(), false, true);
      synchronized (run) {
        if (active.get(id) != run) throw publicationBusy();
        if (!run.vacant()) {
          throw ProblemException.conflict("Agent unavailable",
              "Resolve any pending request in the conversation and wait for the agent to finish its work.");
        }
        return acceptMessage(run, draft, request.generation(), false);
      }
    } catch (RuntimeException e) {
      requestedPublications.remove(id, request);
      throw e;
    }
  }

  private void endPublication(ActiveRun run) {
    endPublication(run, false);
  }

  private void endPublication(ActiveRun run, boolean limited) {
    RequestedPublication request = requestedPublications.remove(run.id());
    if (request != null) request.ended().complete(null);
    var job = merges.current(run.id());
    if (job != null && (job.caller() == run || job.caller() == null && request != null)
        && merges.release(job)) {
      // Also release stopped turns and older agents that do not send a final checkpoint.
      Thread.startVirtualThread(() -> finishDirect(job));
    } else if (job != null && job.caller() == run && merges.cancelWaiting(job)) {
      String reason = "The requesting turn ended before the merge started. Review the changes again.";
      job.inbox().send("failed", reason, null);
      Thread.startVirtualThread(() -> mergeFinished(job, new MergeQueue.Result(false, reason, null)));
    }
    MergeChecks checks = checking.get(run.id());
    if (checks != null && !limited) checks.cancel();
  }

  private MergeQueue.Selection mergeSelection(RunRepository repo, AgentPublication.Repository review) {
    try {
      Worktrees trees = new Worktrees(git);
      Path tree = Path.of(repo.worktree());
      if (!tree.equals(trees.checkedOut(tree, repo.branch()))) throw stale();
      trees.checkedOut(tree, review.target()); // Duplicate owners would leave one index behind when the other moves.
      return new MergeQueue.Selection(trees.commonDir(tree), repo, review);
    } catch (GitException e) {
      throw ProblemException.conflict("Local merge unavailable", shown(e.getMessage()));
    }
  }

  private MergeMessage enqueueMerge(DevelopmentRunEntity row, List<MergeQueue.Selection> selections, ActiveRun caller,
      long epoch) {
    String id = row.getId();
    if (coreStopping || requestedPublications.containsKey(id)) throw publicationBusy();
    publicationText(AgentPublication.merge(row.getIssueKey(), selections.stream().map(MergeQueue.Selection::review).toList()));
    MergeInbox inbox = new MergeInbox(row.getAgentGeneration());
    var approval = new MergeQueue.Approval(id, row.getIssueKey(), row.getConnectionId(), row.getScopeKey(),
        row.getAgentGeneration(), row.getMode(), List.copyOf(selections), caller, epoch, inbox);
    boolean direct = merges.submit(approval);
    mergeResults.put(id, inbox);
    var message = inbox.read(0, false);
    if (!direct) mergeNotice(approval, "approved", RunItem.Notice.Level.INFO, message.message());
    return message;
  }

  /** An agent requests approval for its own snapshot only. The token never names a peer or a filesystem path. */
  public MergeMessage queueMerge(RunTickets.Access access, String repository, String target, String requestId) {
    String id = access.runId();
    ActiveRun run = access.activeRun();
    DevelopmentRunEntity seen = access.verifiedRun();
    long epoch = run.activeTurn();
    if (epoch < 0) throw publicationBusy();
    var existing = merges.current(id);
    if (existing != null) {
      // Review may have started this very turn. Repeating its request must not queue behind itself.
      requireRecipient(run, seen, existing.generation());
      mergeOwner(existing);
      if (existing.selections().stream().noneMatch(s -> s.review().target().equals(target)
          && (repository == null || repository.isBlank() ? repositories(seen).size() == 1
              : Path.of(s.repo().worktree()).getFileName().toString().equals(repository)))) {
        throw ProblemException.conflict("Merge pending", "This task already has a different merge. Use wait_for_merge to read it.");
      }
      return existing.inbox().read(0, false);
    }
    if (requestedPublications.containsKey(id)) throw publicationBusy();
    requirePublicationMode(seen);
    checkWorkersProcessed(seen);
    Reviewed t = agentRepository(seen, repository);
    var selected = agentMergeSelection(seen, t, target);
    return access.approveMerge(requestId, () -> allowAgent(access, seen,
        "Merge " + t.repo().branch() + " locally into " + target,
        t.changes().files().size() + " changed files. Your agent merges directly. If merges compete, GateRook "
            + "can commit reviewed work locally and assign combined checks to the first task. At its usage limit "
            + "another agent can take over without chat history. Nothing is pushed.", "Merge", true), check -> {
      synchronized (lock(id)) {
        DevelopmentRunEntity now = access.verifiedRun();
        requireRecipient(run, now, seen.getAgentGeneration());
        if (!seen.getMode().equals(now.getMode())
            || !selected.equals(agentMergeSelection(now, agentRepository(now, repository), target))
            || run.activeTurn() != epoch) throw stale();
        check.run();
        return enqueueMerge(now, List.of(selected), run, epoch);
      }
    });
  }

  private MergeQueue.Selection agentMergeSelection(DevelopmentRunEntity row, Reviewed t, String target) {
    String problem = branchActionProblem(t);
    if (problem != null) throw ProblemException.conflict("Branch action unavailable", problem);
    String tip = localBranches(t.repo()).get(target);
    if (tip == null || !needsLocalMerge(t, tip)) throw stale();
    String folder = repositories(row).size() == 1 ? "." : Path.of(t.repo().worktree()).getFileName().toString();
    return mergeSelection(t.repo(), new AgentPublication.Repository(folder, t.repo().branch(), t.changes().baseSha(),
        t.changes().headSha(), t.changes().treeSha(), target, tip, null));
  }

  /** The direct agent pauses before checks or after a failed fast-forward. Only it can yield its target. */
  public MergeMessage mergeCheckpoint(RunTickets.Access access, String requestId, String action) {
    String id = access.runId();
    synchronized (lock(id)) {
      var row = access.verifiedRun();
      var run = access.activeRun();
      var job = merges.direct(id);
      if (job == null || requestId == null || job.selections().size() != 1 || run.activeTurn() < 0
          || job.caller() == null && requestedPublications.get(id) == null) throw stale();
      requireRecipient(run, row, job.generation());
      job.inbox().verify(requestId, job.generation());
      mergeOwner(job);
      if ("finished".equals(action)) {
        try {
          return finishDirect(job);
        } finally {
          merges.release(job);
        }
      }
      if (!"before_checks".equals(action) && !"target_moved".equals(action)) throw stale();
      var selected = job.selections().getFirst();
      var review = selected.review();
      String tip = localBranches(selected.repo()).get(review.target());
      boolean moved = !review.targetSha().equals(tip);
      if (tip == null || !moved && "target_moved".equals(action)) throw stale();
      try {
        var source = directSource(row, selected);
        if (source.changes().uncommitted() || !changes.contains(Path.of(selected.repo().worktree()), tip, review.targetSha())) {
          throw stale();
        }
        // The direct agent may have committed the originally approved tree on its reviewed HEAD.
        var bound = new AgentPublication.Repository(review.worktree(), review.branch(), review.baseSha(),
            source.changes().headSha(), review.reviewedTree(), review.target(), review.targetSha(), null);
        var current = new MergeQueue.Selection(selected.common(), selected.repo(), bound);
        var owner = new MergeQueue.Approval(id, job.issue(), job.connection(), job.scope(), job.generation(),
            job.mode(), List.of(current), run, run.activeTurn(), job.inbox());
        if (!merges.handoff(job, owner, moved)) {
          return job.inbox().send("direct", "Run checks yourself. On a target update call merge_checkpoint with "
              + "target_moved. After landing and cleanup call it with finished.", null);
        }
        // The same Review turn still needs its reviewed-command checks, including during checkout cleanup.
        // It keeps its original approval until the turn ends. The shared assignment adds the combined HEAD check.
        mergeNotice(owner, "approved", RunItem.Notice.Level.INFO, moved
            ? "The target moved. GateRook is coordinating the merge into " + owner.targets() + "."
            : "Another task is merging into " + owner.targets() + ". GateRook is combining the approved changes.");
        return owner.inbox().read(0, false);
      } catch (GitException e) {
        throw ProblemException.conflict("Merge unavailable", shown(e.getMessage()));
      }
    }
  }

  private Reviewed directSource(DevelopmentRunEntity row, MergeQueue.Selection selected) throws GitException {
    RunRepository repo = repository(row, selected.repo().id());
    if (!repo.equals(selected.repo())) throw stale();
    checkRepository(row, repo, Scope.ENTIRE_WORKSPACE);
    var source = reviewed(row, repo, Scope.ENTIRE_WORKSPACE);
    var review = selected.review();
    Path tree = Path.of(repo.worktree());
    if (!source.changes().treeSha().equals(review.reviewedTree()) || !source.changes().baseSha().equals(review.baseSha())
        || !source.changes().headSha().equals(review.reviewedHead())
            && !parentsMatch(tree, source.changes().headSha(), review.reviewedHead())
        || !selected.equals(mergeSelection(repo, review)) || MergeWorkspace.operationPending(git, tree)) throw stale();
    return source;
  }

  /** Bounded long poll. No run monitor, transaction or repository lock is held while the caller sleeps. */
  public MergeMessage waitForMerge(RunTickets.Access access, String requestId, long after, boolean wait) {
    DevelopmentRunEntity row = access.verifiedRun();
    MergeQueue.Approval job = merges.current(row.getId());
    MergeInbox inbox = job == null ? mergeResults.getIfPresent(row.getId()) : job.inbox();
    if (inbox == null) throw ProblemException.conflict("No merge request", "Queue a local merge for this task first.");
    inbox.verify(requestId, row.getAgentGeneration());
    MergeMessage message = inbox.read(after, wait);
    inbox.verify(requestId, access.verifiedRun().getAgentGeneration());
    return message;
  }

  private record Verdict(boolean passed, String summary, ActiveRun limited, long stateSince) {
    Verdict(boolean passed, String summary) {
      this(passed, summary, null, 0);
    }
  }

  private record MergeChecks(MergeQueue.Approval owner, List<MergeQueue.Approval> group, MergeWorkspace workspace,
      RequestedPublication publication, CompletableFuture<Verdict> verdict) {
    void cancel() {
      verdict.complete(new Verdict(false, "The coordinator ended before reporting the shared checks."));
    }
  }

  private MergeChecks mergeChecks(MergeQueue.Approval owner, List<MergeQueue.Approval> group, MergeWorkspace workspace) {
    var publication = owner.caller() == null ? new RequestedPublication(owner.generation(),
        List.of(owner.selections().getFirst().review()), new CompletableFuture<>()) : requestedPublications.get(owner.id());
    return new MergeChecks(owner, group, workspace, publication, new CompletableFuture<>());
  }

  private void requireCoordinator(MergeChecks checks) {
    var owner = checks.owner();
    ActiveRun run = active.get(owner.id());
    if (checking.get(owner.id()) != checks || run == null || run.activeTurn() < 0
        || requestedPublications.get(owner.id()) != checks.publication()) throw stale();
    requireRecipient(run, mergeOwner(owner), owner.generation());
  }

  private MergeChecks assignedChecks(RunTickets.Access access, String requestId, String sha) {
    DevelopmentRunEntity row = access.verifiedRun();
    MergeChecks checks = checking.get(row.getId());
    if (checks == null || active.get(row.getId()) != access.activeRun() || requestId == null
        || !checks.workspace().sha().equals(sha) || checks.verdict().isDone()) throw stale();
    requireCoordinator(checks);
    var inbox = checks.owner().inbox();
    inbox.verify(requestId, row.getAgentGeneration());
    if (!"test".equals(inbox.read(0, false).state())) throw stale();
    return checks;
  }

  /** Participants see a phase, never another chat's commands, paths or tool output. */
  public boolean reportMergeProgress(RunTickets.Access access, String requestId, String sha, String phase) {
    MergeChecks checks;
    synchronized (lock(access.runId())) {
      checks = assignedChecks(access, requestId, sha);
    }
    String activity = switch (phase) {
      case "dependencies" -> "installing dependencies";
      case "build" -> "building the combined changes";
      case "lint" -> "running lint checks";
      case "unit" -> "running unit tests";
      case "integration" -> "running integration tests";
      case "e2e" -> "running end-to-end tests";
      default -> throw stale();
    };
    var owner = checks.owner();
    String status = owner.issue() + " is " + activity + " for " + owner.targets() + ".";
    return mergeProgress(checks.group(), status, sha);
  }

  /** Only the assigned agent may report on the exact prepared commit. A report can be consumed only once. */
  public MergeMessage reportMergeChecks(RunTickets.Access access, String requestId, String sha, boolean passed,
      String summary) {
    MergeInbox inbox;
    MergeMessage assignment;
    synchronized (lock(access.runId())) {
      MergeChecks checks = assignedChecks(access, requestId, sha);
      inbox = checks.owner().inbox();
      String message = mask(text(summary, 1000, "/summary")).text();
      synchronized (inbox) {
        if (!checks.verdict().complete(new Verdict(passed, message))) throw stale();
        assignment = inbox.send("checking", "Report received. Waiting for the merge result.", sha);
      }
    }
    MergeMessage result = inbox.read(assignment.revision(), true);
    inbox.verify(requestId, access.verifiedRun().getAgentGeneration());
    return result;
  }

  private void mergeNotice(MergeQueue.Approval job, String kind, RunItem.Notice.Level level, String message) {
    mergeNotice(job.id(), job.generation(), kind, level, message);
  }

  private void mergeNotice(String id, long generation, String kind, RunItem.Notice.Level level, String message) {
    try {
      synchronized (lock(id)) {
        DevelopmentRunEntity row = verified(id);
        if (row.getAgentGeneration() != generation || DISCARDED.equals(row.getState())) return;
        ActiveRun run = active.get(id);
        String key = "merge-queue-" + kind + "-" + Ids.uuid();
        if (run != null) {
          run.items().notice(key, level, message);
          run.items().flush();
          announce(run);
        } else {
          ItemWriter writer = itemWriter(id, rows.maxSeq(id), generation);
          writer.notice(key, level, message);
          writer.flush();
          rows.update(id, r -> r.setLastSeq(Math.max(r.getLastSeq(), writer.seq())));
          events.changed(id, row.getState(), null, writer.seq());
        }
      }
    } catch (RuntimeException e) {
      LOG.warn("Could not record merge notice for {}: {}", id, e.getClass().getSimpleName());
    }
  }

  private void mergeFinished(MergeQueue.Approval job, MergeQueue.Result outcome) {
    mergeNotice(job, "result", outcome.success() ? RunItem.Notice.Level.INFO : RunItem.Notice.Level.WARNING,
        outcome.message());
  }

  /** Rebind the approved selection only to a fast-forward of its target. No source delta may change. */
  private Reviewed queuedReview(MergeQueue.Approval job, MergeQueue.Selection selected) throws GitException {
    DevelopmentRunEntity row = mergeOwner(job);
    if (job.caller() == null) requireIdle(row, active.get(job.id()));
    RunRepository repo = repository(refreshLocalBases(row), selected.repo().id());
    if (!selected.repo().equals(repo) || MergeWorkspace.operationPending(git, Path.of(repo.worktree()))) throw stale();
    Reviewed t = reviewed(row, repo, Scope.ENTIRE_WORKSPACE);
    var review = selected.review();
    if (!t.changes().headSha().equals(review.reviewedHead()) || !t.changes().treeSha().equals(review.reviewedTree())
        || !t.changes().baseSha().equals(review.baseSha()) || branchActionProblem(t) != null
        || !selected.equals(mergeSelection(repo, review))) throw stale();
    String tip = localBranches(repo).get(review.target());
    if (tip == null || !changes.contains(Path.of(repo.worktree()), tip, review.targetSha())
        || !needsLocalMerge(t, tip)) throw stale();
    return t;
  }

  private DevelopmentRunEntity mergeOwner(MergeQueue.Approval job) {
    DevelopmentRunEntity row = mergeable(job.id());
    checkWorkersProcessed(row);
    ActiveRun caller = job.caller();
    if (coreStopping || row.getAgentGeneration() != job.generation() || !row.getMode().equals(job.mode())
        || !Objects.equals(row.getScopeKey(), job.scope()) || !row.getConnectionId().equals(job.connection())
        || caller != null && (active.get(job.id()) != caller || job.epoch() < 0
            || caller.activeTurn() != job.epoch())) throw stale();
    return row;
  }

  private MergeQueue.Result executeMerge(List<MergeQueue.Approval> group) {
    MergeQueue.Approval first = group.getFirst();
    try {
      if (first.selections().size() > 1) return workspaceMerge(first);
      return sharedMerge(first, group);
    } catch (ProblemException | GitException e) {
      return new MergeQueue.Result(false, shown("Merge stopped. " + e.getMessage()), null);
    } catch (RuntimeException e) {
      LOG.warn("Could not complete local merge for {}: {}", first.id(), e.getClass().getSimpleName());
      return new MergeQueue.Result(false, "The local merge stopped. Check the branches before trying again.", null);
    }
  }

  /** A workspace blocked by another merge keeps all its repositories together for one agent turn. */
  private MergeQueue.Result workspaceMerge(MergeQueue.Approval job) throws GitException {
    List<AgentPublication.Repository> reviews = job.selections().stream().map(MergeQueue.Selection::review).toList();
    var request = new RequestedPublication(job.generation(), reviews, new CompletableFuture<>());
    synchronized (lock(job.id())) {
      for (var selection : job.selections()) queuedReview(job, selection);
      MergeQueue.assignDirect(job);
      startPublication(mergeOwner(job), request, AgentPublication.merge(job.issue(), reviews));
    }
    request.ended().join();
    return verifyDirect(job.id(), job.issue(), job.selections());
  }

  private MergeMessage finishDirect(MergeQueue.Approval job) {
    var result = finishDirect(job.id(), job.generation(), job.issue(), job.selections());
    return job.inbox().send(result.success() ? "merged" : "failed", result.message(), result.sha());
  }

  private MergeQueue.Result finishDirect(String id, long generation, String issue, List<MergeQueue.Selection> selections) {
    MergeQueue.Result result;
    try {
      result = verifyDirect(id, issue, selections);
    } catch (GitException | RuntimeException e) {
      result = new MergeQueue.Result(false, "Could not verify the direct merge. Check the branches.", null);
    }
    if (!result.success()) mergeNotice(id, generation, "result", RunItem.Notice.Level.WARNING, result.message());
    return result;
  }

  private MergeQueue.Result verifyDirect(String id, String issue, List<MergeQueue.Selection> selections) throws GitException {
    String sha = null;
    for (var selected : selections) {
      RunRepository repo = selected.repo();
      DevelopmentRunEntity row = mergeable(id);
      var now = directSource(row, selected);
      var bound = selected.review();
      Path tree = Path.of(repo.worktree());
      sha = localBranches(repo).get(bound.target());
      if (now.changes().uncommitted() || sha == null || !changes.contains(tree, sha, bound.targetSha())
          || !changes.contains(tree, sha, now.changes().headSha())) {
        return new MergeQueue.Result(false, "Merge into " + bound.target() + " was not confirmed. Check the agent's reply.", null);
      }
    }
    return new MergeQueue.Result(true, "Verified the local merge of " + issue + ".", selections.size() == 1 ? sha : null);
  }

  private MergeQueue.Result sharedMerge(MergeQueue.Approval first, List<MergeQueue.Approval> group) throws GitException {
    var destination = first.selections().getFirst();
    String target = destination.review().target();
    Path project = Path.of(destination.repo().folder());
    Path scratch = scratch(first.id());
    if (scratch == null) throw new GitException("A private scratchpad is required for a shared merge.");
    List<MergeWorkspace.Source> sources = new ArrayList<>();
    String count = group.size() + (group.size() == 1 ? " task" : " tasks");
    mergeProgress(group, first.issue() + " is preparing " + count + " for " + target + ".", null);
    // Validate the full group before checkpointing. Check each participant again at its own write boundary.
    for (var job : group) queuedReview(job, job.selections().getFirst());
    String tip = localBranches(destination.repo()).get(target);
    if (tip == null) throw stale();
    for (var job : group) {
      var selected = job.selections().getFirst();
      if (!changes.contains(project, tip, selected.review().targetSha())) throw stale();
    }
    for (var job : group) {
      synchronized (lock(job.id())) {
        Reviewed t = queuedReview(job, job.selections().getFirst());
        var owner = mergeOwner(job);
        checkedGitWorktree(scratchOf(job.id()), repositories(owner), t.repo());
        String commit = commitWork(owner, t.repo(), t.changes());
        sources.add(new MergeWorkspace.Source(job.issue(), t.repo().branch(), commit));
      }
    }
    MergeQueue.Result landed = null;
    try (var workspace = MergeWorkspace.prepare(git, project, scratch, target, tip, sources)) {
      String instruction = publicationText(AgentPublication.sharedMerge(first.issue(), target, tip, workspace, sources,
          first.inbox().read(0, false).requestId()));
      var checks = mergeChecks(first, group, workspace);
      try {
        String work = group.size() == 1 ? "the updated merge" : count + " together";
        mergeProgress(group, first.issue() + " is checking " + work + " for " + target + ".", workspace.sha());
        synchronized (lock(first.id())) {
          var owner = mergeOwner(first);
          checking.put(first.id(), checks);
          if (first.caller() == null) startPublication(owner, checks.publication(), instruction);
          first.inbox().send("test", instruction, workspace.sha());
        }
        Verdict verdict = awaitChecks(checks);
        if (verdict.limited() != null) {
          checking.remove(first.id(), checks);
          checks = switchCoordinator(checks, verdict, instruction);
          verdict = awaitChecks(checks);
        }
        if (!verdict.passed()) return new MergeQueue.Result(false, "Merge into " + target + " stopped. "
            + verdict.summary(), null);
        mergeProgress(checks.group(), "Checks passed. Verifying the branches before updating " + target + ".", workspace.sha());
        checkParticipants(checks);
        synchronized (lock(first.id())) {
          requireCoordinator(checks);
          workspace.land();
        }
        landed = new MergeQueue.Result(true, "Merged " + count
            + " into " + target + " at " + workspace.sha().substring(0, 12) + ". " + verdict.summary(), workspace.sha());
        return landed;
      } finally {
        checking.remove(first.id(), checks);
      }
    } catch (GitException e) {
      if (landed == null) throw e;
      return new MergeQueue.Result(true, landed.message() + " Checkout cleanup failed. " + shown(e.getMessage()), landed.sha());
    }
  }

  private static Verdict awaitChecks(MergeChecks checks) {
    return checks.verdict().completeOnTimeout(
        new Verdict(false, "The coordinator timed out before reporting checks."), 2, TimeUnit.HOURS).join();
  }

  private boolean mergeProgress(List<MergeQueue.Approval> group, String status, String sha) {
    String message = mask(status).text();
    var updates = merges.progress(group, message, sha);
    for (var update : updates) {
      mergeNotice(update.approval(), "checking", RunItem.Notice.Level.INFO, update.message());
    }
    return !updates.isEmpty();
  }

  /** One provider change per batch, only on a typed account limit. No history or prior grants cross providers. */
  private MergeChecks switchCoordinator(MergeChecks previous, Verdict limit, String instruction) throws GitException {
    var old = previous.owner();
    String id = old.id();
    MergeChecks next;
    String status;
    synchronized (lock(id)) {
      ActiveRun run = limit.limited();
      var row = mergeable(id);
      requireRecipient(run, row, old.generation());
      if (coreStopping || !row.getMode().equals(old.mode()) || !run.vacant() || run.stateSince() != limit.stateSince()
          || !previous.workspace().current()) throw stale();
      var fallback = AgentCatalog.all().stream().filter(spec -> !spec.id().equals(row.getAgent()))
          .filter(spec -> Set.of("claude-stream", "codex-app-server").contains(spec.protocol()))
          .filter(spec -> runnable(programs.find(spec))).flatMap(spec -> agents.mergeFallback(spec.id()).stream())
          .findFirst().orElseThrow(() -> ProblemException.conflict("Usage limit",
              "The coordinator reached its usage limit and no other available coding agent can take over."));
      var owner = new MergeQueue.Approval(id, old.issue(), old.connection(), old.scope(), old.generation() + 1,
          old.mode(), old.selections(), null, 0, old.inbox());
      var group = new ArrayList<>(previous.group());
      group.set(0, owner);
      next = mergeChecks(owner, List.copyOf(group), previous.workspace());
      var change = new AgentChange(fallback.agent(), fallback.id(), row.getAgent(), row.getAccountId(),
          row.getVersion(), null, false);
      status = "The coordinator reached its usage limit. "
          + AgentCatalog.find(fallback.agent()).orElseThrow().name() + " is taking over checks on the same commit.";
      String prompt = status + " Use any verified results in the checkout and finish the remaining checks.\n\n" + instruction;
      restart(id, change, new MessageDraft(publicationText(prompt), List.of(), false, true), () -> {
        merges.transfer(old, owner);
        requestedPublications.put(id, next.publication());
        checking.put(id, next);
        owner.inbox().send("test", prompt, next.workspace().sha());
      });
      if (checking.get(id) != next) throw stale();
    }
    mergeProgress(next.group(), status, next.workspace().sha());
    return next;
  }

  private void checkParticipants(MergeChecks checks) throws GitException {
    for (var job : checks.group()) {
      DevelopmentRunEntity row = mergeOwner(job);
      if (job != checks.owner() && job.caller() == null) requireIdle(row, active.get(job.id()));
      var selected = job.selections().getFirst();
      RunRepository repo = repository(row, selected.repo().id());
      if (!repo.equals(selected.repo())) throw stale();
      checkRepository(row, repo, Scope.ENTIRE_WORKSPACE);
      Path tree = Path.of(repo.worktree());
      if (!tree.equals(new Worktrees(git).checkedOut(tree, repo.branch()))) throw stale();
      var status = git.run(tree, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal");
      if (!status.ok() || status.cut() || !status.out().isEmpty() || MergeWorkspace.operationPending(git, tree)) throw stale();
    }
  }

  public String mergeForAgent(RunTickets.Access access, String repository, String target) {
    String id = access.runId();
    ActiveRun run = access.activeRun();
    DevelopmentRunEntity seen = access.verifiedRun();
    // Refused before the person is asked: a merge the run's stages don't allow isn't theirs to answer.
    Reviewed t = agentRepository(seen, repository);
    if (!t.hasReviewedDelta()) {
      throw ProblemException.conflict("Nothing to merge", "The task has no changes since its base to merge.");
    }
    allowAgent(access, seen, "Merge " + t.repo().branch() + " into " + target, t.changes().files().size()
        + " changed files (+" + t.changes().insertions() + " -" + t.changes().deletions() + "). GateRook commits "
        + "the task's uncommitted work first. Nothing is pushed.", "Merge", true);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = mergeable(id);
      access.verifiedRun();
      // Revalidate the live run after the permission decision.
      Reviewed now = agentRepository(row, repository);
      String sha = localBranches(now.repo()).get(target);
      if (sha == null) {
        throw ProblemException.conflict("No such branch", "There is no local branch " + target + " to merge into.");
      }
      LocalMerge m = mergeInto(row, run, now, new BranchTip(target, sha), List.of());
      if (!m.conflicts().isEmpty()) {
        String conflict = "Nothing was merged: the changes conflict with " + target + " in "
            + String.join(", ", m.conflicts()) + ". ";
        throw ProblemException.conflict("Merge conflicts", conflict);
      }
      return "Merged " + m.branch() + " into " + target + " at " + m.sha() + ".";
    }
  }

  public BroughtIn bringInForAgent(RunTickets.Access access, String repository, String target) {
    String id = access.runId();
    ActiveRun run = access.activeRun();
    DevelopmentRunEntity seen = access.verifiedRun();
    Reviewed t = agentRepository(seen, repository);
    allowAgent(access, seen, "Bring " + target + " into " + t.repo().branch(), "GateRook commits the task's "
        + "uncommitted work, then merges " + target + " into the task branch. Conflicts stay in the files to resolve.",
        "Bring it in", false);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = mergeable(id);
      access.verifiedRun();
      RunRepository repo = agentRepository(row, repository).repo();
      String sha = localBranches(repo).get(target);
      if (sha == null) {
        throw ProblemException.conflict("No such branch", "There is no local branch " + target + " to bring in.");
      }
      return bringIn(row, run, repo, new BranchTip(target, sha));
    }
  }

  private DevelopmentRunEntity mergeable(String id) {

    DevelopmentRunEntity row = verified(id);
    if (DISCARDED.equals(row.getState())) {
      throw discarded();
    }
    if (git == null) {
      throw gitMissing();
    }
    return row;
  }

  /** Nothing may change the worktree while GateRook reads and merges it: the agent's turn has ended. */
  private void requireIdle(DevelopmentRunEntity row, ActiveRun run) {
    String state = run == null ? row.getState() : run.state();
    if (!ActiveRun.IDLE.equals(state) && !ActiveRun.READY.equals(state)) {
      throw publicationBusy();
    }
  }

  /** Apply the current run permissions to a legacy Git MCP request. */
  private void allowAgent(RunTickets.Access access, DevelopmentRunEntity row, String title, String detail,
      String allow, boolean alwaysAsk) {
    Mode mode = Mode.of(row.getMode());
    if (mode == Mode.BYPASS || mode == Mode.EDIT && !alwaysAsk) {
      return;
    }
    ActiveRun run = access.activeRun();
    SessionSink.PermissionDecision decision = run.permission(new SessionSink.PermissionAsk(run.nextId("merge"),
        RunItem.ToolKind.MCP, mask(title).text(), mask(detail).text(), List.of(), List.of(
            new SessionSink.PermissionOption("allow", allow, SessionSink.PermissionOption.Kind.ALLOW_ONCE),
            new SessionSink.PermissionOption("deny", "Decline", SessionSink.PermissionOption.Kind.REJECT_ONCE))));
    if (!decision.allowed()) {
      throw ProblemException.conflict("Declined", "The person declined: " + title + ".");
    }
  }

  /** The repository the agent named: its worktree folder in a workspace of several, else the run's only one. */
  private Reviewed agentRepository(DevelopmentRunEntity row, String repository) {
    List<Reviewed> checked = reviewed(row, true);
    if (repository == null || repository.isBlank()) {
      if (checked.size() == 1) return checked.getFirst();
      throw ProblemException.unprocessable("Repository", "Name the repository: one of " + checked.stream()
          .map(t -> Path.of(t.repo().worktree()).getFileName().toString()).collect(Collectors.joining(", ")) + ".",
          "/repository");
    }
    return checked.stream().filter(t -> Path.of(t.repo().worktree()).getFileName().toString().equals(repository))
        .findFirst().orElseThrow(() -> ProblemException.unprocessable("Repository", "This task has no repository "
            + repository + ".", "/repository"));
  }

  private Map<String, String> localBranches(RunRepository repo) {
    try {
      return new Worktrees(git).localReviewBranches(Path.of(repo.worktree()), repo.branch());
    } catch (GitException e) {
      throw ProblemException.conflict("Branches", shown(e.getMessage()));
    }
  }

  /** One repository's merge into {@code target}: its work committed first, then merged. Under the run's lock. */
  private LocalMerge mergeInto(DevelopmentRunEntity row, ActiveRun run, Reviewed t, BranchTip target,
      List<LocalMerge> before) {
    RunRepository repo = t.repo();
    Path worktree = Path.of(repo.worktree());
    String folder = display(repo.folder());
    try {
      String commit = commitWork(row, t.repo(), t.changes());
      checkRepository(row, repo, Scope.ENTIRE_WORKSPACE);
      Changes.Merged m = changes.mergeInto(worktree, repo.branch(), commit, target.branch(), target.sha());
      if (run != null) {
        run.notice(RunItem.Notice.Level.INFO, mask("Merged " + repo.branch() + " into " + target.branch() + ".").text());
      }
      return new LocalMerge(repo.id(), folder, repo.branch(), target.branch(), m.sha(),
          m.checkout() == null ? null : display(m.checkout().toString()), List.of());
    } catch (Changes.Conflict e) {
      return new LocalMerge(repo.id(), folder, repo.branch(), target.branch(), null, null, e.files());
    } catch (Changes.Stale e) {
      throw stale();
    } catch (GitException e) {
      String merged = before.stream().filter(m -> m.sha() != null).map(m -> m.folderDisplay() + " into " + m.target())
          .collect(Collectors.joining(", "));
      throw ProblemException.conflict("Merge", shown((merged.isEmpty() ? "" : "Merged " + merged + ". ") + folder
          + ": " + e.getMessage()));
    }
  }

  /** One repository's bring-in. Under the run's lock. */
  private BroughtIn bringIn(DevelopmentRunEntity row, ActiveRun run, RunRepository repo, BranchTip target) {
    Path worktree = Path.of(repo.worktree());
    try {
      Changes.Review r = review(row, repo, null, Scope.ENTIRE_WORKSPACE);
      if (changes.mergingFrom(worktree) != null) {
        throw ProblemException.conflict("Merge waiting", "A merge into the task is waiting for its conflicts to be "
            + "resolved. Resolve them, or cancel that merge first.");
      }
      if (!target.sha().equals(localBranches(repo).get(target.branch()))) {
        throw stale();
      }
      String head = commitWork(row, repo, r);
      checkRepository(row, repo, Scope.ENTIRE_WORKSPACE);
      Changes.Brought b = changes.bringIn(worktree, repo.branch(), head, target.branch(), target.sha());
      boolean had = head.equals(b.sha());
      boolean useTarget = !new Worktrees(git).tracksAnotherBase(worktree, repo.branch(), target.branch());
      boolean newBase = useTarget && b.sha() != null && settleBase(row.getId(), repo, worktree, target.branch(), target.sha());
      if (useTarget && b.sha() == null && (repo.baseSha() == null || changes.contains(worktree, target.sha(), repo.baseSha()))) {
        saveBase(row.getId(), repo, repo.withMergingBase(target));
      }
      if (run != null && (!had || newBase)) {
        run.notice(RunItem.Notice.Level.INFO, mask(had ? "Updated the base of " + repo.branch() + " to "
            + target.branch() + "." : b.sha() != null ? "Brought " + target.branch() + " into "
            + repo.branch() + "." : "Brought " + target.branch() + " into " + repo.branch() + " with conflicts in "
            + String.join(", ", b.conflicts()) + ".").text());
      }
      return new BroughtIn(get(row.getId()), repo.id(), target.branch(), had ? null : b.sha(), b.conflicts());
    } catch (Changes.Stale e) {
      throw stale();
    } catch (GitException e) {
      throw ProblemException.conflict("Merge", shown(display(repo.folder()) + ": " + e.getMessage()));
    }
  }

  /**
   * Commits the reviewed worktree on the run branch when it differs from its last commit, with a waiting merge's
   * branch as second parent; returns the run branch's tip.
   */
  private String commitWork(DevelopmentRunEntity row, RunRepository repo, Changes.Review r) throws GitException {
    Path worktree = Path.of(repo.worktree());
    String merging = changes.mergingFrom(worktree);
    if (!r.uncommitted() && merging == null) {
      return r.headSha();
    }
    String base = reviewBase(worktree, repo);
    String commit = commit(row, repo, r, merging == null ? List.of(r.headSha()) : List.of(r.headSha(), merging),
        mask(row.getIssueKey() + ": " + Objects.toString(row.getIssueSummary(), "")).text());
    settleMergedBase(row.getId(), repo, worktree, base);
    return commit;
  }

  /**
   * The commit a review compares the run against: the run's base, or the branch a waiting merge brings in when that
   * branch builds on the base, so the review shows the task's own changes and their resolution, not the branch's.
   */
  private String reviewBase(Path worktree, RunRepository repo) throws GitException {
    BranchTip target = repo.mergingBase();
    return target != null && target.sha().equals(changes.mergingFrom(worktree)) ? target.sha() : repo.baseSha();
  }

  /**
   * Records the branch and its commit as the base once the run holds it and it builds on the old base. A branch
   * that went its own way leaves the base as it was: its changes then show as the task's own.
   */
  private boolean settleBase(String id, RunRepository repo, Path worktree, String branch, String sha) throws GitException {
    if (sha == null || sha.equals(repo.baseSha()) && branch.equals(repo.baseBranch())
        || repo.baseSha() != null && !changes.contains(worktree, sha, repo.baseSha())) {
      return false;
    }
    saveBase(id, repo, repo.withBase(new BranchTip(branch, sha)));
    return true;
  }

  private void settleMergedBase(String id, RunRepository repo, Path tree, String sha) throws GitException {
    BranchTip target = repo.mergingBase();
    String branch = target != null && target.sha().equals(sha) ? target.branch() : repo.baseBranch();
    settleBase(id, repo, tree, branch, sha);
  }

  private void saveBase(String id, RunRepository before, RunRepository after) {
    rows.update(id, x -> {
      List<RunRepository> updated = repositories(x).stream().map(r -> {
        if (!r.id().equals(before.id())) return r;
        if (!r.equals(before) && !r.equals(after)) throw stale();
        return after;
      }).toList();
      storeBases(x, updated);
    });
  }

  private static void requirePublicationMode(DevelopmentRunEntity row) {
    Mode mode = Mode.of(row.getMode());
    if (mode == null) {
      throw ProblemException.conflict("Publication unavailable", "Choose a run mode that allows the agent to publish changes.");
    }
  }

  private static ProblemException publicationBusy() {
    return ProblemException.conflict("Agent unavailable", "Return to Review when the current turn has finished.");
  }


  /** Makes the reviewed commit locally. Its SHA is recorded before the push. */
  private String commit(DevelopmentRunEntity row, RunRepository repo, Changes.Review r, List<String> parents,
      String message) {
    Path worktree = Path.of(repo.worktree());
    Path dir;
    try {
      dir = runDir(row.getId());
    } catch (IOException e) {
      throw ProblemException.conflict("Git checkpoint", shown("GateRook could not use the run's private folder: "
          + e.getMessage()));
    }
    Path file = dir.resolve("commit-message.txt");
    try {
      checkRepository(row, repo, Scope.ENTIRE_WORKSPACE);
      writePrivate(file, Changes.message(message));
      return changes.commit(worktree, repo.branch(), r, parents, file);
    } catch (Changes.Stale e) {
      throw ProblemException.conflict("Changed since the review", shown(e.getMessage()));
    } catch (GitException e) {
      throw ProblemException.conflict("Git checkpoint", shown(e.getMessage()));
    } catch (IOException e) {
      throw ProblemException.conflict("Git checkpoint", shown("GateRook could not write the commit message: "
          + e.getMessage()));
    } finally {
      deleteTree(file);
    }
  }

  /**
   * The conflict markers left in a repository where a merge GateRook began waits ({@code file:line}, joined), an
   * empty text when none is left, and {@code null} when no merge waits.
   */
  private String conflictMarkers(Reviewed t) {
    Path worktree = Path.of(t.repo().worktree());
    try {
      if (changes.mergingFrom(worktree) == null) {
        return null;
      }
      List<String> left = changes.conflictMarkers(worktree, t.changes().headSha(), t.changes().treeSha());
      return String.join(", ", left.subList(0, Math.min(left.size(), 10)))
          + (left.size() > 10 ? " and " + (left.size() - 10) + " more" : "");
    } catch (GitException e) {
      throw ProblemException.conflict("Worktree", shown(e.getMessage()));
    }
  }

  /** The plan's warning about changed files in protected places: ten named at most, then how many more. */
  static String protectedPlaces(List<String> paths) {
    int shown = Math.min(10, paths.size());
    return "These changes touch protected places: " + String.join(", ", paths.subList(0, shown))
        + (paths.size() > shown ? " and " + (paths.size() - shown) + " more" : "") + ". They can run code when the "
        + "folder is opened, built or committed, or in CI once the branch is pushed, and they can steer coding "
        + "agents: check them in the diff before publishing.";
  }

  // ── Running ─────────────────────────────────────────────────────────────────────────────────────────────────

  private void open(ActiveRun run, String guidance, AgentSession.Prompt task, List<String> skillIds) {
    try {
      String sessionId = run.session().open();
      synchronized (run) {
        if (active.get(run.id()) != run || run.ending()) return;
        rows.update(run.id(), r -> {
          accounts.rememberSelection(r.getAccountId(), r.getModel(), r.getEffort());
          r.setSessionId(sessionId);
        });
        run.working(clock.instant());
      }
      beforeTurn(run, verified(run.id()));
      // A set may have been disconnected while fetching a base branch or opening the agent session.
      String text = skillIds.isEmpty() ? task.text()
          : skills.snapshot().taskMessage(task.text(), skillIds, run.session().supportsHttpMcp());
      run.session().prompt(new AgentSession.Prompt(guidance + "\n\n" + text, task.attachments(), task.itemId()));
    } catch (SessionException | RuntimeException e) {
      fail(run, e.getMessage());
    }
  }

  /**
   * A resumed run: the conversation opens again and waits for the person's next message; {@code switched}: with
   * another agent or account.
   */
  private void reopen(ActiveRun run, boolean switched) {
    try {
      String sessionId = run.session().open();
      // Read before the messages that wait are recorded, so that the summary holds none of them.
      DevelopmentRunEntity opened = verified(run.id());
      String summary = opened.needsContext() || sameConversation(sessionId, opened.getSessionId()) ? null
          : conversationSummary(opened);
      synchronized (run) {
        if (active.get(run.id()) != run || run.ending()) return;
        String[] earlier = new String[1];
        var reopened = rows.update(run.id(), r -> {
          earlier[0] = r.getSessionId();
          if (switched) accounts.rememberSelection(r.getAccountId(), r.getModel(), r.getEffort());
          r.setSessionId(sessionId);
        });
        if (!reopened.needsContext()) {
          // An agent that couldn't reopen its conversation, or never had one, starts without the task's context.
          if (sameConversation(sessionId, earlier[0])) run.requestReviewReminder();
          else run.requestConversationContext(summary != null ? summary : conversationSummary(reopened));
        }
        if (reopened.getTurboConcurrency() != null && turbo.outstanding(run.id(), reopened.getAgentGeneration()))
          turboReturns.add(run);
        // The messages the person sent while the agent started are the ones it would wait for.
        List<ActiveRun.Queued> waiting = run.takeTurn();
        if (waiting.isEmpty()) {
          run.state(ActiveRun.IDLE, null);
        } else {
          send(run, waiting);
        }
      }
    } catch (SessionException | RuntimeException e) {
      fail(run, e.getMessage());
    }
  }

  private void prompt(ActiveRun run, AgentSession.Prompt prompt) {
    try {
      DevelopmentRunEntity row = verified(run.id());
      if (row.getAgentGeneration() != run.items().generation() || active.get(run.id()) != run || run.ending()) {
        return;
      }
      if (prompt.reviewedBranchAction() && !reviewedTargetsCurrent(run)) {
        run.notice(RunItem.Notice.Level.WARNING, "The reviewed work or target changed. Refresh the branch choices and select the action again.");
        run.turnEnded(new SessionSink.TurnEnd("cancelled", null, null));
        return;
      }
      beforeTurn(run, row);
      if (row.needsContext() && run.claimSwitchContext()) {
        try {
          String summary = row.getSwitchContext();
          if (summary != null && !summary.equals(mask(summary).text())) {
            throw new SessionException("The reviewed summary contains newly protected information. Switch agents "
                + "and review the updated summary before sharing it.");
          }
          if (row.getTurboConcurrency() != null) prompt = new AgentSession.Prompt(
              TurboCode.GUIDANCE + "\n" + prompt.text(), prompt.attachments(), prompt.itemId(), prompt.reviewedBranchAction());
          List<RunRepository> repositories = repositories(row);
          run.session().prompt(FirstMessage.afterSwitch(row.getIssueKey(), repositories,
              run.broker().paths().scratch(), FirstMessage.workflowNotes(notesOf(repositories)), summary, prompt));
        } catch (SessionException e) {
          run.releaseSwitchContext();
          throw e;
        }
        rows.update(run.id(), r -> {
          if (r.getAgentGeneration() == row.getAgentGeneration()) r.contextSent();
        });
      } else if (run.takeConversationContext()) {
        AgentSession.Prompt first = newConversation(run, row, prompt);
        // A slash command goes alone: the context waits for the next ordinary request.
        if (first == prompt) run.requestConversationContext();
        try {
          run.session().prompt(first);
        } catch (SessionException e) {
          run.requestConversationContext();
          throw e;
        }
        if (first != prompt) run.turnCutShortTold();
      } else if (run.takeReviewReminder()) {
        AgentSession.Prompt reminder = FirstMessage.continuation(prompt, run.broker().paths().scratch(),
            run.turnCutShort());
        // The agent needs its original slash command. Keep the reminder for the next ordinary request.
        if (reminder == prompt) run.requestReviewReminder();
        try {
          run.session().prompt(reminder);
        } catch (SessionException e) {
          run.requestReviewReminder();
          throw e;
        }
        if (reminder != prompt) run.turnCutShortTold();
      } else {
        run.session().prompt(prompt);
      }
    } catch (SessionException e) {
      if (run.session().alive()) {
        run.notice(RunItem.Notice.Level.ERROR, shown("The message didn't reach the agent: " + e.getMessage()));
        if (prompt.reviewedBranchAction() && active.get(run.id()) == run) endPublication(run);
        run.state(ActiveRun.IDLE, null);
      } else {
        fail(run, e.getMessage());
      }
    } catch (RuntimeException e) {
      fail(run, e.getMessage());
    }
  }

  /** Verify worktree membership before each turn and snapshot protected places for agents that edit independently. */
  private void beforeTurn(ActiveRun run, DevelopmentRunEntity row) throws SessionException {
    try {
      checkedWorkspace(row);
      if (unseen(row)) {
        protectedBefore.put(run.id(), protectedSnapshot(row));
      } else {
        protectedBefore.remove(run.id());
      }
    } catch (GitException | RuntimeException e) {
      protectedBefore.remove(run.id());
      throw new SessionException(shown("Could not verify the run's repositories: " + e.getMessage()));
    }
  }

  private Map<String, String> protectedSnapshot(DevelopmentRunEntity row) throws GitException {
    List<RunRepository> all = repositories(row);
    if (all.size() == 1) {
      return ProtectedPlaces.snapshot(git, Path.of(row.getWorktree()));
    }
    Map<String, String> snapshot = new LinkedHashMap<>();
    for (RunRepository repo : all) {
      Path tree = Path.of(repo.worktree());
      ProtectedPlaces.snapshot(git, tree).forEach((path, value) -> snapshot.put(tree.getFileName() + "/" + path,
          value));
    }
    return snapshot;
  }

  /**
   * After the turn: a warning names the protected places the agent changed during it, so the person checks them
   * before opening the worktree or handing off.
   */
  private void turnEnded(ActiveRun run, String stopReason) {
    if (active.get(run.id()) == run) endPublication(run, "usage_limit".equals(stopReason));
    if (active.get(run.id()) != run) return;
    try {
      refreshLocalBases(verified(run.id()));
    } catch (RuntimeException e) {
      run.notice(RunItem.Notice.Level.WARNING, shown("Could not verify the task's base branch: " + e.getMessage()));
    }
    Map<String, String> before = protectedBefore.get(run.id());
    if (before == null) {
      return;
    }
    try {
      DevelopmentRunEntity row = verified(run.id());
      checkedWorkspace(row);
      Map<String, String> after = protectedSnapshot(row);
      protectedBefore.put(run.id(), after);
      List<String> changed = ProtectedPlaces.changed(before, after);
      if (!changed.isEmpty()) {
        run.notice(RunItem.Notice.Level.WARNING, unseenChanges(row, changed));
      }
    } catch (GitException | RuntimeException e) {
      run.notice(RunItem.Notice.Level.WARNING, shown("GateRook can't tell what this turn changed in protected "
          + "places: " + e.getMessage()));
    }
  }

  /**
   * Whether the run's agent changes files without GateRook seeing each change: Codex in Edit, which applies them in its
   * sandbox; Claude Code in Edit, whose sandbox runs commands without asking and guards protected places only by their
   * exact names; any agent in Bypass.
   */
  static boolean unseen(DevelopmentRunEntity row) {
    return Mode.BYPASS.id().equals(row.getMode()) || Mode.EDIT.id().equals(row.getMode())
        && ("codex".equals(row.getAgent()) || "claude-code".equals(row.getAgent()));
  }

  /**
   * The warning about protected places that changed in a turn, ten named at most. In Edit the person may have
   * approved some of them, so it doesn't say that none asked.
   */
  static String unseenChanges(DevelopmentRunEntity row, List<String> changed) {
    String agent = AgentCatalog.find(row.getAgent()).map(AgentSpec::name).orElse(row.getAgent());
    int shown = Math.min(10, changed.size());
    String named = String.join(", ", changed.subList(0, shown)) + (changed.size() > shown ? " and "
        + (changed.size() - shown) + " more" : "");
    String what = Mode.BYPASS.id().equals(row.getMode())
        ? " changed protected places without asking: " + named + ". With Bypass permissions GateRook can't stop that"
        : " changed protected places in this turn: " + named + ". Not every such change asks you in this mode";
    return agent + what + "; check them in the diff before you continue the run, open the worktree or publish changes.";
  }

  private void fail(ActiveRun run, String error) {
    String message = shown(error);
    if (active.get(run.id()) != run || run.ending()) {
      return;
    }
    run.notice(RunItem.Notice.Level.ERROR, message == null ? "The agent could not start." : message);
    run.items().flush();
    run.state(ActiveRun.FAILED, message);
    AgentSession session = run.session();
    if (session != null) {
      session.close();
    }
    ended(run);
  }

  /** Stops an active run's program and waits for it: the run is stopped and its tokens revoked when this returns. */
  private void stopActive(ActiveRun run) {
    stopActive(run, ActiveRun.STOPPED);
  }

  /** Ends the run's program, whose end moves the run to {@code state}: nothing reads another state in between. */
  private void stopActive(ActiveRun run, String state) {
    synchronized (run) {
      run.end(state);
    }
    closeEndedRun(run, state);
  }

  private void closeEndedRun(ActiveRun run, String state) {
    if (browser != null) browser.releasePersonalControls(run);
    turbo.cancel(run);
    turboReturns.remove(run);
    // Closing the program may wait for a callback that takes the run lock.
    AgentSession session = run.session();
    if (session != null) session.close();
    if (active.get(run.id()) == run) {
      // The program never started, or ended without saying so.
      run.state(state, null);
      ended(run);
    }
  }

  /** Build exact native Git commands from verified memberships and local refs. */
  private List<WorktreeGit> worktreeGit(ActiveRun run) {
    synchronized (lock(run.id())) {
      DevelopmentRunEntity row = verified(run.id());
      requireRecipient(run, row, run.items().generation());
      List<RunRepository> repos = repositories(row);
      List<WorktreeGit> result = new ArrayList<>();
      for (RunRepository repo : repos) {
        Path tree = Path.of(repo.worktree());
        try {
          checkedGitWorktree(run.broker().paths().scratch(), repos, repo);
          result.addAll(WorktreeGit.commands(tree, new Worktrees(git).localReviewBranches(tree, repo.branch()).keySet()));
        } catch (GitException e) {
          // A missing, detached or redirected repository supplies no out-of-sandbox commands.
        }
      }
      return List.copyOf(result);
    }
  }

  private void checkedGitWorktree(Path scratch, List<RunRepository> repos, RunRepository repo) throws GitException {
    RunWorkspace.checkLayout(repos, Scope.RECORDED_REPOSITORIES);
    RunWorkspace.check(new Worktrees(git), repo, repos.size() > 1 ? RunWorkspace.workingDirectory(repos) : null,
        Checkout.RUN_BRANCH);
    List<Path> writable = new ArrayList<>(repos.stream().map(r -> Path.of(r.worktree())).toList());
    if (scratch != null) writable.add(scratch);
    changes.checkNativeGit(Path.of(repo.worktree()), writable);
  }

  /** Recheck the live identity, checkout, working tree and target on either side of the person's one-time decision. */
  private String gitRevision(ActiveRun run, WorktreeGit invocation) {
    synchronized (lock(run.id())) {
      try {
        DevelopmentRunEntity row = verified(run.id());
        requireRecipient(run, row, run.items().generation());
        List<RunRepository> repos = repositories(row);
        RunRepository repo = repos.stream().filter(r -> Path.of(r.worktree()).equals(invocation.tree()))
            .findFirst().orElse(null);
        Mode mode = Mode.of(row.getMode());
        if (repo == null || mode == null || mode != run.broker().mode()
            || !mask(invocation.command()).text().equals(invocation.command())) return "";
        checkedGitWorktree(run.broker().paths().scratch(), repos, repo);
        String target = invocation.target();
        Path tree = invocation.tree();
        String tip = target == null ? "" : new Worktrees(git).localReviewBranches(tree, repo.branch()).get(target);
        if (tip == null || !WorktreeGit.commands(tree, target == null ? List.of() : List.of(target)).contains(invocation)) {
          return "";
        }
        Changes.Review review = review(row, repo, null, Scope.RECORDED_REPOSITORIES);
        if (review.hooks() != null || invocation.recordsBase()
            && !changes.contains(tree, review.headSha(), tip)) return "";
        GitRunner.Result index = git.run(tree, "--no-replace-objects", "diff", "--cached", "--raw", "--no-abbrev",
            "--no-ext-diff", "-z", "HEAD", "--");
        if (!index.ok() || index.cut()) return "";
        return digest(List.of(repo.id(), repo.branch(), review.headSha(), review.treeSha(), index.out(), tip,
            invocation.command()));
      } catch (GitException | ProblemException e) {
        return "";
      }
    }
  }

  /** Recheck the reviewed work when an agent starts a branch action or requests command permission. */
  private boolean reviewedTargetsCurrent(ActiveRun run) {
    RequestedPublication request = requestedPublications.get(run.id());
    if (request == null || active.get(run.id()) != run || run.ending()) return false;
    try {
      DevelopmentRunEntity row = verified(run.id());
      if (row.getAgentGeneration() != request.generation() || run.items().generation() != request.generation()) return false;
      MergeChecks checks = checking.get(run.id());
      if (checks != null) {
        checkParticipants(checks);
        if (!checks.workspace().current()) return false;
      }
      List<RunRepository> repos = repositories(row);
      for (AgentPublication.Repository selection : request.selections()) {
        RunRepository repo = repos.size() == 1 ? repos.getFirst() : repos.stream()
            .filter(r -> Path.of(r.worktree()).getFileName().toString().equals(selection.worktree())).findFirst().orElseThrow();
        checkedGitWorktree(run.broker().paths().scratch(), repos, repo);
        Changes.Review review = review(row, repo, null, Scope.ENTIRE_WORKSPACE);
        Path tree = Path.of(repo.worktree());
        if (!repo.branch().equals(selection.branch()) || !selection.reviewedTree().equals(review.treeSha())
            || !selection.baseSha().equals(review.baseSha()) || review.hooks() != null) return false;
        // Committing the approved working tree on the approved HEAD is part of the action.
        if (!review.headSha().equals(selection.reviewedHead())
            && (review.uncommitted() || !parentsMatch(tree, review.headSha(), selection.reviewedHead()))) return false;
        Worktrees refs = new Worktrees(git);
        boolean local = selection.prRemote() == null;
        if (local) refs.checkedOut(tree, selection.target());
        Map<String, String> tips = local ? refs.localReviewBranches(tree, repo.branch()) : refs.reviewBranches(tree, repo.branch());
        String tip = tips.get(selection.target());
        if (tip == null) return false;
        // Merges move the target on while the action waits or runs: other agents' into the same branch, and this
        // action's own, also in one repository before the next. It goes on while the target still holds the tip it
        // was bound to; a target that was rewound or rewritten since then stops it.
        if (!tip.equals(selection.targetSha()) && !changes.contains(tree, tip, selection.targetSha())) return false;
        if (!local) {
          String destination = pushTarget(tree);
          GitRemotes.Remote origin = new GitRemotes(git).origin(tree).orElse(null);
          if (origin == null || destination == null || !selection.prRemote().baseRepository().equals(
              origin.host() + "/" + origin.owner() + "/" + origin.repo()) || !selection.prRemote().pushUrlSha256()
              .equals(sha256(destination.getBytes(StandardCharsets.UTF_8)))) return false;
        }
      }
      return requestedPublications.get(run.id()) == request && active.get(run.id()) == run;
    } catch (GitException | RuntimeException e) {
      return false;
    }
  }

  /** Restrict automatic local Git grants to the repositories and local targets selected in this review. */
  static WorktreeGit reviewedGit(List<RunRepository> repos, List<AgentPublication.Repository> selections,
      SessionSink.PermissionAsk ask) {
    if (ask.kind() != RunItem.ToolKind.EXECUTE) return null;
    String cwd = RunWorkspace.workingDirectory(repos).toString();
    for (RunRepository repo : repos) {
      Path tree = Path.of(repo.worktree());
      if (!ask.paths().stream().allMatch(p -> cwd.equals(p) || repo.worktree().equals(p))) continue;
      String folder = repos.size() == 1 ? "." : tree.getFileName().toString();
      for (AgentPublication.Repository selected : selections) {
        if (!folder.equals(selected.worktree()) || !repo.branch().equals(selected.branch())) continue;
        // A PR target identifies a remote ref. It grants no local branch of the same name.
        List<String> branches = selected.prRemote() == null ? List.of(selected.target()) : List.of();
        for (WorktreeGit git : WorktreeGit.commands(tree, branches)) {
          if (git.matches(ask.command())) return git;
        }
      }
    }
    return null;
  }

  private boolean parentsMatch(Path tree, String commit, String expected) throws GitException {
    var parents = git.run(tree, "--no-replace-objects", "show", "--no-patch", "--format=%P", commit, "--");
    return parents.ok() && !parents.cut() && parents.line().equals(expected);
  }

  ActiveRun.Host host() {
    return new ActiveRun.Host() {
      @Override
      public List<WorktreeGit> worktreeGit(ActiveRun run) { return RunService.this.worktreeGit(run); }

      @Override
      public String gitRevision(ActiveRun run, WorktreeGit invocation) { return RunService.this.gitRevision(run, invocation); }

      @Override
      public boolean reviewedTargetsCurrent(ActiveRun run) {
        return RunService.this.reviewedTargetsCurrent(run);
      }

      @Override
      public WorktreeGit reviewedGit(ActiveRun run, SessionSink.PermissionAsk ask) {
        RequestedPublication request = requestedPublications.get(run.id());
        if (request == null) return null;
        DevelopmentRunEntity row = verified(run.id());
        if (row.getAgentGeneration() != request.generation() || run.items().generation() != request.generation()) return null;
        return RunService.reviewedGit(repositories(row), request.selections(), ask);
      }

      @Override
      public void usage(ActiveRun run, String source, String id, RunItem.ModelUsage value, boolean cumulative,
          boolean resumed) {
        if (active.get(run.id()) != run) return;
        tryRecordUsage(run.id(), () -> {
          DevelopmentRunEntity owner = verified(run.id());
          if (owner.getAgentGeneration() == run.items().generation()) {
            usageLedger.record(run.id(), run.items().generation(), owner.getAgent(), source, id, value, cumulative, resumed);
          }
        });
      }

      @Override
      public boolean coreStopping() {
        return coreStopping;
      }

      @Override
      public void commandFinished(ActiveRun run) {
        if (!coreStopping && active.get(run.id()) == run) pendingBaseChecks.add(run);
      }

      @Override
      public void changed(ActiveRun run) {
        RunService.this.changed(run);
      }

      @Override
      public void ended(ActiveRun run) {
        RunService.this.ended(run);
      }

      @Override
      public void turnEnded(ActiveRun run, String stopReason) {
        if ("end_turn".equals(stopReason)) {
          if (browser != null) browser.completeTurn(run);
        } else {
          synchronized (run) {
            if (browser != null) browser.releasePersonalControls(run);
            run.revokeWorkerGrants();
            turbo.cancel(run);
            turboReturns.remove(run);
          }
        }
        RunService.this.turnEnded(run, stopReason);
      }

      @Override
      public void usageLimited(ActiveRun run) {
        MergeChecks checks = checking.get(run.id());
        if (checks != null && active.get(run.id()) == run) {
          checks.verdict().complete(new Verdict(false, "The coordinator reached its usage limit.", run, run.stateSince()));
        }
      }

      @Override
      public void send(ActiveRun run, List<ActiveRun.Queued> messages) {
        RunService.this.send(run, messages);
      }

      @Override
      public boolean steer(ActiveRun run, ActiveRun.Queued message) throws SessionException {
        DevelopmentRunEntity row = verified(run.id());
        if (active.get(run.id()) != run || run.ending() || row.getAgentGeneration() != run.items().generation()) {
          return false;
        }
        AgentSession.Prompt prompt = message.prompt();
        // A resumed session can still owe its context or its review reminder after a slash command.
        boolean context = run.conversationContextPending();
        AgentSession.Prompt input = context ? newConversation(run, row, prompt) : run.reviewReminderPending()
            ? FirstMessage.continuation(prompt, run.broker().paths().scratch(), run.turnCutShort()) : prompt;
        boolean accepted = run.session().steer(input);
        if (accepted && input != prompt) {
          if (context) run.takeConversationContext();
          else run.takeReviewReminder();
          run.turnCutShortTold();
        }
        return accepted;
      }

      @Override
      public void queueChanged(ActiveRun run) {
        if (active.get(run.id()) == run) announce(run);
      }

      @Override
      public void backgroundChanged(ActiveRun run) {
        if (active.get(run.id()) == run) announce(run);
      }
    };
  }

  private void changed(ActiveRun run) {
    synchronized (run) {
      // A late callback must never act on the next agent in this run.
      if (active.get(run.id()) != run) return;
      String state = run.state();
      String waiting = run.waiting();
      String error = run.error() == null ? null : cut(mask(run.error()).text(), 2000);
      boolean over = !ActiveRun.UNFINISHED.contains(state);
      // Read before the transaction: the item writer's lock is never taken inside one, since its flush holds that
      // lock while it waits for the database's only writer.
      long seq = run.items().seq();
      try {
        rows.update(run.id(), r -> {
          r.setState(state);
          r.setWaiting(over ? null : waiting);
          r.setError(error);
          r.setLastSeq(seq);
          if (over && r.getEndedAt() == null) {
            r.setEndedAt(ActiveRun.READY.equals(state) ? r.getUpdatedAt() : clock.instant());
          }
        });
      } catch (ProblemException e) {
        // The row changed outside GateRook: the run stops rather than act on it.
        LOG.warn("Development run {} stopped: its row no longer verifies", run.id());
        if (!run.ending()) {
          run.end(ActiveRun.STOPPED);
          Thread.ofVirtual().start(() -> run.session().close());
        }
      } catch (RuntimeException e) {
        LOG.warn("Development run {}: state {} not stored: {}", run.id(), state, e.getClass().getSimpleName());
      }
      events.changed(run.id(), state, over ? null : waiting, seq);
      if (ActiveRun.IDLE.equals(state) && turboReturns.contains(run)) Thread.ofVirtual().start(() -> wakeTurbo(run));
    }
  }

  /** The endpoints a start of the program gets: the person's selection, the ticket server and the browser. */
  private List<AgentSession.Endpoint> servers(ActiveRun run, List<AgentSession.Endpoint> selected, boolean turboCode) {
    List<AgentSession.Endpoint> all = tickets.endpoints(run, selected, turboCode);
    return browser == null ? all : browser.endpoints(run, all);
  }

  private void ended(ActiveRun run) {
    synchronized (run) {
      if (active.get(run.id()) != run) return;
      turbo.retire(run);
      turboModels.remove(run);
      turboReturns.remove(run);
      tickets.close(run);
      if (browser != null) {
        browser.close(run);
      }
      try {
        // The person's words aren't lost with the run: what still waited stays in the conversation, to send again.
        run.dropQueue().forEach(q -> run.items().notice(q.id(), RunItem.Notice.Level.WARNING,
            "The run ended before this message of yours was sent:\n\n" + q.text()));
        // Stored before the run gives up its place, so a resume that follows numbers its items after these.
        run.items().flush();
      } catch (RuntimeException e) {
        LOG.warn("Development run {}: last items not stored: {}", run.id(), e.getClass().getSimpleName());
      }
      try {
        List<String> held = liveTokens.get(run.id());
        if (held != null && !held.isEmpty()) tokens.revoke(held, "The run ended.");
      } catch (RuntimeException e) {
        LOG.warn("Development run {}: tokens not revoked: {}", run.id(), e.getClass().getSimpleName());
      } finally {
        events.changed(run.id(), run.state(), null, run.items().seq());
        events.forget(run.id());
        protectedBefore.remove(run.id());
        // Publish the vacant slot only after all callbacks and cleanup for this agent are finished.
        synchronized (slots) {
          liveTokens.remove(run.id());
          slots.remove(run.id());
          active.remove(run.id(), run);
          endPublication(run);
        }
        run.released();
      }
    }
  }

  private void flushAll() {
    previews.values().removeIf(p -> p.expiresAt().isBefore(clock.instant()));
    for (ActiveRun run : active.values()) {
      try {
        if (run.items().flush()) {
          synchronized (run) {
            String state = run.state();
            events.changed(run.id(), state, ActiveRun.UNFINISHED.contains(state) ? run.waiting() : null,
                run.items().seq());
          }
        }
      } catch (RuntimeException e) {
        LOG.warn("Development run {}: items not stored: {}", run.id(), e.getClass().getSimpleName());
      }
    }
  }

  // ── Places: how many runs at once ───────────────────────────────────────────────────────────────────────────

  /**
   * Removes an agent account with {@code removal} unless a run of it is starting or running: 409 then. No run of the
   * account takes a place meanwhile. The projects that took the account by default forget it.
   */
  public void removeAccount(String accountId, Runnable removal) {
    synchronized (slots) {
      if (slots.containsValue(accountId)) {
        throw ProblemException.conflict("Account in use", "This account has a run in progress: stop it first.");
      }
      removal.run();
    }
    scopes.forgetAccount(accountId);
  }

  /**
   * Holds a place for a run of {@code account} under {@code key}; 409 when GateRook or the account runs as many as
   * they may at once. A run that waits idle for the person doesn't count: when no place is free, the one idle longest
   * ends its agent's program and gives up its place, and its conversation goes on with the person's next message.
   */
  void reserve(String key, AgentAccounts.Account account) {
    reserve(key, account, null);
  }

  /** A replacement reserves its destination before the current agent gives up its place. */
  private void reserve(String key, AgentAccounts.Account account, String replacing) {
    int limit = perAccount();
    // Each round ends one idle run's program or finds the one it chose busy again. After MAX_ACTIVE rounds every run
    // counts, so the next round either reserves or refuses.
    for (int round = 0; ; round++) {
      // Found outside the slot lock: a run's end takes the run's monitor before it.
      List<ActiveRun> idle = round == 0 || round > MAX_ACTIVE ? List.of() : idleRuns();
      ActiveRun idlest;
      synchronized (slots) {
        if (slots.containsKey(key)) {
          throw ProblemException.conflict("Already starting", "This run is already starting.");
        }
        if (occupied(replacing) < MAX_ACTIVE && held(account, replacing) < limit) {
          slots.put(key, account.id());
          return;
        }
        if (round == 0) continue;
        String problem = capProblem(account, replacing, limit, idle);
        if (problem != null) throw ProblemException.conflict("Too many runs", problem);
        idlest = idlest(account, replacing, limit, idle);
      }
      if (idlest != null && idlest.makeRoom()) {
        LOG.info("Development run {}: its idle agent stopped to make room for another run", idlest.id());
        idlest.notice(RunItem.Notice.Level.INFO, "GateRook closed the agent's program to make room for another run. "
            + "Your next message continues this conversation.");
        closeEndedRun(idlest, ActiveRun.READY);
      }
    }
  }

  /** Why a run of {@code account} couldn't start now, or {@code null}: runs waiting idle make room at the start. */
  String capProblem(AgentAccounts.Account account) {
    int limit = perAccount();
    synchronized (slots) {
      if (occupied(null) < MAX_ACTIVE && held(account, null) < limit) return null;
    }
    List<ActiveRun> idle = idleRuns();
    synchronized (slots) {
      return capProblem(account, null, limit, idle);
    }
  }

  /**
   * Why a run of {@code account} gets no place even once the {@code idle} runs gave up theirs, or {@code null}; under
   * the slot lock. Only runs that start, work or wait for the person's answer count, as the person sees them.
   */
  private String capProblem(AgentAccounts.Account account, String replacing, int limit, List<ActiveRun> idle) {
    int busy = 0;
    long mine = 0;
    for (Map.Entry<String, String> place : slots.entrySet()) {
      if (place.getKey().equals(replacing) || yields(place.getKey(), idle)) continue;
      busy++;
      if (account.id().equals(place.getValue())) mine++;
    }
    if (busy >= MAX_ACTIVE) {
      return busy + " runs are active, the most GateRook runs at once. Stop one to start another.";
    }
    return mine >= limit ? full(mine, account) : null;
  }

  private static String full(long mine, AgentAccounts.Account account) {
    return mine + (mine == 1 ? " run" : " runs") + " of " + account.name() + " " + (mine == 1 ? "is" : "are")
        + " active, the most it runs at once. Stop one to start another.";
  }

  /** The places taken, without the one {@code replacing} gives up; under the slot lock. */
  private int occupied(String replacing) {
    return slots.size() - (replacing != null && slots.containsKey(replacing) ? 1 : 0);
  }

  /** The places {@code account} holds, without the one {@code replacing} gives up; under the slot lock. */
  private long held(AgentAccounts.Account account, String replacing) {
    long mine = slots.values().stream().filter(account.id()::equals).count();
    return replacing != null && account.id().equals(slots.get(replacing)) ? mine - 1 : mine;
  }

  /**
   * The runs that wait idle for the person with nothing in hand, the one idle longest first. Never under the slot
   * lock: each run's monitor is taken, and TurboCode reads the database.
   */
  private List<ActiveRun> idleRuns() {
    return active.values().stream().filter(ActiveRun::vacant)
        // A coordinator whose turn ended still waits for its microagents' results.
        .filter(run -> !turboReturns.contains(run) && !turbo.outstanding(run.id(), run.items().generation()))
        .sorted(Comparator.comparingLong(ActiveRun::stateSince)).toList();
  }

  /**
   * Whether the run holding the place {@code key} is one of the {@code idle} runs and may give it up; under the slot
   * lock.
   */
  private boolean yields(String key, List<ActiveRun> idle) {
    ActiveRun run = active.get(key);
    // A run whose agent the person is switching keeps its place for the switch.
    return run != null && idle.contains(run) && !slots.containsKey("switch:" + key);
  }

  /**
   * The run idle longest whose place a run of {@code account} can take, or {@code null}; under the slot lock. When the
   * account holds all it may, only one of its own runs frees a place for it.
   */
  private ActiveRun idlest(AgentAccounts.Account account, String replacing, int limit, List<ActiveRun> idle) {
    boolean own = held(account, replacing) >= limit;
    return idle.stream().filter(run -> !run.id().equals(replacing) && yields(run.id(), idle)
        && (!own || account.id().equals(slots.get(run.id())))).findFirst().orElse(null);
  }

  private void release(String key) {
    synchronized (slots) {
      slots.remove(key);
    }
  }

  /** The run takes its place: active, with its account and tokens. */
  void adopt(ActiveRun run, String slot, String accountId, List<String> tokenIds) {
    synchronized (slots) {
      slots.remove(slot);
      slots.put(run.id(), accountId);
      active.put(run.id(), run);
      liveTokens.put(run.id(), List.copyOf(tokenIds));
    }
  }

  /** {@code development.runsPerAccount}, 1 to {@link #MAX_ACTIVE}; {@link #RUNS_PER_ACCOUNT} when unset. */
  private int perAccount() {
    return settings.find("development").map(s -> s.value().path("runsPerAccount"))
        .filter(JsonNode::isIntegralNumber).map(JsonNode::asInt).filter(n -> n >= 1 && n <= MAX_ACTIVE)
        .orElse(RUNS_PER_ACCOUNT);
  }

  // ── Attachments ─────────────────────────────────────────────────────────────────────────────────────────────

  /** Validate all attachments before redeeming any grant. */
  private List<SelectedAttachment> chosen(List<MessageAttachment> attachments, List<IssueContext.Image> images) {
    if (attachments.isEmpty() && images.isEmpty()) {
      return List.of();
    }
    if (attachments.size() + images.size() > MAX_ATTACHMENTS) {
      throw ProblemException.unprocessable("Too many attachments", "Attach at most " + MAX_ATTACHMENTS
          + " items to one message, including ticket pictures.", "/attachments");
    }
    Path home = real(paths.home());
    Path person = real(userHome);
    List<SelectedAttachment> out = new ArrayList<>();
    for (IssueContext.Image image : images) {
      out.add(new Picture(image.name(), image.mimeType(), image.data()));
    }
    Set<String> seen = new HashSet<>();
    for (int i = 0; i < attachments.size(); i++) {
      if (attachments.get(i) instanceof MessageAttachment.ClipboardPng png) {
        out.add(screenshot(png.base64(), "/attachments/" + i + "/clipboardPng"));
        continue;
      }
      String token = ((MessageAttachment.Grant) attachments.get(i)).token();
      if (!seen.add(token)) continue;
      String pointer = "/attachments/" + i + "/token";
      Chosen c = peek(token, FileGrants.Purpose.AGENT_FILE).or(() -> peek(token, FileGrants.Purpose.AGENT_FOLDER))
          .orElseThrow(() -> ProblemException.unprocessable("Attachment", "The file choice expired. Choose it "
              + "again.", pointer));
      boolean folder = c.purpose() == FileGrants.Purpose.AGENT_FOLDER;
      Path real;
      try {
        // Folder grants already bind the canonical directory. Never follow a replacement link after the check.
        real = folder ? c.path() : c.path().toRealPath();
      } catch (IOException e) {
        throw ProblemException.unprocessable("Attachment", DisplayPaths.display(c.path(), userHome)
            + " is not there any more.", pointer);
      }
      if (folder && (real.getParent() == null || person.startsWith(real))) {
        throw ProblemException.unprocessable("Attachment", "Choose a folder inside your home folder, not your whole "
            + "home folder or a folder that holds it: the agent could read everything in " + DisplayPaths.display(real,
                userHome) + ".", pointer);
      }
      if (real.startsWith(home) || home.startsWith(real)) {
        throw ProblemException.unprocessable("Attachment", "GateRook's own folder holds its data and keys: it can't "
            + "be attached.", pointer);
      }
      if (folder ? !Files.isDirectory(real) : !Files.isRegularFile(real)) {
        throw ProblemException.unprocessable("Attachment", DisplayPaths.display(real, userHome) + " is not a "
            + (folder ? "folder." : "file."), pointer);
      }
      out.add(new Chosen(token, c.purpose(), real));
    }
    // Reject an oversized draft while its valid grants can still be reused. Copying enforces the limit again.
    long remaining = MAX_ATTACHMENTS_SIZE;
    for (SelectedAttachment file : out) {
      long size;
      try {
        size = file.size();
      } catch (IOException e) {
        throw ProblemException.unprocessable("Attachment", "Choose " + file.name() + " again.", "/attachments");
      }
      if (size > Math.min(remaining, MAX_ATTACHMENT)) throw attachmentTooLarge(file.name());
      remaining -= size;
    }
    return out;
  }

  private static final byte[] PNG_HEADER = HexFormat.of().parseHex("89504e470d0a1a0a0000000d49484452");
  private static final byte[] PNG_END = HexFormat.of().parseHex("0000000049454e44ae426082");

  /** Check the encoded bound before allocation. Recognize PNG framing without inflating untrusted pixels. */
  private static Picture screenshot(String base64, String pointer) {
    if (base64.length() > ((MAX_ATTACHMENT + 2) / 3) * 4) throw attachmentTooLarge("Screenshot.png");
    byte[] bytes;
    try {
      bytes = Base64.getDecoder().decode(base64);
    } catch (IllegalArgumentException e) {
      throw ProblemException.unprocessable("Screenshot", "Paste a PNG image.", pointer);
    }
    if (bytes.length > MAX_ATTACHMENT) throw attachmentTooLarge("Screenshot.png");
    if (bytes.length < 57 || !Arrays.equals(bytes, 0, PNG_HEADER.length, PNG_HEADER, 0, PNG_HEADER.length)
        || !Arrays.equals(bytes, bytes.length - PNG_END.length, bytes.length, PNG_END, 0, PNG_END.length)) {
      throw ProblemException.unprocessable("Screenshot", "Paste a PNG image.", pointer);
    }
    return new Picture(null, "image/png", bytes);
  }

  private static ProblemException attachmentTooLarge(String name) {
    return ProblemException.unprocessable("Attachment too large", name + " is too large: attach files of at "
        + "most 10 MB, 25 MB in one message.", "/attachments");
  }

  /** The real path of a folder of this computer; its absolute path when it can't be resolved. */
  private static Path real(Path folder) {
    try {
      return folder.toRealPath();
    } catch (IOException e) {
      return folder.toAbsolutePath().normalize();
    }
  }

  private Optional<Chosen> peek(String token, FileGrants.Purpose purpose) {
    try {
      return Optional.of(new Chosen(token, purpose, grants.peek(token, purpose)));
    } catch (IllegalArgumentException e) {
      return Optional.empty();
    }
  }

  /**
   * Files are copied into the run's private attachments folder, at most 10 MiB each and 25 MiB a message, and a
   * picture is sent as one; folders become read-only places of the run.
   */
  private List<Attachment> prepare(String id, long generation, PermissionBroker broker, List<SelectedAttachment> chosen) {
    for (SelectedAttachment selection : chosen) {
      if (!(selection instanceof Chosen c)) continue;
      try {
        Path granted = grants.take(c.token(), c.purpose());
        if (c.purpose() == FileGrants.Purpose.AGENT_FOLDER && !granted.equals(c.path())) {
          throw ProblemException.unprocessable("Attachment", "Choose the folder again.", "/attachments");
        }
      } catch (IllegalArgumentException e) {
        throw ProblemException.unprocessable("Attachment", shown(e.getMessage()), "/attachments");
      }
    }
    List<Attachment> out = new ArrayList<>();
    long total = 0;
    Path into = null;
    for (SelectedAttachment selection : chosen) {
      String name = selection.name();
      if (selection instanceof Chosen c && c.purpose() == FileGrants.Purpose.AGENT_FOLDER) {
        out.add(new Attachment(Attachment.Kind.FOLDER, c.path(), name, null));
        continue;
      }
      try {
        if (into == null) {
          into = Files.createTempDirectory(attachmentsDir(privateFolderId(id, generation)), "m");
        }
        Path copy = unique(into, safeName(name));
        long limit = Math.min(MAX_ATTACHMENT, MAX_ATTACHMENTS_SIZE - total);
        if (selection instanceof Picture picture) {
          if (picture.bytes().length > limit) throw attachmentTooLarge(name);
          Files.write(copy, picture.bytes(), StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
          total += picture.bytes().length;
          String display = picture.displayName() == null ? copy.getFileName().toString() : name;
          out.add(new Attachment(Attachment.Kind.IMAGE, copy, display, picture.mimeType(), sha256(picture.bytes())));
          continue;
        }
        MessageDigest digest = sha256Digest();
        long size = copyAtMost(((Chosen) selection).path(), copy, limit, digest);
        if (size < 0) throw attachmentTooLarge(name);
        total += size;
        String image = imageType(copy);
        out.add(new Attachment(image == null ? Attachment.Kind.FILE : Attachment.Kind.IMAGE, copy, name, image,
            image == null ? null : HexFormat.of().formatHex(digest.digest())));
      } catch (IOException | RuntimeException e) {
        deleteTree(into); // the message isn't sent: none of its copies stay and none of its folders is attached
        throw e instanceof IOException ? ProblemException.conflict("Attachment", "GateRook could not copy " + name
            + ": " + shown(e.getMessage())) : (RuntimeException) e;
      }
    }
    out.stream().filter(a -> a.kind() == Attachment.Kind.FOLDER).forEach(a -> broker.paths().attach(a.path()));
    return out;
  }

  /**
   * Copies at most {@code max} bytes; -1, with nothing left behind, for a larger file. {@code from} is the real path
   * checked before: a link put in its place since is not followed.
   */
  private static long copyAtMost(Path from, Path to, long max, MessageDigest digest) throws IOException {
    long n = 0;
    boolean larger = false;
    try (InputStream in = Files.newInputStream(from, LinkOption.NOFOLLOW_LINKS);
        OutputStream out = Files.newOutputStream(to, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE)) {
      byte[] buffer = new byte[64 * 1024];
      int r;
      while ((r = in.read(buffer)) > 0) {
        n += r;
        if (n > max) {
          larger = true;
          break;
        }
        digest.update(buffer, 0, r);
        out.write(buffer, 0, r);
      }
    }
    if (larger) {
      Files.deleteIfExists(to);
      return -1;
    }
    return n;
  }

  /** The warning about pictures of the issue the agent won't get, five named at most; the names are masked. */
  private String leftOutPictures(String key, List<String> names) {
    int shown = Math.min(5, names.size());
    return mask("The agent won't get these pictures of " + key + ": " + String.join(", ", names.subList(0, shown))
        + (names.size() > shown ? " and " + (names.size() - shown) + " more" : "") + ". It gets at most 5 PNG, JPEG, "
        + "GIF or WebP pictures that GateRook could read, each what it says it is and within the size limits. Attach "
        + "one to your message yourself if the agent needs it.").text();
  }

  /** The kind of a PNG, JPEG, GIF or WebP picture from its first bytes, else {@code null}. */
  static String imageType(Path file) throws IOException {
    try (InputStream in = Files.newInputStream(file, LinkOption.NOFOLLOW_LINKS)) {
      return imageType(in.readNBytes(12));
    }
  }

  private static String imageType(byte[] head) {
    int n = head.length;
    if (n >= 8 && (head[0] & 0xff) == 0x89 && head[1] == 'P' && head[2] == 'N' && head[3] == 'G') {
      return "image/png";
    }
    if (n >= 3 && (head[0] & 0xff) == 0xff && (head[1] & 0xff) == 0xd8 && (head[2] & 0xff) == 0xff) {
      return "image/jpeg";
    }
    if (n >= 6 && head[0] == 'G' && head[1] == 'I' && head[2] == 'F' && head[3] == '8') {
      return "image/gif";
    }
    if (n >= 12 && head[0] == 'R' && head[1] == 'I' && head[2] == 'F' && head[3] == 'F' && head[8] == 'W'
        && head[9] == 'E' && head[10] == 'B' && head[11] == 'P') {
      return "image/webp";
    }
    return null;
  }

  /** A plain file name: letters, digits, dots, hyphens and underscores, at most 100. */
  static String safeName(String name) {
    String s = name.replaceAll("[^A-Za-z0-9._-]", "_").replaceAll("^[.]+", "");
    if (s.length() > 100) {
      s = s.substring(s.length() - 100);
    }
    return s.isEmpty() ? "attachment" : s;
  }

  private static Path unique(Path folder, String name) {
    Path p = folder.resolve(name);
    for (int i = 2; Files.exists(p, LinkOption.NOFOLLOW_LINKS); i++) {
      p = folder.resolve(i + "-" + name);
    }
    return p;
  }

  // ── Plumbing ────────────────────────────────────────────────────────────────────────────────────────────────

  private RunView view(DevelopmentRunEntity r) {
    return view(r, approvalCounts(), false);
  }

  private RunView view(DevelopmentRunEntity r, Map<String, Integer> approvals, boolean previewQueue) {
    boolean verified = rows.verified(r);
    ActiveRun current = verified ? active.get(r.getId()) : null;
    // A switch can install the next agent's runtime after the caller reads this row.
    ActiveRun run = current != null && current.items().generation() == r.getAgentGeneration() ? current : null;
    List<RunRepository> all = verified ? repositories(r) : List.of();
    String workspace = verified && r.getWorktree() != null ? RunWorkspace.workingDirectory(all).toString() : null;
    // A switch reviews the version on this row. Show idle only after that row reflects the end of the turn.
    String state = run == null ? r.getState() : run.state();
    if (ActiveRun.IDLE.equals(state)) {
      state = r.getState();
    }
    boolean turboCode = verified && r.getTurboConcurrency() != null;
    long latestSeq = turboCode ? Math.max(r.getLastSeq(), rows.maxSeq(r.getId())) : r.getLastSeq();
    int pendingApprovals = run == null ? 0 : approvals.getOrDefault(r.getId(), 0);
    boolean pendingWork = run != null && ActiveRun.IDLE.equals(state) && !run.ending()
        && (pendingApprovals > 0 || !run.vacant() || (turboCode && pendingWorkers(run, latestSeq)));
    PlanSummary plan = verified ? plan(r.getId()) : null;
    // The desktop remembers a solved reply for this turn, independently of later notices and usage updates.
    Long replySeq = plan != null && plan.done() < plan.total() && (ActiveRun.IDLE.equals(state) || ActiveRun.READY.equals(state))
        ? rows.replySeq(r.getId()) : null;
    return new RunView(r.getId(), r.getConnectionId(), r.getTrackerKind(), r.getIssueKey(), r.getIssueSummary(),
        r.getIssueUrl(), r.getScopeKey(), r.getFolder(), display(r.getFolder()), r.getAgent(), r.getAccountId(),
        verified ? state : "changed", run != null ? run.waiting() : null,
        pendingApprovals, r.getMode(), r.getModel(), r.getEffort(),
        r.getUltraMode(), r.getFastMode(), r.getBranch(),
        r.getBaseBranch(), r.getBaseSha(), workspace, display(workspace), strings(r.getEndpoints()),
        run != null ? (run.error() == null ? null : cut(mask(run.error()).text(), 2000)) : r.getError(),
        run != null ? Math.max(latestSeq, run.items().seq()) : latestSeq, r.getCreatedAt(),
        r.getUpdatedAt(), r.getEndedAt(), r.getVersion(), all, plan, replySeq, r.getAgentGeneration(),
        verified && r.needsContext() && (run == null || !run.switchContextClaimed()),
        run == null ? List.of() : run.queue().stream().map(q -> queued(q, previewQueue, run.sending(q.id()))).toList(),
        run != null && run.session() != null && run.session().stopsSubagents(),
        run != null && run.session() != null && ActiveRun.WORKING.equals(state) && run.session().modePending(),
        run != null && ActiveRun.WORKING.equals(state) && run.takesInput(), run == null ? 0 : run.background(),
        pendingWork, turboCode, turboCode ? r.getTurboConcurrency() : 25,
        verified ? merges.status(r.getId()) : null);
  }

  /** Every worker update advances the run's stored sequence. A refresh for another run can reuse this answer. */
  private boolean pendingWorkers(ActiveRun run, long seq) {
    if (turboReturns.contains(run)) return true;
    WorkerRevision revision = new WorkerRevision(run.id(), run.items().generation(), seq);
    Boolean pending = workerActivity.getIfPresent(revision);
    if (pending != null) return pending;
    try {
      boolean outstanding = turbo.outstanding(run.id(), revision.generation());
      workerActivity.put(revision, outstanding);
      return outstanding;
    } catch (ProblemException e) {
      // An unverifiable worker record must not hide other runs or make this account look free.
      return true;
    }
  }

  private static QueuedView queued(ActiveRun.Queued q, boolean preview, boolean sending) {
    String text = preview ? cut(q.text(), 2000) : q.text();
    return new QueuedView(q.id(), text, q.attachments().stream().map(a -> new QueuedAttachment(
        a.kind().name().toLowerCase(Locale.ROOT), a.name(), a.previewDigest() != null)).toList(), q.at(), q.afterSeq(),
        text.length() < q.text().length(), sending, q.later(), q.gateRook());
  }

  /** The run's latest plan in short (the task page shows it whole), {@code null} until its agent reported one. */
  private PlanSummary plan(String runId) {
    return rows.lastItem(runId, "plan").map(item -> planSummary(item.getPayload())).orElse(null);
  }

  /** A stored plan item's payload ({@code {steps: [{text, status}]}}) in short; {@code null} without a step. */
  static PlanSummary planSummary(String payload) {
    if (payload == null) {
      return null;
    }
    JsonNode steps;
    try {
      steps = JSON.readTree(payload).path("steps");
    } catch (JacksonException e) {
      return null;
    }
    int total = 0;
    int done = 0;
    String current = null;
    String next = null;
    for (JsonNode step : steps) {
      String text = step.path("text").asString("");
      if (text.isBlank()) {
        continue;
      }
      total++;
      switch (step.path("status").asString("")) {
        case "completed" -> done++;
        case "in_progress" -> current = current == null ? text : current;
        default -> next = next == null ? text : next;
      }
    }
    String on = current != null ? current : next;
    return total == 0 ? null : new PlanSummary(done, total, on == null ? null : cut(on, 200));
  }

  /** A path the core keeps as the pages show it: from {@code ~} under the home folder. */
  private String display(String path) {
    try {
      return path == null ? null : DisplayPaths.display(Path.of(path), userHome);
    } catch (InvalidPathException e) {
      return null; // a row changed outside GateRook may hold anything; the list still answers
    }
  }

  /** A text for the person that may name files (git's, the system's): each path under the home folder from ~. */
  private String shown(String text) {
    return DisplayPaths.inText(text, userHome);
  }

  /** Pending approvals of the active runs' tokens, by run. */
  private Map<String, Integer> approvalCounts() {
    Map<String, String> owner = new HashMap<>();
    liveTokens.forEach((run, ids) -> ids.forEach(t -> owner.put(t, run)));
    if (owner.isEmpty()) {
      return Map.of();
    }
    Map<String, Integer> counts = new HashMap<>();
    try {
      for (ApprovalView a : tokens.pending(List.copyOf(owner.keySet()))) {
        String run = owner.get(a.principalId());
        if (run != null) {
          counts.merge(run, 1, Integer::sum);
        }
      }
    } catch (RuntimeException e) {
      LOG.warn("Development runs: approvals not counted: {}", e.getClass().getSimpleName());
    }
    return counts;
  }

  private ActiveRun active(String id) {
    ActiveRun run = active.get(id == null ? "" : id);
    if (run == null) {
      rows.get(id);
      throw ProblemException.conflict("Run not active", "This run isn't running. Its conversation stays as it was.");
    }
    return run;
  }

  private DevelopmentRunEntity verified(String id) {
    DevelopmentRunEntity row = rows.get(id);
    if (!verified(row)) {
      throw RunRows.changedOutside();
    }
    return row;
  }

  /** The row for the desktop app's main process: 404 for an unknown run and for one that doesn't verify. */
  private DevelopmentRunEntity internal(String id) {
    DevelopmentRunEntity row = rows.get(id);
    if (!verified(row)) {
      throw ProblemException.notFound("Run not found", "There is no such run.");
    }
    return row;
  }

  private boolean verified(DevelopmentRunEntity row) {
    return rows.verified(row);
  }

  private Object lock(String id) {
    return locks.computeIfAbsent(id, k -> new Object());
  }

  private Changes.Review review(DevelopmentRunEntity row, RunRepository repo, String selectedPath, Scope scope) {
    if (git == null) {
      throw gitMissing();
    }
    Path worktree = Path.of(repo.worktree());
    Path scratch = null;
    try {
      checkRepository(row, repo, scope);
      scratch = Files.createTempDirectory(runDir(row.getId()), "review-");
      return changes.review(worktree, reviewBase(worktree, repo), scratch, selectedPath);
    } catch (GitException e) {
      throw ProblemException.conflict("Worktree", shown(e.getMessage()));
    } catch (IOException e) {
      throw ProblemException.conflict("Worktree", shown("GateRook could not use the run's private folder: "
          + e.getMessage()));
    } finally {
      deleteTree(scratch);
    }
  }

  private static List<ChangedFile> files(Changes.Review r, String label) {
    String prefix = label.isEmpty() ? "" : label + "/";
    return r.files().stream().map(f -> file(f, prefix)).toList();
  }

  private static ChangedFile file(Changes.File f, String prefix) {
    return new ChangedFile(prefix + f.path(), f.from() == null ? null : prefix + f.from(), f.status(), f.insertions(),
        f.deletions(), f.binary(), guarded(f.path()) || f.from() != null && guarded(f.from()));
  }

  /** Whether a path git names from the worktree's top is in a protected place; one that can't be read is. */
  static boolean guarded(String path) {
    try {
      return PathPolicy.guarded(Path.of(path));
    } catch (InvalidPathException e) {
      return true;
    }
  }

  private static IssueRef ref(DevelopmentRunEntity row) {
    return new IssueRef(row.getConnectionId(), row.getIssueKey());
  }

  /** Revokes the tokens the row names; a failure is logged, never shown. */
  private void revoke(DevelopmentRunEntity row, String reason) {
    List<String> ids = ids(row.getTokenIds());
    if (ids.isEmpty()) {
      return;
    }
    try {
      tokens.revoke(ids, reason);
    } catch (RuntimeException e) {
      LOG.warn("Development run {}: tokens not revoked: {}", row.getId(), e.getClass().getSimpleName());
    }
  }

  private static List<String> ids(String json) {
    return strings(json);
  }

  private static List<String> strings(String json) {
    List<String> out = new ArrayList<>();
    if (json == null) {
      return out;
    }
    try {
      JSON.readTree(json).forEach(e -> out.add(e.asString()));
    } catch (JacksonException | UnsupportedOperationException e) {
      // Shown as none.
    }
    return out;
  }

  /** The account a run resumes with: its own, still the agent's and verified. */
  private AgentAccounts.Account runAccount(AgentSpec agent, String accountId) {
    try {
      AgentAccounts.Account a = accounts.get(accountId);
      if (a.agent().equals(agent.id()) && a.verified()) {
        return a;
      }
    } catch (ProblemException e) {
      // Removed.
    }
    throw ProblemException.conflict("Account", "The account this run used is no longer one GateRook can use. Start "
        + "a new run.");
  }

  /** The account to run with: the one named (it must be the agent's and verify), else the agent's default. */
  private AgentAccounts.Account account(AgentSpec agent, String accountId, boolean named) {
    if (accountId != null) {
      AgentAccounts.Account a;
      try {
        a = accounts.get(accountId);
      } catch (ProblemException e) {
        if (named) {
          throw ProblemException.unprocessable("Account", "There is no such account.", "/accountId");
        }
        a = null;
      }
      if (a != null && a.agent().equals(agent.id()) && a.verified()) {
        return a;
      }
      if (named) {
        throw ProblemException.unprocessable("Account", "Choose an account of " + agent.name() + ".", "/accountId");
      }
    }
    return accounts.list(agent.id()).stream().filter(AgentAccounts.Account::verified)
        .filter(AgentAccounts.Account::isDefault).findFirst()
        .or(() -> accounts.list(agent.id()).stream().filter(AgentAccounts.Account::verified)
            .filter(AgentAccounts.Account::usual).findFirst())
        .orElseThrow(() -> ProblemException.conflict("No account", agent.name() + " has no account GateRook can "
            + "use."));
  }

  /** A folder of another project or repository setting whose origin is the issue's GitHub repository. */
  private Path remoteMatch(String host, String scope) {
    GitRemotes remotes = new GitRemotes(git);
    Worktrees trees = new Worktrees(git);
    Set<String> seen = new LinkedHashSet<>();
    for (ConnectionView c : trackers.connections()) {
      if (!"connected".equals(c.state())) {
        continue;
      }
      for (TrackerScopes.Settings s : scopes.of(c.id()).values()) {
        for (TrackerScopes.Folder f : s.folders()) {
          if (seen.add(f.path())) {
            try {
              Path path = trees.recordedProject(Path.of(f.path()));
              if (remotes.origin(path).filter(o -> o.is(host, scope)).isPresent()) {
                return path;
              }
            } catch (GitException unavailable) {
              // Unavailable and redirected grants cannot supply a GitHub repository.
            }
          }
        }
      }
    }
    return null;
  }

  private List<EndpointChoice> endpointChoices() {
    return endpoints.get().stream().filter(e -> e.blockedReason() == null)
        .map(e -> new EndpointChoice(e.slug(), e.description(), e.env() == null ? null : e.env().id())).toList();
  }

  private List<String> endpoints(List<String> slugs) {
    if (slugs == null || slugs.isEmpty()) {
      return List.of();
    }
    if (slugs.size() > MAX_ENDPOINTS) {
      throw ProblemException.unprocessable("Too many endpoints", "Give a run at most " + MAX_ENDPOINTS
          + " endpoints.", "/endpoints");
    }
    Set<String> known = new HashSet<>();
    endpointChoices().forEach(e -> known.add(e.slug()));
    Set<String> chosen = new LinkedHashSet<>();
    for (String s : slugs) {
      if (s == null || !known.contains(s)) {
        throw ProblemException.unprocessable("Endpoint", "Choose endpoints from the list.", "/endpoints");
      }
      chosen.add(s);
    }
    return List.copyOf(chosen);
  }

  private static String privateFolderId(String id, long generation) {
    return generation == 0 ? id : id + "-" + generation;
  }

  private Path runDir(String runId) throws IOException {
    return privateFolder("runs", runId);
  }

  /** Where runs keep their scratchpads ({@link RunScratch}); {@code null} when this computer gives them none. */
  private RunScratch scratches() {
    if (paths == null) {
      return null;
    }
    try {
      return RunScratch.system(paths.home());
    } catch (IOException | RuntimeException e) {
      LOG.warn("Development run: no folder for scratchpads: {}", e.getClass().getSimpleName());
      return null;
    }
  }

  /** Makes the run's scratchpad; {@code null}, and the run works without one, when it can't be made. */
  private Path scratch(String runId) {
    RunScratch scratches = scratches();
    try {
      return scratches == null ? null : scratches.create(runId);
    } catch (IOException e) {
      LOG.warn("Development run: no scratchpad for {}: {}", runId, e.getClass().getSimpleName());
      return null;
    }
  }

  /** The run's scratchpad as it was made, also for a run that isn't working; {@code null} when it has none. */
  private Path scratchOf(String runId) {
    RunScratch scratches = scratches();
    return scratches == null ? null : scratches.find(runId);
  }

  /** {@code <home>/agents/attachments/<id>}: copies of what the person attached, read-only for the run. */
  private Path attachmentsDir(String runId) throws IOException {
    return privateFolder("attachments", runId).toRealPath();
  }

  private Path privateFolder(String kind, String runId) throws IOException {
    Path parent = privateParent(paths.home(), kind, true);
    checkedPrivateDirectory(parent.resolve(runId), true);
    // Keep the configured home spelling used by existing agent sessions (for example, a macOS /var home).
    return paths.home().resolve("agents").resolve(kind).resolve(runId);
  }

  /** Resolves the two parents again at cleanup time. The leaf itself can be unlinked without following it. */
  private List<Path> discardParents() {
    try {
      return List.of(privateParent(paths.home(), "runs", false), privateParent(paths.home(), "attachments", false));
    } catch (IOException e) {
      throw ProblemException.conflict("Private folder changed", "Check the task's private folders before discarding "
          + "the run. " + shown(e.getMessage()));
    }
  }

  static Path privateParent(Path home, String kind, boolean create) throws IOException {
    Path agents = checkedPrivateDirectory(home.toRealPath().resolve("agents"), create);
    return checkedPrivateDirectory(agents.resolve(kind), create);
  }

  /** Check existing path components before applying permissions. A Windows junction can also resolve elsewhere. */
  static Path checkedPrivateDirectory(Path expected, boolean create) throws IOException {
    if (Files.exists(expected, LinkOption.NOFOLLOW_LINKS)
        && (!Files.isDirectory(expected, LinkOption.NOFOLLOW_LINKS) || !expected.toRealPath().equals(expected))) {
      throw new IOException("The private folder " + expected.getFileName() + " is missing or redirected.");
    }
    if (create) {
      GatewayPaths.ownerOnlyDirectory(expected);
      if (!expected.toRealPath().equals(expected)) {
        throw new IOException("The private folder " + expected.getFileName() + " is redirected.");
      }
    }
    return expected;
  }

  private static void writePrivate(Path file, String text) throws IOException {
    Files.deleteIfExists(file);
    Files.writeString(file, text, StandardCharsets.UTF_8, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
  }

  /** Deletes a file or a folder with what is in it; links are deleted, never followed. */
  static void deleteTree(Path path) {
    if (path == null || !Files.exists(path, LinkOption.NOFOLLOW_LINKS)) {
      return;
    }
    try {
      if (!Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS)) {
        Files.deleteIfExists(path);
        return;
      }
      Files.walkFileTree(path, new SimpleFileVisitor<>() {
        @Override
        public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
          Files.delete(file);
          return FileVisitResult.CONTINUE;
        }

        @Override
        public FileVisitResult postVisitDirectory(Path dir, IOException e) throws IOException {
          Files.delete(dir);
          return FileVisitResult.CONTINUE;
        }
      });
    } catch (IOException e) {
      LOG.warn("Development run: {} not deleted: {}", path.getFileName(), e.getClass().getSimpleName());
    }
  }

  private static boolean runnable(AgentDetector.Detection found) {
    return found.program() != null && found.state() != AgentDetector.State.MISSING
        && found.state() != AgentDetector.State.TOO_OLD;
  }

  private static ProblemException notInstalled(AgentSpec agent) {
    return ProblemException.unprocessable("Not installed", agent.name() + " isn't installed here in a version "
        + "GateRook runs.", null);
  }

  private static ProblemException gitMissing() {
    return ProblemException.conflict("Git missing", "Git isn't installed on this computer.");
  }

  private static ProblemException discarded() {
    return ProblemException.conflict("Discarded", "This run was discarded: its worktree and branch are deleted.");
  }

  private static ProblemException stale() {
    return ProblemException.conflict("Changed since the review", "The worktree changed since you reviewed it. "
        + "Review the changes again.");
  }

  /** Prefer the selected repository's origin. A single GitHub folder without an origin keeps the issue's scope. */
  private String repositoryName(ConnectionView connection, String scope, Path folder, boolean severalFolders) {
    Optional<GitRemotes.Remote> origin = new GitRemotes(git).origin(folder);
    String fallback = !severalFolders && "github".equals(connection.kind()) && scope != null ? scope
        : Objects.toString(folder.getFileName(), folder.toString());
    return origin.map(o -> o.owner() + "/" + o.repo()).orElse(fallback);
  }

  private static String label(Mode mode) {
    return switch (mode) {
      case ASK -> "Ask me";
      case EDIT -> "Edit in its worktree";
      case BYPASS -> "Bypass permissions";
    };
  }

  /**
   * Remembers {@code modeId} for every new task and returns the id kept. Bypass permissions needs the same confirmation
   * as a run that starts in it: choosing it here is what later tasks use, including in another project or with another
   * agent.
   */
  public String rememberMode(String modeId, String confirm) {
    Mode mode = mode(modeId);
    if (mode == Mode.BYPASS && !CONFIRM_BYPASS.equals(confirm)) {
      throw ProblemException.unprocessable("Confirm Bypass permissions", "Bypass permissions lets the agent act "
          + "without asking, outside its worktree too. Confirm it to use it for new tasks.", "/confirm");
    }
    runMode.remember(mode);
    return mode.id();
  }

  private static Mode mode(String id) {
    Mode mode = Mode.of(id);
    if (mode == null) {
      throw ProblemException.unprocessable("Mode", "Choose ask, edit or bypass.", "/mode");
    }
    return mode;
  }

  private static String model(String model) {
    if (model == null || model.isBlank()) {
      return null;
    }
    if (!AgentModelCatalog.validModel(model)) {
      throw ProblemException.unprocessable("Model", "Name a model the agent knows, such as sonnet.", "/model");
    }
    return model;
  }

  private static String effort(String effort) {
    if (effort == null || effort.isBlank()) {
      return null;
    }
    if (!EFFORTS.contains(effort)) {
      throw ProblemException.unprocessable("Effort", "Choose low, medium, high, xhigh or max.", "/effort");
    }
    return effort;
  }

  private static AgentSession.Settings settings(DevelopmentRunEntity row, Mode mode) {
    return new AgentSession.Settings(mode, row.getModel(), row.getEffort(), row.getUltraMode(), row.getFastMode());
  }

  private static void checkProviderSettings(String agent, Boolean ultraMode, Boolean fastMode) {
    if ("claude-code".equals(agent) || "codex".equals(agent)) return;
    if (fastMode != null) {
      throw ProblemException.unprocessable("Fast mode", "This provider configures speed through its available models.", "/fastMode");
    }
    if (ultraMode != null) {
      throw ProblemException.unprocessable("Ultra mode", "Choose a Claude Code or Codex account for Ultra mode.", "/ultraMode");
    }
  }

  private static String text(String text, int max, String pointer) {
    if (text == null || text.isBlank()) {
      throw ProblemException.unprocessable("Empty", "Write something first.", pointer);
    }
    if (text.length() > max || text.indexOf('\0') >= 0) {
      throw ProblemException.unprocessable("Too long", "Write at most " + max + " characters.", pointer);
    }
    return text;
  }

  private Masker.MaskedText mask(String text) {
    return masker.text(text, new Taint(), MaskPolicy.SECRETS_ONLY);
  }

  private ItemWriter itemWriter(String id, long seq, long generation) {
    return new ItemWriter(id, seq, items, transactions, masker, clock, generation,
        item -> rows.signContextItem(item, generation));
  }

  private static String cut(String text, int max) {
    if (text.length() <= max) return text;
    int end = max - 1;
    if (end > 0 && Character.isHighSurrogate(text.charAt(end - 1))) end--;
    return text.substring(0, end) + "…";
  }
}
