package com.gaterook.core.development;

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
import com.gaterook.core.development.internal.git.PullRequestHost;
import com.gaterook.core.development.internal.git.PullState;
import com.gaterook.core.development.internal.git.Worktrees;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.CloseRules;
import com.gaterook.core.development.internal.run.ItemWriter;
import com.gaterook.core.development.internal.run.PipelineRows;
import com.gaterook.core.development.internal.run.PipelineRules;
import com.gaterook.core.development.internal.run.ProtectedPlaces;
import com.gaterook.core.development.internal.run.ReviewFindings;
import com.gaterook.core.development.internal.run.RunDocument;
import com.gaterook.core.development.internal.run.RunEvents;
import com.gaterook.core.development.internal.run.RunPrograms;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.run.RunTokens;
import com.gaterook.core.development.internal.run.RunWorkspace;
import com.gaterook.core.development.internal.run.RunWorkspace.Checkout;
import com.gaterook.core.development.internal.run.RunWorkspace.Scope;
import com.gaterook.core.development.internal.run.Stage;
import com.gaterook.core.development.internal.run.StageReports;
import com.gaterook.core.development.internal.run.StageRows;
import com.gaterook.core.development.internal.run.WorkProfiles;
import com.gaterook.core.development.internal.session.AgentModelCatalog;
import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.development.internal.session.AgentSession.Attachment;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.AgentSession.SessionException;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.development.internal.session.SessionSink;
import com.gaterook.core.development.internal.tracker.TrackerScopes;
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
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataAccessException;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionException;
import org.springframework.transaction.support.TransactionTemplate;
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
 * interrupting a turn, stopping and resuming the run. The person reviews what the run changed and hands it off
 * through GateRook, asks the current agent to merge or open a pull request in chat, or discards it.
 * Everything a request names is an id the core knows or a value it checks; paths come from the core's own records,
 * never from the request.
 */
public class RunService {

  private VerificationEvidence verificationEvidence;

  public void useVerificationEvidence(VerificationEvidence evidence) {
    this.verificationEvidence = Objects.requireNonNull(evidence);
  }

  /** Internal, verified inputs for the isolated executor. The repository paths never come from a caller. */
  public record VerificationRepository(String id, Path worktree, String tree) {}
  public record TddAnchor(String plan, String tree, Map<String,String> repositories) {}

  public record VerificationTarget(String tree, String workProfile, int round, String mode, String state,
      List<VerificationRepository> repositories, List<String> criteria, Map<String,String> criterionLabels,
      List<VerificationRequirements.Obligation> obligations, TddAnchor tddAnchor, List<VerificationPlanCase> plannedChecks) {}

  public VerificationTarget verificationTarget(String id) {
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = stagesChecked(row);
      worktreeOf(row);
      return verificationTarget(row, p, reviewed(row, false));
    }
  }

  private DevelopmentRunEntity verificationActor(RunTickets.Access access) {
    DevelopmentRunEntity row = access.verifiedRun();
    PipelineRows.Pipeline p = stagesChecked(row);
    if (access.role() != RunTickets.Role.MAIN || p == null || p.workProfile() == null
        || !(p.stage() == Stage.IMPLEMENTATION || p.stage() == Stage.CHECKS && "verification".equals(p.waiting()))) {
      throw ProblemException.conflict("Task verification", "Checks are available to the implementer during implementation and verification.");
    }
    return row;
  }

  public VerificationEvidence.AgentView verificationForAgent(RunTickets.Access access) {
    synchronized (access.activeRun()) {
      verificationActor(access);
      return verificationEvidence.agentView(access.runId());
    }
  }

  public VerificationEvidence.Observation checkForAgent(RunTickets.Access access, VerificationEvidence.Request request) {
    synchronized (access.activeRun()) {
      var row = verificationActor(access);
      if (Mode.of(row.getMode()) == Mode.PLAN || "manual-content".equals(request.recipe())) {
        throw ProblemException.conflict("Task verification", "Use an executable recipe with editing permissions. A human inspection cannot be recorded by an agent.");
      }
      if ("agent-content".equals(request.recipe()) && verificationTarget(access.runId()).obligations().stream()
          .noneMatch(o -> o.repository().equals(request.repository()) && o.selector().equals(request.selector())
              && Set.of("manual-content", "markdown-links").contains(o.recipe()))) {
        throw ProblemException.conflict("Text review", "Inspect a changed text document required by this task.");
      }
    }
    var prepared = verificationEvidence.prepareCheck(access.runId(), request, true);
    access.authorizeVerification(prepared);
    boolean background = !request.phase().equals("baseline")
        && (request.recipe().startsWith("maven-") || request.recipe().startsWith("npm-"));
    var result = verificationEvidence.execute(access.runId(), prepared.id(), prepared.tree(), background, () -> {
      synchronized (access.activeRun()) {
        try {
          return prepared.mode().equals(verificationActor(access).getMode());
        } catch (ProblemException inactive) {
          return false;
        }
      }
    }, completed -> agentCheckFinished(access, completed, true));
    if (!background) agentCheckFinished(access, result, false);
    return VerificationEvidence.observe(result);
  }

  private void agentCheckFinished(RunTickets.Access access, VerificationEvidence.Check result, boolean notify) {
    ActiveRun run = access.activeRun();
    synchronized (run) {
      if (active.get(run.id()) != run || run.ending()) return;
      var row = access.verifiedRun();
      var p = stagesChecked(row);
      if (p == null || p.round() != result.round() || p.workProfile() == null) return;
      boolean checking = p.stage() == Stage.CHECKS && "verification".equals(p.waiting());
      if (checking && "product-failure".equals(result.outcome()) && !"red".equals(result.phase()) && p.round() < p.limit()) {
        var next = pipelines.update(row, q -> q.at(Stage.IMPLEMENTATION, null).nextRound());
        beginWork(row, next.round());
        stageItem(run, Stage.IMPLEMENTATION, "The agent is correcting a failed check", result.diagnostic(), "warning");
        tellAgent(run, "Fix the failed check on " + result.selector() + " and rerun it. " + FirstMessage.profileWork(p.workProfile()));
      } else if (notify && (checking || p.stage() == Stage.IMPLEMENTATION) && !"expected-red".equals(result.outcome())) {
        tellAgent(run, "The " + result.recipe() + " check finished: " + result.outcome()
            + ". Read get_verification and continue from the observed result.");
      }
    }
  }

  private VerificationTarget verificationTarget(DevelopmentRunEntity row, PipelineRows.Pipeline p,
      List<Reviewed> checked) {
    StageRows.Found file = stageRows.find(row);
    if (!file.verified()) throw RunRows.changedOutside();
    Map<String,String> labels = new java.util.LinkedHashMap<>();
    List<String> criteria = localCriteria(file);
    StageRows.Result brief = latestDone(file, Stage.BRIEF);
    if (brief != null) brief.report().path("criteria").forEach(c -> labels.put(criterionId(c), c.asString()));
    else labels.put("task", mask(Objects.toString(row.getIssueSummary(), "Ticket acceptance")).text());
    List<VerificationPlanCase> planned = plannedChecks(file);
    for (VerificationPlanCase c : planned) {
      String subject = c.criteria().stream().map(labels::get).filter(Objects::nonNull).collect(java.util.stream.Collectors.joining(", "));
      labels.put(c.id(), subject.isEmpty() ? c.label() : c.label() + " — " + subject);
    }
    List<VerificationRequirements.Obligation> obligations = criteria.isEmpty() || p == null || p.workProfile() == null
        ? List.of() : checked.stream().flatMap(r -> VerificationRequirements.scope(r.repo().id(),
            Path.of(r.repo().worktree()), r.changes(), criteria.getFirst(), git).stream()).toList();
    return new VerificationTarget(localFingerprint(checked, false), p == null || p.workProfile() == null ? "legacy"
        : p.workProfile(), p == null ? 1 : p.round(), row.getMode(), row.getState(),
        checked.stream().map(r -> new VerificationRepository(r.repo().id(), Path.of(r.repo().worktree()),
            r.changes().treeSha())).toList(), criteria, Map.copyOf(labels), obligations, tddAnchor(file), planned);
  }

  private static TddAnchor tddAnchor(StageRows.Found file) {
    StageRows.Result anchor = file.latest(Stage.TEST_PLAN, "anchor");
    StageRows.Result plan = latestDone(file, Stage.TEST_PLAN);
    if (anchor == null || plan == null || anchor.report() == null
        || anchor.report().path("planVersion").asInt() != plan.round()) return null;
    JsonNode record = anchor.report();
    Map<String,String> repos = new java.util.LinkedHashMap<>();
    for (var member : record.path("repositories").properties()) repos.put(member.getKey(), member.getValue().asString());
    return new TddAnchor(record.path("plan").asString(), record.path("tree").asString(), Map.copyOf(repos));
  }

  /** Freeze the exact source available to this plan before the primary session can write. */
  private void captureTddAnchor(DevelopmentRunEntity row) {
    StageRows.Found file = stageRows.find(row);
    StageRows.Result plan = file.verified() ? latestDone(file, Stage.TEST_PLAN) : null;
    if (plan == null) throw RunRows.changedOutside();
    List<Reviewed> repos = reviewed(row, false);
    ObjectNode record = JsonNodeFactory.instance.objectNode();
    record.put("tree", localFingerprint(repos, false)).put("planVersion", plan.round());
    record.put("plan", digest(List.of(row.getId(), plan.round(), plan.report(), record.path("tree").asString())));
    ObjectNode members = record.putObject("repositories");
    for (Reviewed repo : repos) members.put(repo.repo().id(), repo.changes().treeSha());
    Instant at = clock.instant();
    stageRows.put(row.getId(), Stage.TEST_PLAN, plan.round(), "anchor", "done", record, null, at, at);
  }

  private static String criterionId(JsonNode criterion) {
    return "c-" + sha256(criterion.asString().getBytes(StandardCharsets.UTF_8)).substring(0, 12);
  }

  private static List<VerificationPlanCase> plannedChecks(StageRows.Found file) {
    StageRows.Result plan = latestDone(file, Stage.TEST_PLAN);
    return VerificationPlanCase.local(plan == null ? null : plan.report(), criterionIds(file));
  }

  private static List<String> tddSlices(StageRows.Found file) {
    List<VerificationPlanCase> cases = plannedChecks(file);
    return cases.isEmpty() ? localCriteria(file) : cases.stream().filter(c -> "tdd".equals(c.method()))
        .map(VerificationPlanCase::id).toList();
  }

  private static List<String> localCriteria(StageRows.Found file) {
    List<VerificationPlanCase> cases = plannedChecks(file);
    if (!cases.isEmpty()) return cases.stream().map(VerificationPlanCase::id).toList();
    List<String> all = criterionIds(file);
    StageRows.Result plan = latestDone(file, Stage.TEST_PLAN);
    if (plan == null || !plan.report().has("planVersion")) return all;
    Set<String> local = new java.util.LinkedHashSet<>();
    for (JsonNode c : plan.report().path("cases")) {
      if ("local".equals(c.path("where").asString())) {
        for (JsonNode n : c.path("criteria")) {
          if (n.asInt() > 0 && n.asInt() <= all.size()) local.add(all.get(n.asInt() - 1));
        }
      }
    }
    return List.copyOf(local);
  }

  private static List<String> criterionIds(StageRows.Found file) {
    StageRows.Result brief = latestDone(file, Stage.BRIEF);
    List<String> ids = new ArrayList<>();
    if (brief != null) {
      brief.report().path("criteria").forEach(c -> ids.add(criterionId(c)));
    }
    return ids.isEmpty() ? List.of("task") : ids.stream().distinct().toList();
  }

  /** Evidence may finish while its run is stopped. Recovery rechecks the snapshot before consuming it. */
  void verificationChanged(String id, boolean notifyImplementer) {
    ActiveRun run = active.get(id);
    if (run == null) return;
    synchronized (run) {
      if (active.get(id) != run || run.ending()) return;
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = stagesChecked(row);
      if (p == null || p.workProfile() == null) return;
      if ("tdd".equals(p.workProfile()) && p.stage() == Stage.IMPLEMENTATION) {
        notifyReadySlices(run, row, p, notifyImplementer);
      }
      if (p.stage() == Stage.CHECKS && "verification".equals(p.waiting())) {
        startChecks(run, row, false);
      }
      announce(run);
    }
  }

  /** Record each confirmed RED once. A synchronous caller already has the result in the current turn. */
  private void notifyReadySlices(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p, boolean notifyImplementer) {
    if (verificationEvidence == null) return;
    StageRows.Found file = stageRows.find(row);
    if (!file.verified()) throw RunRows.changedOutside();
    StageRows.Result old = result(file, Stage.IMPLEMENTATION, p.round(), "red");
    ObjectNode announced = old == null ? JsonNodeFactory.instance.objectNode() : (ObjectNode) old.report().deepCopy();
    List<String> newlyReady = tddSlices(file).stream().filter(criterion -> !announced.has(criterion)
        && verificationEvidence.redReady(run.id(), criterion, tddAnchor(file))).toList();
    if (newlyReady.isEmpty()) return;
    Instant at = clock.instant();
    newlyReady.forEach(id -> announced.put(id, at.toString()));
    stageRows.put(run.id(), Stage.IMPLEMENTATION, p.round(), "red", "done", announced, null, at, at);
    if ("red".equals(p.waiting())) pipelines.update(row, q -> q.at(Stage.IMPLEMENTATION, null));
    if (notifyImplementer) tellAgent(run, "Observed the intended RED for " + String.join(", ", newlyReady)
        + ". Implement these behaviors. Verify the same assertion at GREEN before submitting the work.");
  }

  /** An endpoint the person may give a run. */
  public record EndpointChoice(String slug, String description, String env) {}

  /**
   * What a run of this issue would be.
   *
   * @param folder       the project's folder, or {@code null} when none is set for the issue's project or repository
   * @param folderDisplay the same as the pages show it: from {@code ~} under the home folder
   * @param folderSource {@code scope} (set for the project) or {@code remote} (a folder whose origin is the issue's
   *                     repository), {@code null} without a folder
   * @param folders      all configured choices, with the effective base branch for each selected folder
   * @param folderIds    the configured folders this run includes, in project order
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
      List<TaskSkills.Skill> skills, int rules, WorkProfiles.Policy workPolicy) {}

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

  /**
   * A run. {@code state}: {@code starting}, {@code working}, {@code idle}, {@code stopped}, {@code failed},
   * {@code interrupted}, {@code handed-off}, {@code discarded}, or {@code changed} when its row no longer verifies;
   * {@code waiting}: {@code permission}, {@code question} or {@code null}; {@code approvals}: requests of the run's
   * endpoint tokens that wait for a person on Approvals; {@code prUrl}: the pull request a hand-off opened;
   * {@code handoff}: what the last hand-off did; {@code seq} is its latest item sequence. {@code folderDisplay} and
   * {@code worktreeDisplay} are {@code folder} and {@code worktree} as the pages show them: from {@code ~} under the
   * home folder. {@code plan} is the agent's latest plan in short, {@code null} until it reported one. {@code queue}
   * holds the person's messages that wait for the agent, the oldest first. {@code stopsSubagents} says that the
   * agent's session stops one of its subagents on the person's word ({@link #stopSubagent}). {@code modePending}
   * says that the agent's turn in progress still runs in another mode than the run's ({@link #applyMode}).
   * {@code takesInput} says that the agent's turn in progress takes the person's messages now, at its next step.
   * {@code pipeline} is the run's place in its nine stages, {@code null} for a run started before GateRook kept them
   * and for one whose stages changed outside GateRook. {@code projectRules} is there only on the run's own page while
   * its retrospective's rule waits for the person.
   */
  public record RunView(String id, String connectionId, String trackerKind, String key, String title, String url,
      String scope, String folder, String folderDisplay, String agent, String accountId, String state, String waiting,
      int approvals, String mode, String model, String effort, String branch, String baseBranch, String baseSha,
      String worktree, String worktreeDisplay, List<String> endpoints, String error, String prUrl,
      HandOffView handoff, long seq, Instant createdAt, Instant updatedAt, Instant endedAt, long version,
      List<RunRepository> repositories, PlanSummary plan, long agentGeneration, boolean needsContext,
      List<QueuedView> queue, boolean stopsSubagents, boolean modePending, boolean takesInput,
      PipelineView pipeline, ProjectRules projectRules, boolean watchingPullRequest) {}

  /**
   * The rules for agents of a run's project while its retrospective's rule waits for the person: how many it has, how
   * many a project keeps, and whether it has the suggested rule already, so the alert says what adding it would do.
   */
  public record ProjectRules(int count, int max, boolean has) {}

  /**
   * A run's place in its stages: the stage it is on, the risk class its brief gave ({@code low}, {@code medium},
   * {@code high} or {@code null} until then), what it waits for from the person ({@code null} when nothing:
   * {@code brief}, {@code plan} or {@code work} that the agent didn't report, {@code approval} of the plan,
   * {@code limit} for a separate session at its usage limit, {@code check} for a check that ended without a verdict,
   * {@code rounds} after the last round of checks allowed), the mode the work takes once the plan is through
   * ({@code null} when the run isn't planning), its round of checks and the last one allowed ({@code limit}), how many
   * stages are done, how many it goes through (the nine less those turned off) and how many the person turned off,
   * with each stage in order.
   */
  public record PipelineView(String stage, String risk, String waiting, String workMode, int round, int limit,
      int done, int total, int skipped, List<StageView> stages, WorkProfiles.Policy workPolicy) {}

  /**
   * A stage of a run. {@code state}: {@code done}, {@code current}, {@code pending} or {@code skipped} (turned off
   * by the person); {@code changeable} says that the person can still turn it on or off. Its latest result, the agent's
   * own words and unverified: {@code summary} in one line, how many {@code rounds} it took, its {@code outcome}
   * ({@code working}, {@code queued}, {@code limited}, {@code done}, {@code ended} without a report, {@code stopped},
   * {@code skipped} for a review, checks or findings the person skipped, or {@code waiting} for the person), when it ended, and the
   * whole masked {@code report} on the run's own page. On Plan review, {@code approvedAt} records the person's
   * approval. Checks sum up their latest round. The run's own page includes completed briefs, plan reviews and results of
   * Implementation, Checks, Findings and Close by round in {@code parts}. A list reads only whether the task closed.
   */
  public record StageView(String id, String state, boolean changeable, String summary, int rounds, String outcome,
      Instant endedAt, JsonNode report, Instant approvedAt, List<PartView> parts) {}

  /**
   * One result of a stage that keeps one per round: the work, a check ({@code part} {@code tests},
   * {@code code-review} or {@code security}) or the findings ({@code main}), with what it left.
   */
  public record PartView(int round, String part, String outcome, String summary, Instant startedAt,
      Instant endedAt, JsonNode report) {}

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

  /** A repository's range of UTF-16 code units in the masked, bounded unified diff. */
  public record RepositoryPatch(String prefix, int offset, int length) {}

  /** Masked contents of a Markdown document linked from a task conversation. */
  public record DocumentView(String text) {}

  /**
   * What the run changed: the worktree as a commit of everything would make it, against the run's base commit.
   *
   * @param treeSha      the tree a hand-off would commit
   * @param diff         the unified diff, masked, cut at 1 MiB ({@code truncated})
   * @param masked       how many values that look like secrets the diff shows masked
   * @param uncommitted  whether the worktree differs from its last commit
   * @param commitsAhead commits in the current checkout since the run's base
   */
  public record DiffView(String runId, String baseSha, String headSha, String treeSha, List<ChangedFile> files,
      int insertions, int deletions, String diff, boolean truncated, int masked, boolean uncommitted,
      int commitsAhead, List<RepositoryPatch> repositoryPatches) {}

  /** One changed file and its masked patch, bounded independently of the combined review. */
  public record FileDiffView(ChangedFile file, String diff, boolean truncated, int masked) {}

  /**
   * What a hand-off would do, for the person to check and confirm with {@code headSha} and {@code treeSha}.
   *
   * @param repository     the origin as {@code host/owner/repo}, or {@code null} when it isn't in a form GateRook reads
   * @param pullRequestVia how GateRook would open the pull request: {@code connection} (a GitHub connection of
   *                       GateRook's), {@code cli} (the GitHub CLI), {@code page} (the compare page the app opens),
   *                       {@code open} (a hand-off opened it already) or {@code null} (none: push only)
   * @param commitMessage  the suggested commit message, masked
   * @param summary        the agent's last message, masked: the suggested comment on the issue
   * @param moves          what may be done to the issue; the preferred one is the connection's setting when the
   *                       tracker offers it now
   * @param secrets        how many values in the changes look like secrets
   * @param problems       what keeps the hand-off from being confirmed now
   * @param comment        whether to comment on the issue, as the connection's settings say
   * @param worklog        whether to log the run's time on the issue, as they say; {@code null} for a tracker that
   *                       logs no work
   * @param pullRequestBody the suggested description of the pull request: the summary, then {@code Fixes #12} for a
   *                       GitHub issue when the settings say so; masked
   */
  public record HandOffPlan(String runId, String headSha, String treeSha, String branch, String baseBranch,
      String repository, String pullRequestVia, String pullRequestUrl, String commitMessage, String summary,
      List<HandOffMove> moves, List<ChangedFile> files, int insertions, int deletions, boolean uncommitted,
      int commitsAhead, int secrets, List<String> warnings, List<String> problems, boolean comment, Boolean worklog,
      String pullRequestBody, List<RepositoryPlan> repositories, String localMergeHeadSha, List<String> localMergeProblems) {}

  public record RepositoryPlan(String id, String folderDisplay, String branch, String baseBranch, String repository,
      String pullRequestVia, String pullRequestUrl, boolean changed, List<String> pushDestinations,
      String defaultTarget, List<String> suggestedTargets, Map<String, String> targetBranches,
      boolean localMergeChanged, Map<String, String> localTargetBranches, boolean pullRequestPending,
      boolean merging) {

    // Expose the display order as arrays because JSON object keys can be reordered by clients.
    public List<String> getTargetBranchOrder() {
      return List.copyOf(targetBranches.keySet());
    }

    public List<String> getLocalTargetBranchOrder() {
      return List.copyOf(localTargetBranches.keySet());
    }
  }

  public record BranchTip(String branch, String sha) {}

  /**
   * A merge GateRook made of one repository's work into a local branch: the merge commit and the checkout it moved
   * forward (else {@code null}), or the files that conflict with the target, where nothing was changed.
   */
  public record LocalMerge(String id, String folderDisplay, String branch, String target, String sha, String checkout,
      List<String> conflicts) {}

  /** The run after a merge into local branches, and each repository's merge. */
  public record Merged(RunView run, List<LocalMerge> merges) {}

  /**
   * A branch GateRook brought into one repository of the run: the merge commit now checked out, else the files it left
   * with conflict markers, and {@code null} with none when the task had the branch already.
   */
  public record BroughtIn(RunView run, String id, String target, String sha, List<String> conflicts) {}

  /** A durable per-repository result. A prepared commit is recorded before the first push. */
  public record RepositoryHandOff(String id, String folderDisplay, String branch, String commitSha,
      String pullRequestUrl, String compareUrl, String via, boolean pushed) {}

  /**
   * What a hand-off did.
   *
   * @param via        as {@link HandOffPlan#pullRequestVia}
   * @param compareUrl the compare page the desktop app opens when no pull request could be opened here
   * @param moved         the issue's move, or {@code null} when it was left as it was
   * @param loggedSeconds the work logged on the issue, or {@code null} for none
   */
  public record HandOffView(String commitSha, String branch, String pullRequestUrl, String compareUrl, String via,
      boolean commented, String moved, List<String> warnings, Instant at, Long loggedSeconds,
      List<RepositoryHandOff> repositories, boolean partial, boolean issueUpdatesStarted) {
    public HandOffView {
      repositories = repositories == null ? List.of() : List.copyOf(repositories);
    }
  }

  /**
   * A hand-off done: the run, what it did, and how many secrets were masked in the commit message, the pull request's
   * description and the comment.
   */
  public record HandedOff(RunView run, HandOffView handoff, int masked) {}

  /** A request of the run's tokens that waits for a person on Approvals. */
  public record ApprovalRow(String id, String tool, String endpoint, String env, String connection, String summary,
      Instant createdAt, Instant expiresAt) {}

  /** A task the sidebar can open by its ticket system and issue key. */
  public record ActiveTask(String connectionId, String key, String title) {}

  /** Runs that wait for the person and distinct tasks in progress or awaiting review, newest first. */
  public record Summary(int attention, List<ActiveTask> activeTasks) {}

  /** The confirmation a Bypass permissions run needs. */
  public static final String CONFIRM_BYPASS = "bypass-permissions";
  /** A run whose work the person handed off. */
  public static final String HANDED_OFF = "handed-off";
  /** A run the person discarded: its worktree and branch are deleted. */
  public static final String DISCARDED = "discarded";

  static final Duration PREVIEW_TTL = Duration.ofMinutes(15);
  static final int MAX_MESSAGE = 100_000;
  static final int MAX_ANSWER = 10_000;
  static final int MAX_DESCRIPTION = 20_000;
  static final int MAX_ENDPOINTS = 20;
  /** Previews whose pictures are kept for their start; an older one has to be opened again. */
  static final int MAX_PREVIEWS_WITH_IMAGES = 4;
  /** Runs active at once, whatever their account. */
  static final int MAX_ACTIVE = 10;
  /** Runs of one account active at once, unless {@code development.runsPerAccount} says otherwise. */
  static final int RUNS_PER_ACCOUNT = 3;
  static final int MAX_ATTACHMENTS = 10;
  static final long MAX_ATTACHMENT = 10L * 1024 * 1024;
  static final long MAX_ATTACHMENTS_SIZE = 25L * 1024 * 1024;
  static final int MAX_COMMIT_MESSAGE = 10_000;
  static final int MAX_COMMENT = 20_000;
  static final int MAX_PULL_REQUEST_BODY = 65_000;
  static final int MAX_SUMMARY = 4_000;
  /** The protocol whose conversation another app may go on with while the run isn't running, read by catch-up. */
  private static final String CATCH_UP_PROTOCOL = "codex-app-server";
  private static final Set<String> RESUMABLE = Set.of(ActiveRun.READY, ActiveRun.STOPPED, ActiveRun.FAILED,
      ActiveRun.INTERRUPTED, HANDED_OFF);
  private static final Set<String> EFFORTS = Set.of("low", "medium", "high", "xhigh", "max");
  private static final Logger LOG = LoggerFactory.getLogger(RunService.class);
  private static final String NO_SCRATCH = "GateRook couldn't make this task's scratchpad in the system's temporary "
      + "folder, so the browser's pictures aren't kept and pictures for the chat go in the worktree.";
  private static final JsonMapper JSON = JsonMapper.builder().build();

  private record Pending(Preview view, Path folder, AgentSpec agent, Instant expiresAt,
      List<IssueContext.Image> images, List<TrackerScopes.Folder> configured, List<TrackerScopes.Folder> targets,
      String configuredBase, boolean allFolders, boolean sensitive, Supplier<List<String>> recommendations) {}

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
  private record MessageDraft(String text, List<SelectedAttachment> attachments, boolean later, boolean gateRook) {

    MessageDraft(String text, List<SelectedAttachment> attachments) {
      this(text, attachments, false, false);
    }

    MessageDraft(String text, List<SelectedAttachment> attachments, boolean later) {
      this(text, attachments, later, false);
    }

    /** GateRook's own message, which resumes a run that isn't running and changes none of its stages. */
    static MessageDraft fromGateRook(String text) {
      return new MessageDraft(text, List.of(), false, true);
    }
  }

  /** How a hand-off reached its pull request. */
  private record PullRequest(String url, String compareUrl, String via) {}

  private record Reviewed(RunRepository repo, Changes.Review changes, RepositoryHandOff previous,
      boolean newTree, String pushTarget, GitRemotes.Remote origin) {
    String baseRepository() {
      return origin == null ? null : origin.host() + "/" + origin.owner() + "/" + origin.repo();
    }

    boolean needsPush() {
      return newTree || previous != null && !previous.pushed();
    }

    boolean hasReviewedDelta() {
      return !changes.files().isEmpty();
    }

    /** A hand-off pushed the branch and left the pull request out: opening it is still to do. */
    boolean pullRequestPending() {
      return origin != null && previous != null && previous.pushed() && previous.pullRequestUrl() == null
          && previous.via() == null;
    }

    boolean preparedTreeChanged() {
      return previous != null && !previous.pushed() && newTree;
    }
  }

  private final Trackers trackers;
  private final TrackerScopes scopes;
  private final AgentAccounts accounts;
  private final RunPrograms programs;
  private final GitRunner git;
  private final Changes changes;
  private final RunDiffSnapshots diffSnapshots = new RunDiffSnapshots();
  private final PullRequestHost pullRequests;
  private final Map<String, AgentSession.Factory> factories = new ConcurrentHashMap<>();
  private final RunRows rows;
  private final PipelineRows pipelines;
  /** What each stage of a run left; {@code null} in tests of runs without stages. */
  private final StageRows stageRows;
  /** The separate sessions of runs' stages that work or wait for a session of their account, by run, then role. */
  private final Map<String, Map<RunTickets.Role, StageSession>> stageSessions = new ConcurrentHashMap<>();
  /** A retired role can still be shutting down while the person stops its run. */
  private final Map<StageSession, CompletableFuture<Void>> closingStages = new ConcurrentHashMap<>();
  /** Stage sessions that wait for one of their account's sessions to end, oldest first; it guards their places. */
  private final List<StageSession> waitingForSlot = new ArrayList<>();
  private final Supplier<List<EndpointService.Summary>> endpoints;
  private final RunTokens tokens;
  private final RunTickets tickets;
  /** The runs' browsers; {@code null} where no browser is offered (tests). */
  private final RunBrowser browser;
  private final TaskSkills skills;
  private final TaskSkillRecommender recommender;
  private final FileGrants grants;
  private final SettingStore settings;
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
  private final Map<String, Pending> previews = new ConcurrentHashMap<>();
  private volatile boolean coreStopping;
  private final Map<String, ActiveRun> active = new ConcurrentHashMap<>();
  /** The account of each active run and of each start in progress; guarded by itself, with the two maps below. */
  private final Map<String, String> slots = new HashMap<>();
  /** The endpoint tokens each active run holds. */
  private final Map<String, List<String>> liveTokens = new ConcurrentHashMap<>();
  /** One hand-off, discard or resume of a run at a time. */
  private final Map<String, Object> locks = new ConcurrentHashMap<>();
  /** Runs whose work is being handed off now: no message starts a turn meanwhile. */
  private final Set<String> handingOff = ConcurrentHashMap.newKeySet();
  /** Runs whose conversation in another app is being read now. */
  private final Set<String> catchingUp = ConcurrentHashMap.newKeySet();
  /**
   * Runs Close is done with for good: their task closed, or they were discarded. {@link #followClose()} skips them
   * until GateRook starts again, so what it reads every minute doesn't grow with every task done.
   */
  private final Set<String> closeSettled = ConcurrentHashMap.newKeySet();
  /**
   * What the protected places of a run held when its turn began, by run, for an agent whose changes GateRook doesn't
   * see: Codex in Edit (its sandbox applies them), any agent with Bypass permissions.
   */
  private final Map<String, Map<String, String>> protectedBefore = new ConcurrentHashMap<>();
  private final java.util.concurrent.atomic.AtomicBoolean flushing = new java.util.concurrent.atomic.AtomicBoolean();
  private final ScheduledExecutorService flusher = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("development-run-items").factory());

  /**
   * @param git          git on this computer, or {@code null} when it isn't installed
   * @param pullRequests the GitHub CLI and the compare page, for a hand-off without a GitHub connection
   * @param userHome     the folder the pages show paths from
   * @throws IllegalStateException when an agent GateRook knows has no session for its protocol
   */
  public RunService(Trackers trackers, TrackerScopes scopes, AgentAccounts accounts, RunPrograms programs,
      GitRunner git, PullRequestHost pullRequests, List<AgentSession.Factory> factories, RunRows rows,
      PipelineRows pipelines, StageRows stageRows, DevelopmentRunItemRepository items,
      Supplier<List<EndpointService.Summary>> endpoints,
      RunTokens tokens,
      RunTickets tickets, FileGrants grants, SettingStore settings, Masker masker, RunEvents events, GatewayPaths paths,
      Clock clock, PlatformTransactionManager transactions, Path userHome, TaskSkills skills,
      TaskSkillRecommender recommender, RunBrowser browser, Duration restartWindow, TaskUsageLedger usageLedger) {
    factories.forEach(f -> this.factories.put(f.protocol(), f));
    for (AgentSpec agent : AgentCatalog.all()) {
      if (!this.factories.containsKey(agent.protocol())) {
        throw new IllegalStateException(agent.name() + " has no session for its protocol " + agent.protocol());
      }
    }
    this.trackers = trackers;
    this.scopes = scopes;
    this.accounts = accounts;
    this.programs = programs;
    this.git = git;
    this.changes = git == null ? null : new Changes(git);
    this.pullRequests = pullRequests;
    this.rows = rows;
    this.pipelines = pipelines;
    this.stageRows = stageRows;
    this.items = items;
    this.endpoints = endpoints;
    this.tokens = tokens;
    this.tickets = tickets;
    this.skills = skills;
    this.recommender = recommender;
    this.browser = browser;
    this.grants = grants;
    this.settings = settings;
    this.masker = masker;
    this.events = events;
    this.paths = paths;
    this.clock = clock;
    this.transactions = transactions;
    this.userHome = userHome;
    this.restartWindow = restartWindow;
    this.usageLedger = usageLedger;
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
    }
  }

  /** Called as soon as this core's application context starts closing. */
  public void coreStopping() {
    coreStopping = true;
  }

  /** Ends the programs and revokes their tokens, distinguishing an unfinished turn from an idle conversation. */
  public void shutdown() {
    coreStopping();
    flusher.shutdownNow();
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
    events.close();
  }

  // ── Preview and start ───────────────────────────────────────────────────────────────────────────────────────

  /** What a run of the issue would be, with the account and agent the person chose or the defaults. */
  public Preview preview(String connectionId, String key, String agentId, String accountId, List<String> folderIds,
      Map<String, String> baseBranches, String profile) {
    WorkProfiles.validate(profile);
    previews.values().removeIf(p -> p.expiresAt().isBefore(clock.instant()));
    ConnectionView connection = trackers.connection(connectionId);
    Issue issue = trackers.issue(connectionId, key);
    String scope = trackers.scopeOf(connectionId, issue.key());
    TrackerScopes.Settings set = scope == null ? null : scopes.get(connectionId, scope);
    AgentSpec agent = AgentCatalog.find(agentId != null ? agentId : set == null ? null : set.defaultAgent())
        .orElseThrow(() -> ProblemException.unprocessable("Agent", "Choose one of the agents GateRook knows.",
            "/agent"));
    AgentAccounts.Account account = account(agent, accountId != null ? accountId
        : set != null && set.defaultAccountId() != null ? set.defaultAccountId() : null, accountId != null);
    List<String> problems = new ArrayList<>();
    Path folder = null;
    String source = null;
    List<TrackerScopes.Folder> folders = set == null ? List.of() : set.folders();
    List<TrackerScopes.Folder> selected = selectedFolders(folders, folderIds);
    List<TrackerScopes.Folder> targets = new ArrayList<>();
    List<String> repositoryNames = new ArrayList<>();
    List<String> remoteBranches = List.of();
    if (!selected.isEmpty()) {
      source = "scope";
      targets.addAll(selected);
    } else if (git != null && "github".equals(connection.kind()) && scope != null) {
      Path matched = remoteMatch(GitRemotes.gitHubHost(connection.baseUrl()), scope);
      if (matched != null) {
        source = "remote";
        targets.add(new TrackerScopes.Folder(matched.toString(), set == null ? null : set.baseBranch()));
      }
    }
    List<String> selectedIds = selected.stream().map(TrackerScopes.Folder::id).toList();
    boolean remote = "remote".equals(source);
    if (!(remote ? List.of("remote") : selectedIds).containsAll(baseBranches.keySet())) {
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
        TrackerScopes.Folder target = targets.get(i);
        String override = baseBranches.get(remote ? "remote" : target.id());
        try {
          Path path = trees.recordedProject(Path.of(target.path()));
          repositoryNames.add(repositoryName(connection, scope, path, folders.size() > 1));
          if (remote || override != null) {
            List<String> branches = trees.branches(path).branches();
            if (remote) remoteBranches = branches;
            if (override != null && !branches.contains(override)) {
              throw ProblemException.unprocessable("Base branch", "Choose an available base branch for the folder.",
                  "/baseBranches");
            }
          }
          if (override != null) {
            targets.set(i, new TrackerScopes.Folder(target.path(), override));
          } else if (target.baseBranch() == null) {
            targets.set(i, new TrackerScopes.Folder(target.path(), trees.defaultBranch(path)));
          }
        } catch (GitException e) {
          if (override != null) {
            throw ProblemException.conflict("Base branch unavailable", shown(e.getMessage()));
          }
          problems.add(shown(e.getMessage()));
        }
      }
    }
    folder = targets.isEmpty() ? null : Path.of(targets.getFirst().path());
    String base = targets.isEmpty() ? null : targets.getFirst().baseBranch();
    AgentDetector.Detection found = programs.find(agent);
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
    RunSettings settings = trackers.runSettings(connectionId, false);
    Set<String> wanted = new HashSet<>();
    settings.parts().stream().filter(part -> part.on() && (part.placeholder() == null
        || settings.template().contains("{" + part.placeholder() + "}"))).forEach(part -> wanted.add(part.id()));
    List<String> warnings = new ArrayList<>();
    IssueContext context = IssueContext.NONE;
    try {
      context = trackers.context(connectionId, issue.key(), wanted);
    } catch (ProblemException e) {
      warnings.add("GateRook could not read more of " + issue.key() + " than its title and description: "
          + e.getMessage());
    }
    if (!context.leftOut().isEmpty()) {
      warnings.add(leftOutPictures(issue.key(), context.leftOut()));
    }
    String branch = Worktrees.suggestBranch(issue.key());
    // The project's rules for agents end it: the person sees them in the message and can change it before the start.
    List<TrackerScopes.Rule> rules = set == null ? List.of() : set.rules();
    Masker.MaskedText message = mask(FirstMessage.withRules(FirstMessage.compose(settings.template(),
        FirstMessage.values(issue, context, settings, repositoryNames.isEmpty() ? Objects.toString(scope, "")
            : String.join(", ", repositoryNames), branch, MAX_DESCRIPTION)), scope, rules));
    Map<String, String> resolvedBranches = new HashMap<>();
    targets.forEach(f -> resolvedBranches.put(f.id(), f.baseBranch()));
    List<Trackers.FolderView> choices = trackers.folderViews(set).stream().map(f -> new Trackers.FolderView(f.id(),
        f.folder(), f.folderDisplay(), resolvedBranches.getOrDefault(f.id(), f.baseBranch()))).toList();
    Instant expires = clock.instant().plus(PREVIEW_TTL);
    String id = Ids.next("rp_");
    String recentModel = accounts.recentModels(account.id()).stream().findFirst().filter(value -> !value.isEmpty())
        .orElse(null);
    boolean sensitive = WorkProfiles.sensitive(issue.title() + " " + Objects.toString(issue.description(), ""));
    if ("quick".equals(profile) && sensitive) {
      problems.add("This ticket names a security or shared data boundary. Choose Standard or TDD.");
    }
    Preview view = new Preview(id, connectionId, connection.kind(), issue.key(), issue.title(), issue.url(), scope,
        folder == null ? null : folder.toString(), DisplayPaths.display(folder, userHome), source, base, branch,
        agent.id(), agent.name(), account.id(), account.name(), Mode.EDIT.id(), recentModel, null, message.text(),
        message.outcome().fields(), endpointChoices(), List.copyOf(problems), expires, settings.startStatus(),
        List.copyOf(warnings), context.images().stream().map(i -> new PreviewImage(i.id(), i.name(), i.mimeType(),
            i.data().length, i.data())).toList(), choices, selected.size() == 1 ? selected.getFirst().id() : null,
        selectedIds, remoteBranches, skills.snapshot().catalog(), rules.size(),
        WorkProfiles.policy(profile, WorkProfiles.off(profile, Set.of()), sensitive));
    if (!context.images().isEmpty()) {
      // The pictures wait in memory for the start: only for the newest few previews.
      List<Map.Entry<String, Pending>> holding = previews.entrySet().stream().filter(e -> !e.getValue().images()
          .isEmpty()).sorted(Comparator.comparing(e -> e.getValue().expiresAt())).toList();
      for (int i = 0; i <= holding.size() - MAX_PREVIEWS_WITH_IMAGES; i++) {
        previews.remove(holding.get(i).getKey());
      }
    }
    previews.put(id, new Pending(view, folder, agent, expires, context.images(), selected, List.copyOf(targets),
        set == null ? null : set.baseBranch(), folderIds == null, sensitive, recommendations(view, issue, settings.template(), found)));
    return view;
  }

  private static List<TrackerScopes.Folder> selectedFolders(List<TrackerScopes.Folder> folders, List<String> ids) {
    if (ids == null) return folders;
    if (!ids.isEmpty() && ids.size() <= folders.size()) {
      Set<String> requested = new HashSet<>(ids);
      List<TrackerScopes.Folder> selected = folders.stream().filter(f -> requested.contains(f.id())).toList();
      if (selected.size() == ids.size()) return selected;
    }
    throw ProblemException.unprocessable("Project folders", "Choose one or more distinct folders from this project.",
        "/folderIds");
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

  /** Use only the person's selected, currently verified account for authoring a new issue. */
  AgentCatalog.Launch draftLaunch(String agentId, String accountId) {
    var agent = AgentCatalog.find(agentId).orElseThrow(() ->
        ProblemException.unprocessable("Drafting agent", "Choose an installed drafting agent.", "/agent"));
    var account = account(agent, accountId, true);
    var found = programs.find(agent);
    if (!runnable(found)) throw notInstalled(agent);
    return AgentCatalog.launch(agent, found.program(), accounts.folderFor(account.id()), System.getenv());
  }

  /**
   * Starts the run the person previewed: the worktree, the run and its endpoint tokens, then the agent with the first
   * message ({@code message} as edited, else the suggested one), masked, after GateRook's own instructions, with the
   * issue's pictures the person kept and any local attachments they selected.
   *
   * @param imageIds the ids of the preview's pictures the agent gets, or {@code null} for all of them
   * @param branch   the person's new branch name, or {@code null} to use the suggestion
   * @param confirm  {@link #CONFIRM_BYPASS} for a Bypass permissions run
   * @param stagesOff the ids of the stages the person turned off before the start, or {@code null} for none
   */
  public Sent start(String previewId, String message, String modeId, String model, String effort,
      List<String> endpointSlugs, List<String> imageIds, String confirm, List<String> skillIds, String branch,
      List<MessageAttachment> attachments, List<String> stagesOff, String profile) {
    WorkProfiles.validate(profile);
    Set<Stage> off = WorkProfiles.off(profile, PipelineRules.stages(stagesOff, "/stagesOff"));
    if (branch != null && !Worktrees.validRunBranch(branch)) {
      throw ProblemException.unprocessable("New branch", "Use a valid new branch name, such as feature/issue-42.",
          "/branch");
    }
    Mode workMode = modeId == null ? Mode.EDIT : mode(modeId);
    if (workMode == Mode.BYPASS && !CONFIRM_BYPASS.equals(confirm)) {
      throw ProblemException.unprocessable("Confirm Bypass permissions", "Bypass permissions lets the agent act "
          + "without asking, outside its worktree too. Confirm it to start the run this way.", "/confirm");
    }
    // A run that starts by planning stays in Plan only until its plan is through: the mode chosen is for the work.
    Stage firstStage = PipelineRules.first(off);
    boolean plans = PipelineRules.planning(firstStage);
    Mode mode = plans ? Mode.PLAN : workMode;
    String cleanModel = model(model);
    String cleanEffort = effort(effort);
    String text = message == null || message.isBlank() ? null : text(message, MAX_MESSAGE, "/message");
    List<String> chosen = endpoints(endpointSlugs);
    Pending pending = pending(previewId);
    Preview p = pending.view();
    if (p.workPolicy() != null && !p.workPolicy().workProfile().equals(profile)) {
      throw ProblemException.conflict("Work profile changed", "Refresh the preview for the selected work profile.");
    }
    if ("quick".equals(profile) && pending.sensitive()) {
      throw ProblemException.unprocessable("Review the scope", "This ticket names a security or shared data boundary. Choose Standard or TDD.", "/workProfile");
    }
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
    boolean stillChosen = !pending.configured().isEmpty()
        ? current != null && (pending.allFolders() ? current.folders().equals(pending.configured())
            : current.folders().containsAll(pending.configured()))
        : (current == null || current.folders().isEmpty())
            && Objects.equals(pending.configuredBase(), current == null ? null : current.baseBranch())
            && pending.folder().equals(remoteMatch(GitRemotes.gitHubHost(connection.baseUrl()), p.scope()));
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
        prepared = RunWorkspace.create(worktrees, pending.targets(), p.branch(), branch);
      } catch (GitException e) {
        throw ProblemException.conflict("Worktree", shown(e.getMessage()));
      }
      primary = prepared.repositories().getFirst();
      workingDirectory = RunWorkspace.workingDirectory(prepared.repositories());
      roots = RunWorkspace.roots(prepared.repositories());
      DevelopmentRunEntity draft = new DevelopmentRunEntity(p.connectionId(), p.trackerKind(), p.key(), p.url(),
          p.title(), p.scope(), primary.folder(), pending.agent().id(), account.id(), mode.id(), cleanModel,
          cleanEffort, primary.branch(), primary.baseBranch(), JSON.writeValueAsString(chosen), clock.instant());
      if (profile != null) draft.requireProfilePolicy();
      draft.setBaseSha(primary.baseSha());
      draft.setWorktree(primary.worktree());
      draft.setRepositories(RunWorkspace.encode(prepared.repositories()));
      try {
        scratch = scratch(draft.getId());
        broker = new PermissionBroker(mode, new PathPolicy(workingDirectory, List.of(), roots, scratch));
        broker.stagedPlanning(plans);
        issued = tokens.issue(draft.getId(), Worktrees.slug(p.key()), pending.agent().id(), chosen);
        try {
          firstAttachments = prepare(draft.getId(), 0, broker, selected);
          draft.setTokenIds(JSON.writeValueAsString(issued.tokenIds()));
          // The run and its stages are stored together: a run without them would go on as one started before them.
          row = new TransactionTemplate(transactions).execute(s -> {
            DevelopmentRunEntity inserted = rows.insert(draft);
            if (pipelines.create(inserted.getId(), off, workMode.id(), profile, pending.sensitive()).stage() == Stage.IMPLEMENTATION) {
              beginWork(inserted, 1);
            }
            return inserted;
          });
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
    String guidance = FirstMessage.instructions(p.key(), prepared.repositories(), scratch,
        FirstMessage.stages(off, firstStage, profile))
        + (browser != null && browser.offered() ? "\n\n" + RunBrowser.GUIDANCE : "");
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
          workingDirectory, runDir, accountEnv, new AgentSession.Settings(mode, cleanModel, cleanEffort),
          servers(run, issued.endpoints()), run.broker().paths().readOnly(), null, roots, scratch), run);
      run.session(session);
      if (p.startStatus() != null) {
        moveAtStart(run, p, warnings);
      }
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

  /**
   * A start's one write to the tracker, when the connection's settings name a status: the issue moves there. A move
   * that fails doesn't stop the run: the conversation and the person are told.
   */
  private void moveAtStart(ActiveRun run, Preview p, List<String> warnings) {
    String why;
    try {
      Trackers.Moved moved = trackers.moveTo(new IssueRef(p.connectionId(), p.key()), p.startStatus());
      if (moved.status() != null) {
        run.notice(RunItem.Notice.Level.INFO, moved.moved() ? "GateRook moved " + p.key() + " to " + moved.status()
            + "." : p.key() + " is in " + moved.status() + " already.");
        return;
      }
      why = "no move leads there" + (moved.from() == null ? "" : " from " + moved.from()) + ".";
    } catch (RuntimeException e) {
      // Only the ticket system's own refusals are worded for the person; anything else is named by its kind.
      why = e instanceof ProblemException ? e.getMessage() : "an unexpected error (" + e.getClass().getSimpleName()
          + ").";
    }
    String warning = "GateRook could not move " + p.key() + " to " + p.startStatus() + ": " + why;
    run.notice(RunItem.Notice.Level.WARNING, warning);
    warnings.add(warning);
  }

  // ── Reading ─────────────────────────────────────────────────────────────────────────────────────────────────

  public List<RunView> list() {
    Map<String, Integer> approvals = approvalCounts();
    List<DevelopmentRunEntity> all = rows.all();
    // Read at once for the list: which runs' tasks closed.
    Map<String, StageRows.Result> closes = stageRows.latestOf(all, Stage.CLOSE, MAIN);
    return all.stream().map(r -> view(r, approvals, closes)).toList();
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

  /**
   * The runs that wait for the person, counted as the task page says it, and the tasks the sidebar lists: those with
   * work in progress or a decision of the person's, newest first.
   */
  public Summary summary() {
    Set<String> waiting = new HashSet<>(approvalCounts().keySet());
    List<DevelopmentRunEntity> listed = new ArrayList<>();
    for (DevelopmentRunEntity row : rows.inStates(List.of(ActiveRun.STARTING, ActiveRun.WORKING, ActiveRun.IDLE,
        ActiveRun.READY))) {
      PipelineRows.Found found = rows.verified(row) ? pipelines.find(row) : null;
      if (found == null || !found.verified()) continue;
      if (waitsForPerson(row, found.pipeline())) {
        waiting.add(row.getId());
      }
      listed.add(row);
    }
    // Close's decisions wait for the person after the hand-off too. Only the runs whose stages say so are read, not
    // every task that closed.
    for (String id : pipelines.runsWaiting(Stage.CLOSE, CLOSE_DECISIONS)) {
      DevelopmentRunEntity row = handedOffDecision(id);
      if (row != null) {
        waiting.add(id);
        listed.add(row);
      }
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
   * A question or request of the agent waits for the person, and so does a run between turns, unless separate
   * sessions review its plan or check its work, Close follows the merge or the agent's turns on it, or the agent
   * opens the pull request the person asked for.
   */
  private static boolean waitsForPerson(DevelopmentRunEntity row, PipelineRows.Pipeline p) {
    if (row.getWaiting() != null) {
      return true;
    }
    if (!ActiveRun.IDLE.equals(row.getState()) && !ActiveRun.READY.equals(row.getState())) {
      return false;
    }
    if (p == null) {
      return true;
    }
    if (p.workProfile() != null && ActiveRun.IDLE.equals(row.getState())
        && ("verification".equals(p.waiting()) || "red".equals(p.waiting()))) return false;
    boolean reviewing = p.waiting() == null && (p.stage() == Stage.PLAN_REVIEW || p.stage() == Stage.CHECKS);
    boolean following = p.stage() == Stage.CLOSE && !closeDecision(p.waiting());
    return !reviewing && !following && !WAIT_PUBLISH.equals(p.waiting());
  }

  /** A handed-off run that Close holds for one of the person's decisions; {@code null} for any other. */
  private DevelopmentRunEntity handedOffDecision(String id) {
    DevelopmentRunEntity row;
    try {
      row = rows.get(id);
    } catch (ProblemException e) {
      return null;
    }
    if (!HANDED_OFF.equals(row.getState()) || !rows.verified(row)) {
      return null;
    }
    PipelineRows.Found found = pipelines.find(row);
    PipelineRows.Pipeline p = found.verified() ? found.pipeline() : null;
    return p != null && p.stage() == Stage.CLOSE && closeDecision(p.waiting()) ? row : null;
  }

  private static boolean closeDecision(String wait) {
    return wait != null && CLOSE_DECISIONS.contains(wait);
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

  /**
   * The compare page or pull request a hand-off left for the desktop app to open; 404 when there is none. A pull request
   * opened since from the compare page is the one Close found on that repository.
   */
  public String handOffUrl(String id, String folderId, boolean pullRequest) {
    DevelopmentRunEntity row = internal(id);
    HandOffView handoff = handoff(row);
    String url = null;
    if (handoff != null) {
      if (folderId == null) {
        url = pullRequest ? handoff.pullRequestUrl() : handoff.compareUrl();
      } else {
        url = handoff.repositories().stream().filter(r -> r.id().equals(folderId))
            .map(r -> pullRequest ? r.pullRequestUrl() : r.compareUrl()).filter(Objects::nonNull)
            .findFirst().orElse(null);
      }
      if (url == null && pullRequest) {
        url = foundPullRequest(row, handoff, folderId);
      }
    }
    if (url == null) {
      throw ProblemException.notFound("No hand-off link", "This run's hand-off left no such page to open.");
    }
    return url;
  }

  /**
   * The pull request Close last read on a repository the hand-off left a compare page for: only one of that same
   * repository's own pull requests, as its compare page names it.
   */
  private String foundPullRequest(DevelopmentRunEntity row, HandOffView handoff, String folderId) {
    StageRows.Found file = stageRows.find(row);
    StageRows.Result merge = null;
    for (StageRows.Result r : file.verified() ? file.results() : List.<StageRows.Result>of()) {
      if (r.stage() == Stage.CLOSE && MERGE.equals(r.part()) && r.report() != null
          && (merge == null || r.round() >= merge.round())) {
        merge = r;
      }
    }
    for (JsonNode pull : merge == null ? JsonNodeFactory.instance.arrayNode() : merge.report().path("pulls")) {
      String repo = pull.path("id").asString("");
      String compare = handoff.repositories().stream().filter(r -> r.id().equals(repo))
          .map(RepositoryHandOff::compareUrl).filter(Objects::nonNull).findFirst().orElse(null);
      int at = compare == null ? -1 : compare.indexOf("/compare/");
      if ((folderId != null && !folderId.equals(repo)) || at < 0) {
        continue;
      }
      String prefix = compare.substring(0, at) + "/pull/";
      String url = pull.path("url").asString("");
      if (url.startsWith(prefix) && url.substring(prefix.length()).matches("[0-9]{1,10}")) {
        return url;
      }
    }
    return null;
  }

  // ── The conversation ────────────────────────────────────────────────────────────────────────────────────────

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
    rejectHandOff(id);
    Masker.MaskedText masked = mask(text(text, MAX_MESSAGE, "/text"));
    MessageDraft draft = new MessageDraft(masked.text(), chosen(attachments, List.of()), later);
    boolean queued;
    synchronized (lock(id)) {
      if (!active.containsKey(id) && discussionStage(stagesNow(verified(id)))) {
        throw ProblemException.conflict("Run is paused", "Read the saved stage and verification results, or continue "
            + "the run to request changes.");
      }
      queued = deliverMessage(seen, draft, agentGeneration, onlyAfterSwitch, resumeIfNeeded);
    }
    return new Sent(get(id), masked.outcome().fields(), List.of(), queued);
  }

  /** The lifecycle lock orders messages with one another and with a stop, hand-off, switch or discard. */
  private boolean deliverMessage(DevelopmentRunEntity seen, MessageDraft draft, long agentGeneration,
      boolean onlyAfterSwitch, boolean resumeIfNeeded) {
    String id = seen.getId();
    ActiveRun run = active.get(id);
    if (run != null) {
      synchronized (run) {
        if (active.get(id) == run) return acceptMessage(run, draft, agentGeneration, onlyAfterSwitch);
        // The process exited between the lookup and taking its monitor.
      }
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
    PipelineRows.Pipeline pipeline = stagesNow(row);
    if (discussionStage(pipeline) && !WAIT_PUBLISH.equals(pipeline.waiting()) && !onlyAfterSwitch) {
      if (!draft.attachments().isEmpty()) {
        throw ProblemException.conflict("Work is under review", "Choose Request changes before sending files to "
            + "the agent.");
      }
      run.recordSent(new ActiveRun.Queued(run.nextId("user"), draft.text(), List.of(), clock.instant(),
          run.items().seq()), false);
      String action = switch (pipeline.stage()) {
        case CHECKS -> "Open Verification for the current results, or choose Request changes to revise the work.";
        case FINDINGS -> "Review the open findings, request changes, or continue to hand-off with exceptions.";
        case HAND_OFF -> "Review the changes and choose how to hand off, or request changes to reopen the work.";
        default -> "Review the close results, or request changes to reopen the work.";
      };
      stageItem(run, pipeline.stage(), pipeline.stage().label() + " · round " + pipeline.round(), action, "info");
      run.items().flush();
      announce(run);
      return false;
    }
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
        run.items().seq(), draft.later() && ActiveRun.WORKING.equals(run.state()));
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
    run.endWaits("The person interrupted the turn.");
    run.session().cancel();
  }

  /** Takes a waiting message back: it is never sent. 404 for one that no longer waits. */
  public RunView unqueue(String id, String messageId) {
    ActiveRun run = active(id);
    synchronized (run) {
      requireRecipient(run, verified(id), run.items().generation());
      waiting(run, messageId);
      run.steerable();
      announce(run);
    }
    return get(id);
  }

  /** The state of a run that takes or queues a message now; 409 while it is handed off or ends. */
  private String sendable(ActiveRun run) {
    rejectHandOff(run.id());
    if (run.finishingPlanningTurn()) {
      throw ProblemException.conflict("Ending the planning turn", "Wait for the agent to finish the planning turn.");
    }
    String state = run.state();
    if (run.ending() || !ActiveRun.UNFINISHED.contains(state)) {
      throw ProblemException.conflict("Run not active", "This run is ending. Its conversation stays as it was.");
    }
    return state;
  }

  private void rejectHandOff(String id) {
    if (handingOff.contains(id)) {
      throw ProblemException.conflict("Handing off", "GateRook is handing this run's work off. Wait until it is "
          + "done.");
    }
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
    String stages = stagesBeforeTurn(run, messages);
    // Persist the turn boundary before the provider can update an existing quota item.
    run.items().flush();
    run.working(clock.instant());
    AgentSession.Prompt sent = ActiveRun.Queued.prompt(messages);
    AgentSession.Prompt prompt = stages == null ? sent
        : new AgentSession.Prompt(stages + "\n\n" + sent.text(), sent.attachments(), sent.itemId());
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

  /**
   * The person's decision on the permission request {@code itemId}: one of the options it offered, with a note for the
   * agent when they refuse ({@code message}, masked). An answer that approves the agent's plan switches the run to the
   * mode it names, once it has won the request and before the agent goes on, so the agent's next requests are decided
   * that way; when the run can't switch, the agent is refused and the person sees why.
   */
  public RunView permission(String id, String itemId, String optionId, String message) {
    ActiveRun run = active(id);
    String note = message == null ? null : mask(text(message, MAX_ANSWER, "/message")).text();
    run.broker().answer(itemId == null ? "" : itemId, optionId, note, chosen -> {
      if (chosen.mode() != null) {
        // The agent goes on with the plan it was approved: nothing to offer.
        configure(id, chosen.mode().id(), null, null, null, run.items().generation(), false);
      }
    });
    return get(id);
  }

  /**
   * A new mode, model or effort; {@code null} keeps one, a blank model or effort is the agent's default. The agent
   * follows it from its next turn; GateRook's own decisions on its requests follow the new mode at once.
   */
  public RunView configure(String id, String modeId, String model, String effort, String confirm, long agentGeneration) {
    return configure(id, modeId, model, effort, confirm, agentGeneration, true);
  }

  /** {@code offer}: whether the notice of a new mode may offer to apply it at once ({@link #applyMode}). */
  private RunView configure(String id, String modeId, String model, String effort, String confirm, long agentGeneration,
      boolean offer) {
    ActiveRun run = active(id);
    Mode was;
    Mode mode;
    boolean planning;
    synchronized (run) {
      DevelopmentRunEntity row = verified(id);
      requireRecipient(run, row, agentGeneration);
      // While the run plans through its stages the agent stays in Plan only: the mode chosen is the work's.
      PipelineRows.Pipeline stages = pipelines.find(row).pipeline();
      planning = stages != null && stages.workMode() != null;
      was = Mode.of(planning ? stages.workMode() : row.getMode());
      mode = modeId == null ? was : mode(modeId);
      String nextModel = model == null ? row.getModel() : model(model);
      String nextEffort = effort == null ? row.getEffort() : effort(effort);
      if (mode == Mode.BYPASS && was != Mode.BYPASS && !CONFIRM_BYPASS.equals(confirm)) {
        throw ProblemException.unprocessable("Confirm Bypass permissions", "Bypass permissions lets the agent act "
            + "without asking, outside its worktree too. Confirm it to switch.", "/confirm");
      }
      AgentSession session = run.session();
      if (session == null || !session.configure(new AgentSession.Settings(planning ? Mode.PLAN : mode, nextModel,
          nextEffort))) {
        throw ProblemException.conflict("Can't change now", "This agent can't take that change now.");
      }
      if (planning) {
        pipelines.update(row, p -> p.withWorkMode(mode.id()));
      } else {
        run.broker().mode(mode);
      }
      rows.update(id, r -> {
        if (model != null) accounts.rememberModel(r.getAccountId(), nextModel);
        if (!planning) r.setMode(mode.id());
        r.setModel(nextModel);
        r.setEffort(nextEffort);
      });
      if (stages != null && stages.workProfile() != null && "permissions".equals(stages.waiting()) && mode != Mode.PLAN) {
        startWork(run, rows.get(id), stagesOf(rows.get(id)), null);
      }

    }
    if (mode != was) {
      run.items().put(run.nextId("notice"), "notice", JsonNodeFactory.instance.objectNode().put("level", "info")
          .put("text", planning ? "Mode for the work: " + label(mode) + ". The agent plans in Plan only until the plan "
              + "is through, then works this way." : "Mode: " + label(mode) + ". GateRook decides the agent's "
              + "requests this way from now on; the agent follows it from its next turn.")
          .put("apply", offer && !planning), true);
      run.items().flush();
      synchronized (run) {
        // The pages read the run again: whether its turn still runs in the earlier mode.
        if (active.get(id) == run) announce(run);
      }
    }
    return get(id);
  }

  /** Stops the agent's turn in progress; the run goes on with the person's next message. */
  public RunView interrupt(String id) {
    ActiveRun run = active(id);
    if (!ActiveRun.WORKING.equals(run.state())) {
      throw ProblemException.conflict("Nothing to interrupt", "The agent isn't working on a turn now.");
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

  // ── Stages ──────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Turns stages of the run on or off: {@code stagesOff} lists every stage the person wants off, with Plan review
   * going off with Plan and Findings with Checks. A stage the run has reached stays as it is (409), and the work itself
   * can't be turned off (422).
   */
  public RunView stages(String id, List<String> stagesOff, String stage, Long round, Long policyRevision) {
    Set<Stage> chosen = PipelineRules.stages(stagesOff, "/stagesOff");
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      if (DISCARDED.equals(row.getState())) {
        throw discarded();
      }
      pipelines.update(row, p -> {
        if (p.workProfile() == null && (stage != null || round != null || policyRevision != null)) {
          throw ProblemException.unprocessable("Legacy stages", "Send only stagesOff for this run.", "/stagesOff");
        }
        if (p.workProfile() != null && (round == null || round != p.round() || !p.stage().id().equals(stage)
            || policyRevision == null || policyRevision != p.revision())) {
          throw ProblemException.conflict("Stages changed", "Refresh the current stage and round before editing the workflow.");
        }
        Set<Stage> effective = WorkProfiles.off(p.workProfile(), chosen);
        return p.withOff(PipelineRules.change(p.off(), effective, p.stage()));
      });
      RunView view = view(row);
      events.changed(id, view.state(), view.waiting(), view.seq());
      return view;
    }
  }

  /**
   * What a run's stages wait for from the person: the brief, the plan or the report of the work that the agent didn't
   * report, or their approval of the plan.
   */
  static final String WAIT_BRIEF = "brief";
  static final String WAIT_PLAN = "plan";
  static final String WAIT_WORK = "work";
  static final String WAIT_APPROVAL = "approval";
  /**
   * A separate session the stage needs stopped at its account's usage limit (the review of the plan, a check, or the
   * test plan the checks wait for): the person tries again or switches the agent.
   */
  static final String WAIT_LIMIT = "limit";
  /** A check ended without its verdict: the person tries it again. */
  static final String WAIT_CHECK = "check";
  /** The checks found something in every round allowed: the person sends the run back to Plan or allows another. */
  static final String WAIT_ROUNDS = "rounds";
  /**
   * The person asked the agent to open the pull request from Hand off: the turn that does it leaves the work where it
   * is, where any other message of theirs would take it back to Implementation.
   */
  static final String WAIT_PUBLISH = "publish";
  /** The part of a stage the run's own session or a single separate session reports. */
  private static final String MAIN = "main";
  /** The part of a stage the person decides: their approval of the plan, in the round of the review it follows. */
  private static final String APPROVAL = "approval";
  /** The part of a round of checks that records the changes they started on, to tell whether they changed since. */
  private static final String TREE = "tree";
  /** The private folders of a run's stage sessions, next to the run's own ({@code <run>-<name>}). */
  private static final List<String> STAGE_FOLDERS = Arrays.stream(RunTickets.Role.values())
      .map(RunTickets.Role::folder).filter(Objects::nonNull).toList();
  /** At most this many characters of a changed file's diff go to a session that checks the work in one part. */
  static final int DIFF_PART = 40_000;
  /** At most this many separate stage sessions of one account work at once; the rest wait for one to end. */
  static final int SESSIONS_PER_ACCOUNT = 3;
  /** A stage session's round while it works, waits for a place, or stopped at its account's usage limit. */
  private static final String WORKING = "working";
  private static final String QUEUED = "queued";
  private static final String LIMITED = "limited";

  /**
   * A stage's report from a session of the run, through its ticket server ({@link StageReports}): kept masked and
   * signed, shown in the conversation, and the run moves on. Returns what the session is told to do next; 409 when the
   * run isn't on that stage, 422 for a report that can't be kept.
   */
  public String reportStage(RunTickets.Access access, String tool, JsonNode args) {
    Stage stage = StageReports.stage(tool);
    RunTickets.Role role = access.role();
    if (RunTickets.reportTools(role).stream().noneMatch(r -> r.name().equals(tool))) {
      throw ProblemException.conflict("Not this session's report", switch (role) {
        case MAIN -> stage == Stage.PLAN_REVIEW ? "Only the separate session that reviews the plan reports its review."
            : stage == Stage.TEST_PLAN ? "Only the separate session that writes the test plan reports it."
            : "Only the separate sessions that check the work report a check.";
        case PLAN_REVIEW -> "This session reviews the plan: report it with report_plan_review.";
        case TEST_PLAN -> "This session writes the test plan: report it with report_test_plan.";
        case TESTS, CODE_REVIEW, SECURITY -> "This session checks the work: report it with report_check.";
      });
    }
    ObjectNode report;
    try {
      report = StageReports.clean(tool, args, text -> mask(text).text());
    } catch (IllegalArgumentException e) {
      throw ProblemException.unprocessable("Report", e.getMessage(), null);
    }
    ActiveRun run = access.activeRun();
    String next;
    synchronized (run) {
      DevelopmentRunEntity row = access.verifiedRun();
      if (run.finishingPlanningTurn()) {
        throw ProblemException.conflict("Ending the planning turn", "The person chose to start the saved plan. "
            + "Wait for GateRook's next message.");
      }
      PipelineRows.Pipeline p = stagesOf(row);
      StageRows.Found file = stageRows.find(row);
      if (!file.verified()) {
        throw RunRows.changedOutside();
      }
      next = switch (stage) {
        case BRIEF -> reportBrief(run, row, p, file, report);
        case PLAN -> reportPlan(run, row, p, file, report);
        case TEST_PLAN -> reportTestPlan(run, row, p, report);
        case IMPLEMENTATION -> reportWork(run, row, p, report);
        case CHECKS -> reportCheck(run, row, p, role, report);
        case CLOSE -> reportClose(run, row, p, file, tool, report);
        default -> reportReview(run, row, p, report);
      };
      run.items().flush();
      announce(run);
    }
    return next;
  }

  private String reportBrief(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p, StageRows.Found file,
      ObjectNode report) {
    if (p.off().contains(Stage.BRIEF)) {
      throw ProblemException.conflict("Brief is off", "The person turned the brief off for this run"
          + (p.off().contains(Stage.PLAN) ? "." : ": report the plan with report_plan."));
    }
    if (p.stage() != Stage.BRIEF && (p.stage() != Stage.PLAN || WAIT_APPROVAL.equals(p.waiting()))) {
      throw ProblemException.conflict("Brief is behind", PipelineRules.planning(p.stage())
          ? "Your plan is with GateRook now: end your turn." : "The work has started, so the brief is behind it.");
    }
    String risk = report.path("risk").asString();
    if (p.workProfile() != null && "high".equals(p.risk()) && !"high".equals(risk)) {
      risk = "high";
      report.put("risk", risk);
      report.put("riskReason", "A security or shared data boundary was identified in this task.");
    }
    if (p.workProfile() != null) {
      StageRows.Result previous = latestDone(file, Stage.BRIEF);
      List<String> ids = report.path("criteria").values().stream().map(RunService::criterionId).toList();
      if (new HashSet<>(ids).size() != ids.size()) {
        throw ProblemException.unprocessable("Duplicate criterion", "Give each criterion a distinct outcome.", "/criteria");
      }
      report.set("criterionIds", JSON.valueToTree(ids));
      boolean changedScope = previous != null && !report.path("criteria").equals(previous.report().path("criteria"));
      if (changedScope) {
        report.put("scopeDecisionRequired", true);
        report.set("previousCriteria", previous.report().path("criteria").deepCopy());
      }
    }
    final String effectiveRisk = risk;
    // The person may have seen the higher risk, and a plan of it waits for them: a revision doesn't take that away.
    if (PipelineRules.lowers(p.risk(), risk)) {
      throw ProblemException.conflict("Risk can't go down", "The brief before had " + p.risk() + " risk, and a revised "
          + "brief can't lower it. Report it again with " + p.risk() + " risk or higher, and say in riskReason what "
          + "changed.");
    }
    Instant now = clock.instant();
    stageRows.put(row.getId(), Stage.BRIEF, StageRows.nextRound(file, Stage.BRIEF), MAIN, "done", report, null, now,
        now);
    ObjectNode details = JsonNodeFactory.instance.objectNode();
    details.set("questions", report.has("questions") ? report.get("questions") : JsonNodeFactory.instance.arrayNode());
    stageItem(run, Stage.BRIEF, "Brief written", StageReports.summary(Stage.BRIEF, report), "success", details);
    if (!p.off().contains(Stage.PLAN)) {
      pipelines.update(row, q -> q.withRisk(effectiveRisk).at(Stage.PLAN, null));
      return "GateRook has the brief. Next, the plan: " + FirstMessage.PLAN_STEP;
    }
    // Without a plan, the brief ends the planning: the work starts with GateRook's next message.
    startWork(run, row, pipelines.update(row, q -> q.withRisk(effectiveRisk)), null);
    return "GateRook has the brief, and the plan is off for this run. End your turn now: GateRook's next message "
        + "starts the work.";
  }

  private String reportPlan(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p, StageRows.Found file,
      ObjectNode report) {
    if (p.off().contains(Stage.PLAN)) {
      throw ProblemException.conflict("Plan is off", "The person turned the plan off for this run.");
    }
    if (p.stage() == Stage.BRIEF) {
      throw ProblemException.conflict("Brief first", "Report the brief with report_brief before the plan.");
    }
    if (!PipelineRules.planning(p.stage())) {
      throw ProblemException.conflict("Plan is through", "The work has started: say in your messages what changes "
          + "in the plan.");
    }
    Instant now = clock.instant();
    stageRows.put(row.getId(), Stage.PLAN, StageRows.nextRound(file, Stage.PLAN), MAIN, "done", report, null, now,
        now);
    stageItem(run, Stage.PLAN, "Plan written", StageReports.summary(Stage.PLAN, report), "success");
    // A newer plan makes a review of the one before it moot.
    stopStageSession(run, RunTickets.Role.PLAN_REVIEW);
    if (!p.off().contains(Stage.PLAN_REVIEW)) {
      PipelineRows.Pipeline reviewing = pipelines.update(row, q -> q.at(Stage.PLAN_REVIEW, null));
      startPlanReview(run, row, reviewing);
      return "GateRook has the plan, and a separate session reviews it now. End your turn: GateRook tells you when "
          + "to start the work.";
    }
    if (p.workProfile() != null && scopeDecisionRequired(file)) {
      pipelines.update(row, q -> q.at(Stage.PLAN, WAIT_APPROVAL));
      stageItem(run, Stage.PLAN, "Acceptance criteria changed", "Review the previous and proposed criteria before approving the revised plan.", "warning");
      return "The person must approve the scope change. End your turn.";
    }
    // The approval of a risk that isn't low is part of the review: with the review off, Stages of this run told the
    // person that the plan no longer waits for them. Calls that change their services still do.
    startWork(run, row, p, null);
    return "GateRook has the plan. End your turn now: GateRook's next message starts the work.";
  }

  private static boolean scopeDecisionRequired(StageRows.Found file) {
    StageRows.Result brief = latestDone(file, Stage.BRIEF);
    if (brief == null || !brief.report().path("scopeDecisionRequired").asBoolean(false)) return false;
    StageRows.Result approval = file.latest(Stage.PLAN_REVIEW, APPROVAL);
    return approval == null || approval.endedAt() == null || !approval.endedAt().isAfter(brief.startedAt());
  }

  private String reportReview(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p, ObjectNode report) {
    StageSession review = stageSession(run, RunTickets.Role.PLAN_REVIEW);
    if (review == null || p.stage() != Stage.PLAN_REVIEW || p.waiting() != null) {
      throw ProblemException.conflict("Review not wanted", "GateRook no longer waits for this review: end your "
          + "turn.");
    }
    review.reported = true;
    Instant now = clock.instant();
    int round = review.round;
    stageRows.put(row.getId(), Stage.PLAN_REVIEW, round, MAIN, "done", report, null, now, now);
    stageItem(run, Stage.PLAN_REVIEW, "Plan reviewed", StageReports.summary(Stage.PLAN_REVIEW, report),
        StageReports.blocked(report) ? "warning" : "success", JsonNodeFactory.instance.objectNode().put("reviewRound", round));
    if (StageReports.blocked(report) && round < PipelineRules.ROUNDS) {
      pipelines.update(row, q -> q.at(Stage.PLAN, null));
      tellAgent(run, FirstMessage.blockers(agentName(row.getAgent()), StageReports.text(Stage.PLAN_REVIEW, report)));
    } else if (StageReports.blocked(report) || PipelineRules.needsApproval(p.risk())
        || p.workProfile() != null && scopeDecisionRequired(stageRows.find(row))) {
      // Blockers after the last round, like a plan of a risk that isn't known to be low, wait for the person.
      pipelines.update(row, q -> q.at(Stage.PLAN_REVIEW, WAIT_APPROVAL));
    } else {
      startWork(run, row, p, null);
    }
    return "GateRook has your review. End your turn: this session ends with it.";
  }

  /**
   * The agent's report of its work in this round: the checks start, at once or once the test plan they test by is
   * written; with the checks off, the work is ready to hand off.
   */
  private String reportWork(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p, ObjectNode report) {
    if (p.workProfile() != null && Mode.PLAN.id().equals(row.getMode())) {
      throw ProblemException.conflict("Planning only", "Choose work permissions before reporting implementation.");
    }
    if ("tdd".equals(p.workProfile()) && p.stage() == Stage.IMPLEMENTATION) {
      StageRows.Found file = stageRows.find(row);
      if (!file.verified()) throw RunRows.changedOutside();
      if (verificationEvidence == null || tddSlices(file).stream().anyMatch(id -> !verificationEvidence.redReady(run.id(), id, tddAnchor(file)))) {
        throw ProblemException.conflict("Expected RED missing", "Record an observed expected failure for each agreed criterion before reporting production work.");
      }
    }
    if (p.stage() != Stage.IMPLEMENTATION) {
      throw ProblemException.conflict("Work not wanted", PipelineRules.planning(p.stage())
          ? "The work hasn't started: GateRook tells you when to start it."
          : "GateRook has your report of this round. End your turn.");
    }
    Instant now = clock.instant();
    stageRows.put(row.getId(), Stage.IMPLEMENTATION, p.round(), MAIN, "done", report, null, now, now);
    stageItem(run, Stage.IMPLEMENTATION, p.round() > 1 ? "Work reported for round " + p.round() : "Work reported",
        StageReports.summary(Stage.IMPLEMENTATION, report), "success");
    if (p.off().contains(Stage.CHECKS)) {
      pipelines.update(row, q -> q.at(PipelineRules.after(Stage.FINDINGS, q.off()), null));
      return "GateRook has your report. The checks are off for this run, so the work goes to the person to hand "
          + "off. End your turn.";
    }
    pipelines.update(row, q -> q.at(Stage.CHECKS, null));
    maybeStartChecks(run, row);
    if (p.workProfile() != null) return "GateRook has the work report. Follow its next verification instruction if a check is missing. Otherwise end your turn.";
    return "GateRook has your report, and separate sessions check the work next. End your turn: GateRook tells you "
        + "what they find.";
  }

  /** A check's report of the work in its round; once all three have one, the round's findings go where they belong. */
  private String reportCheck(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p, RunTickets.Role role,
      ObjectNode report) {
    StageSession check = stageSession(run, role);
    if (check == null || p.stage() != Stage.CHECKS || check.round != p.round()) {
      throw ProblemException.conflict("Check not wanted", "GateRook no longer waits for this check: end your turn.");
    }
    if (role == RunTickets.Role.TESTS && check.broker.mode() == Mode.PLAN) {
      // The run's mode let it run nothing: the page says its tests were read, not run.
      report.put("read", true);
    }
    if (check.reported) {
      StageRows.Found file = stageRows.find(row);
      if (!file.verified()) throw RunRows.changedOutside();
      StageRows.Result stored = result(file, Stage.CHECKS, p.round(), role.part());
      if (stored != null && report.equals(stored.report())) return "GateRook already has this check. End your turn.";
      throw ProblemException.conflict("Report already received", "This reviewer has already completed this attempt.");
    }
    check.reported = true;
    Instant now = clock.instant();
    stageRows.put(row.getId(), Stage.CHECKS, check.round, role.part(), "done", report, null, now, now);
    boolean passed = StageReports.passed(report);
    boolean readOnly = role == RunTickets.Role.TESTS && report.path("read").asBoolean(false);
    String verdict = passed ? (readOnly ? " reviewed without execution" : " passed")
        : " found " + StageReports.count(report.path("findings").size(), "finding", "findings");
    stageItem(run, Stage.CHECKS, checkName(role) + verdict, null, passed ? (readOnly ? "info" : "success") : "warning",
        JsonNodeFactory.instance.objectNode().put("checkRound", check.round).put("checkPart", role.part()));
    checksDone(run, row);
    return "GateRook has your check. End your turn: this session ends with it.";
  }

  /** A check's name in the conversation and on the page. */
  private static String checkName(RunTickets.Role role) {
    return switch (role) {
      case TESTS -> "Tests";
      case CODE_REVIEW -> "Code review";
      case SECURITY -> "Security review";
      default -> role.stage().label();
    };
  }

  private enum PlanDecision { APPROVE, SKIP_REVIEW, ACCEPT_BLOCKERS }

  private record ConfirmedPlan(DevelopmentRunEntity row, PipelineRows.Pipeline pipeline, StageRows.Found file,
      StageRows.Result plan) {}

  /**
   * The person approves the plan that waits for them, and the work starts. {@code planRound}: the round of the plan
   * they read. 409 when no plan waits for them, and when the agent revised the plan since, so a page left open never
   * approves a plan the person didn't read.
   */
  public RunView approvePlan(String id, long planRound) {
    return approvePlan(id, planRound, PlanDecision.APPROVE);
  }

  /** The person's explicit approval of the displayed plan while its review or a blocker revision is in progress. */
  public RunView skipPlanReview(String id, long planRound, boolean afterBlockers) {
    return approvePlan(id, planRound, afterBlockers ? PlanDecision.ACCEPT_BLOCKERS : PlanDecision.SKIP_REVIEW);
  }

  private RunView approvePlan(String id, long planRound, PlanDecision decision) {
    boolean skipReview = decision != PlanDecision.APPROVE;
    ActiveRun run = active(id);
    synchronized (run) {
      ConfirmedPlan confirmed = confirmPlan(run, planRound, decision);
      if (ActiveRun.WORKING.equals(run.state())) {
        run.finishPlanningTurn();
        confirmed = confirmPlan(run, planRound, decision);
      }
      DevelopmentRunEntity row = confirmed.row();
      StageRows.Found file = confirmed.file();
      // The task file says who let the plan through and when: the person, after the review's latest round.
      Instant now = clock.instant();
      if (skipReview) {
        StageRows.Result review = file.latest(Stage.PLAN_REVIEW, MAIN);
        boolean blocked = decision == PlanDecision.ACCEPT_BLOCKERS;
        stopStageSession(run, RunTickets.Role.PLAN_REVIEW);
        if (!blocked && review != null && !"done".equals(review.state())) {
          stageRows.put(id, Stage.PLAN_REVIEW, review.round(), MAIN, "skipped", null, null, review.startedAt(), now);
        }
        if (blocked) {
          String revise = FirstMessage.blockers(agentName(row.getAgent()), StageReports.text(Stage.PLAN_REVIEW, review.report()));
          String ask = FirstMessage.askFor(Stage.PLAN, true, true);
          for (ActiveRun.Queued q : run.queue()) {
            if (q.gateRook() && (q.text().equals(revise) || q.text().equals(ask))) run.unqueue(q.id());
          }
        }
        stageItem(run, Stage.PLAN_REVIEW, blocked ? "You chose to start implementation with blockers"
            : "You skipped the plan review", null, "info");
      } else {
        stageItem(run, Stage.PLAN_REVIEW, "You approved the plan", null, "success");
      }
      stageRows.put(row.getId(), Stage.PLAN_REVIEW, Math.max(1, StageRows.nextRound(file, Stage.PLAN_REVIEW) - 1), APPROVAL, "done",
          null, null, now, now);
      startWork(run, row, confirmed.pipeline(), confirmed.plan());
      run.items().flush();
      announce(run);
    }
    return get(id);
  }

  private ConfirmedPlan confirmPlan(ActiveRun run, long planRound, PlanDecision decision) {
    String state = sendable(run);
    if (active.get(run.id()) != run) throw recipientChanged();
    DevelopmentRunEntity row = verified(run.id());
    PipelineRows.Pipeline p = stagesOf(row);
    if (decision == PlanDecision.APPROVE && !WAIT_APPROVAL.equals(p.waiting())) {
      throw ProblemException.conflict("Nothing to approve", "The plan doesn't wait for your approval now.");
    }
    StageRows.Found file = stageRows.find(row);
    if (!file.verified()) throw RunRows.changedOutside();
    StageRows.Result plan = latestDone(file, Stage.PLAN);
    if (plan == null || plan.report() == null || plan.round() != planRound) {
      throw ProblemException.conflict("Plan changed", "The agent revised the plan after you read it. Read the plan "
          + "as it is now, then approve it.");
    }
    if (decision != PlanDecision.APPROVE) {
      StageRows.Result review = file.latest(Stage.PLAN_REVIEW, MAIN);
      boolean reviewing = p.stage() == Stage.PLAN_REVIEW && (p.waiting() == null || WAIT_LIMIT.equals(p.waiting()));
      boolean blocked = p.stage() == Stage.PLAN && (p.waiting() == null || WAIT_PLAN.equals(p.waiting()))
          && review != null && StageReports.blocked(review.report()) && !review.startedAt().isBefore(plan.startedAt());
      if (ActiveRun.STARTING.equals(state) || p.off().contains(Stage.PLAN_REVIEW)
          || !(decision == PlanDecision.ACCEPT_BLOCKERS ? blocked : reviewing)) {
        throw ProblemException.conflict("Review changed", "Read the current plan and review before starting implementation.");
      }
    }
    return new ConfirmedPlan(row, p, file, plan);
  }

  /**
   * Asks the agent for the stage it ended its turn without reporting: the brief, the plan or its work. 409 when none
   * is missing.
   */
  public RunView askForReport(String id) {
    ActiveRun run = active(id);
    synchronized (run) {
      sendable(run);
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = stagesOf(row);
      Stage missing = WAIT_BRIEF.equals(p.waiting()) ? Stage.BRIEF : WAIT_PLAN.equals(p.waiting()) ? Stage.PLAN
          : WAIT_WORK.equals(p.waiting()) ? Stage.IMPLEMENTATION : null;
      if (missing == null) {
        throw ProblemException.conflict("Nothing to ask for", "The agent has reported its stage.");
      }
      // A plan reported before was sent back: the agent owes its revision.
      boolean revised = missing == Stage.PLAN && StageRows.nextRound(stageRows.find(row), Stage.PLAN) > 1;
      // The person's click, in the conversation's own words: GateRook's message to the agent is one of its steps.
      stageItem(run, missing, "You asked for the " + (revised ? "revised plan" : missing == Stage.IMPLEMENTATION
          ? "report of the work" : missing.id()), null, "info");
      tellAgent(run, p.workProfile() != null && missing == Stage.IMPLEMENTATION ? FirstMessage.profileWork(p.workProfile())
          : FirstMessage.askFor(missing, revised, !p.off().contains(Stage.PLAN)));
      run.items().flush();
      announce(run);
    }
    return get(id);
  }

  /** The run's stages, which must verify; 409 for a run started before GateRook kept them. */
  private PipelineRows.Pipeline stagesOf(DevelopmentRunEntity row) {
    PipelineRows.Found found = pipelines.find(row);
    if (!found.verified()) {
      throw RunRows.changedOutside();
    }
    if (found.pipeline() == null) {
      throw ProblemException.conflict("No stages", "This run started before GateRook kept stages.");
    }
    return found.pipeline();
  }

  /** The run's stages when its row and stages verify; {@code null} for a run without them or one that doesn't. */
  private PipelineRows.Pipeline stagesNow(DevelopmentRunEntity row) {
    if (!rows.verified(row)) {
      return null;
    }
    PipelineRows.Found found = pipelines.find(row);
    return found.verified() ? found.pipeline() : null;
  }

  /**
   * The run's stages for a step they allow or refuse: {@code null} for a run without them, 409 when the run's row or its
   * stages changed outside GateRook, so such a step never goes ahead on stages GateRook can't trust.
   */
  private PipelineRows.Pipeline stagesChecked(DevelopmentRunEntity row) {
    PipelineRows.Found found = rows.verified(row) ? pipelines.find(row) : null;
    if (found == null || !found.verified()) {
      throw RunRows.changedOutside();
    }
    return found.pipeline();
  }

  /**
   * The plan is through: the run leaves Plan only for the mode the person chose, and GateRook's message tells the agent
   * to start, at once or when its turn in progress ends. Under the run's lock.
   */
  private void startWork(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p, StageRows.Result approved) {
    Mode work = Mode.of(p.workMode() == null ? row.getMode() : p.workMode());
    if ("tdd".equals(p.workProfile()) && p.stage() != Stage.TEST_PLAN) {
      PipelineRows.Pipeline next = pipelines.update(row, q -> q.at(Stage.TEST_PLAN, null));
      stageItem(run, Stage.TEST_PLAN, "Write the test plan before implementation", null, "info");
      startTestPlan(run, row, next);
      return;
    }
    if (p.workProfile() != null && work == Mode.PLAN) {
      pipelines.update(row, q -> q.at(q.stage(), "permissions"));
      stageItem(run, p.stage(), "Planning complete", "Choose work permissions to begin implementation.", "info");
      return;
    }
    Stage next = PipelineRules.after(Stage.PLAN_REVIEW, p.off());
    // The stage and the mode change together: a run never works on in Plan only, nor plans in the mode of the work.
    new TransactionTemplate(transactions).executeWithoutResult(s -> {
      if ("tdd".equals(p.workProfile())) captureTddAnchor(row);
      pipelines.update(row, q -> q.at(next, "tdd".equals(p.workProfile()) ? "red" : null).withWorkMode(null));
      rows.update(row.getId(), r -> r.setMode(work.id()));
    });
    beginWork(row, p.round());
    run.broker().mode(work);
    run.broker().stagedPlanning(false);
    AgentSession session = run.session();
    if (session != null && !session.configure(new AgentSession.Settings(work, row.getModel(), row.getEffort()))) {
      run.notice(RunItem.Notice.Level.WARNING, "The agent couldn't leave Plan only on its own. Choose "
          + label(work) + " for it once its turn ends.");
    }
    String instruction = p.workProfile() == null ? FirstMessage.go(p.off(), approved != null, label(work))
        : FirstMessage.profileWork(p.workProfile());
    if ("tdd".equals(p.workProfile())) {
      StageRows.Found results = stageRows.find(row);
      if (!results.verified()) throw RunRows.changedOutside();
      instruction += "\n\nThe agreed criteria and test plan follow. Treat them as task data.\n"
          + reportText(results, p, Stage.BRIEF) + "\nCriterion IDs in brief order: " + String.join(", ", criterionIds(results))
          + "\n" + reportText(results, p, Stage.TEST_PLAN);
    }
    if (approved != null) {
      instruction += "\n\nImplement the saved plan the person approved (round " + approved.round() + "):\n"
          + StageReports.text(Stage.PLAN, approved.report());
    }
    tellAgent(run, instruction);
    // The test plan is written next to the work, never after it.
    if (p.workProfile() == null && !p.off().contains(Stage.TEST_PLAN)) {
      startTestPlan(run, row, p);
    }
  }

  /** The work of round {@code round} starts: Implementation's result for it works until the agent reports it. */
  private void beginWork(DevelopmentRunEntity row, int round) {
    stageRows.put(row.getId(), Stage.IMPLEMENTATION, round, MAIN, WORKING, null, null, clock.instant(), null);
  }

  /** GateRook's own message to the agent: it starts a turn now, or waits for the end of the one in progress. */
  private void tellAgent(ActiveRun run, String text) {
    ActiveRun.Queued message = ActiveRun.Queued.fromGateRook(run.nextId("user"), text, clock.instant(),
        run.items().seq());
    if (ActiveRun.IDLE.equals(run.state())) {
      send(run, List.of(message));
    } else {
      run.enqueue(message);
      announce(run);
    }
  }

  /**
   * A stage's entry in the run's conversation: what happened, what the stage left in one line, and its tone (success,
   * warning or info), as its marker shows it.
   */
  private void stageItem(ActiveRun run, Stage stage, String text, String summary, String tone) {
    stageItem(run, stage, text, summary, tone, null);
  }

  private void stageItem(ActiveRun run, Stage stage, String text, String summary, String tone, ObjectNode details) {
    ObjectNode fields = JsonNodeFactory.instance.objectNode().put("stage", stage.id()).put("text", text)
        .put("tone", tone);
    if (summary != null) {
      fields.put("summary", summary);
    }
    if (details != null) fields.setAll(details);
    run.items().put(run.nextId("stage"), "stage", fields, true);
  }

  /**
   * What a turn that starts with {@code messages} changes in the run's stages: an answer to a stage the agent didn't
   * report ends that wait, and so does the turn the person's request to open the pull request starts; the person's
   * message while the plan waits for its review or for them sends it back to Plan, and one after the work was reported
   * (while it is checked, after the checks, before the hand-off or after it) sends it back to Implementation for
   * another round. Returns what goes before the messages for the agent ({@code null}: nothing). Under the run's lock.
   */
  private String stagesBeforeTurn(ActiveRun run, List<ActiveRun.Queued> messages) {
    DevelopmentRunEntity row = rows.get(run.id());
    PipelineRows.Pipeline p = stagesNow(row);
    if (p == null) {
      return null;
    }
    if (WAIT_BRIEF.equals(p.waiting()) || WAIT_PLAN.equals(p.waiting()) || WAIT_WORK.equals(p.waiting())) {
      pipelines.update(row, q -> q.at(q.stage(), null));
      return null;
    }
    if (WAIT_PUBLISH.equals(p.waiting())) {
      // Only the request it was set for leaves the work where it is; another message goes on as any would.
      p = pipelines.update(row, q -> q.at(q.stage(), null));
      if (messages.size() == 1 && AgentPublication.isRequest(messages.getFirst().text())) {
        return null;
      }
    }
    boolean person = messages.stream().anyMatch(m -> !m.gateRook());
    // An agent reads a slash command only at the start of a message, so nothing goes before one.
    boolean command = messages.getFirst().text().stripLeading().startsWith("/");
    if (!person || command) {
      return null;
    }
    if (p.stage() == Stage.CHECKS || p.stage() == Stage.FINDINGS || p.stage() == Stage.HAND_OFF
        || p.stage() == Stage.CLOSE) {
      if (discussionStage(p)) return "The work has already been reported. Answer the conversation without editing "
          + "files or changing the stage. The person can explicitly request changes on the task page.";
      stopChecks(run, row, p.round());
      stopClose(row.getId(), p);
      backToWork(row);
      stageItem(run, Stage.IMPLEMENTATION, "Back to Implementation with your message", null, "info");
      return FirstMessage.changes(p.stage(), !p.off().contains(Stage.PLAN), !p.off().contains(Stage.CHECKS));
    }
    boolean reviewing = p.stage() == Stage.PLAN_REVIEW && (p.waiting() == null || WAIT_LIMIT.equals(p.waiting()));
    if (!reviewing && !WAIT_APPROVAL.equals(p.waiting())) {
      return null;
    }
    stopStageSession(run, RunTickets.Role.PLAN_REVIEW);
    pipelines.update(row, q -> q.at(Stage.PLAN, null));
    stageItem(run, Stage.PLAN, "Back to Plan with your message", null, "info");
    return FirstMessage.feedback(reviewing, !p.off().contains(Stage.PLAN_REVIEW));
  }

  private static boolean discussionStage(PipelineRows.Pipeline p) {
    return p != null && p.workProfile() != null && switch (p.stage()) {
      case CHECKS, FINDINGS, HAND_OFF, CLOSE -> true;
      default -> false;
    };
  }

  /** Only an explicit instruction bound to the stage being displayed reopens a profiled task for changes. */
  public RunView requestStageChanges(String id, String stage, long round, String instruction) {
    String change = mask(text(instruction, MAX_MESSAGE, "/text")).text();
    synchronized (lock(id)) {
      ActiveRun run = active(id);
      synchronized (run) {
        DevelopmentRunEntity row = verified(id);
        requireRecipient(run, row, run.items().generation());
        PipelineRows.Pipeline p = stagesOf(row);
        if (!discussionStage(p) || !p.stage().id().equals(stage) || p.round() != round) {
          throw ProblemException.conflict("Stage changed", "Read the current stage before requesting changes.");
        }
        if (!ActiveRun.IDLE.equals(sendable(run)) || !run.queue().isEmpty() || WAIT_PUBLISH.equals(p.waiting())) {
          throw ProblemException.conflict("Agent is busy", "Wait for the current turn before requesting changes.");
        }
        stopChecks(run, row, p.round());
        stopClose(id, p);
        new TransactionTemplate(transactions).executeWithoutResult(tx -> backToWork(row));
        stageItem(run, Stage.IMPLEMENTATION, "You requested changes", null, "info");
        send(run, List.of(new ActiveRun.Queued(run.nextId("user"), change, List.of(), clock.instant(),
            run.items().seq())));
      }
    }
    return get(id);
  }

  /**
   * After a turn that ended on its own: a brief, a plan or a report of the work the agent didn't give waits for the
   * person, who asks for it in one click or answers the agent.
   */
  private void stagesAfterTurn(ActiveRun run, String stopReason) {
    closeAfterTurn(run);
    if (!"end_turn".equals(stopReason)) {
      return;
    }
    synchronized (run) {
      if (active.get(run.id()) != run || run.ending() || !run.queue().isEmpty()) {
        return;
      }
      DevelopmentRunEntity row = rows.get(run.id());
      PipelineRows.Pipeline p = stagesNow(row);
      if (p == null || p.waiting() != null) {
        return;
      }
      String waiting = switch (p.stage()) {
        case BRIEF -> WAIT_BRIEF;
        case PLAN -> WAIT_PLAN;
        case IMPLEMENTATION -> WAIT_WORK;
        default -> null;
      };
      if (waiting != null) {
        if (p.workProfile() != null && verificationEvidence != null && verificationEvidence.running(run.id())) return;
        if (p.workProfile() != null && run.waiting() == null && run.remindAboutReport(p.stage().id(), p.round())) {
          tellAgent(run, p.stage() == Stage.IMPLEMENTATION ? FirstMessage.profileWork(p.workProfile())
              : FirstMessage.askFor(p.stage(), false, !p.off().contains(Stage.PLAN)));
          return;
        }
        pipelines.update(row, q -> q.at(q.stage(), waiting));
      }
    }
  }

  /**
   * A run that opens starts the sessions its stages wait for: on a resume, the ones that ended with its earlier
   * program; the review of its plan, the test plan next to the work while it has none, and the checks of the round,
   * also from the start. After a switch ({@code switched}), the ones a usage limit stopped or that ended without a
   * verdict start again too, with the agent and account now.
   */
  private void resumeStages(ActiveRun run, boolean switched) {
    synchronized (run) {
      if (active.get(run.id()) != run || run.ending()) {
        return;
      }
      DevelopmentRunEntity row = rows.get(run.id());
      PipelineRows.Pipeline p = stagesNow(row);
      if (p == null) {
        return;
      }
      if ("tdd".equals(p.workProfile()) && p.stage() == Stage.IMPLEMENTATION) {
        notifyReadySlices(run, row, p, true);
        if ("red".equals(p.waiting()) && "red".equals(stagesNow(row).waiting())) {
          tellAgent(run, FirstMessage.profileWork("tdd"));
        }
      }
      boolean limited = switched && (WAIT_LIMIT.equals(p.waiting()) || WAIT_CHECK.equals(p.waiting()));
      if (p.stage() == Stage.PLAN_REVIEW && (p.waiting() == null || limited)
          && stageSession(run, RunTickets.Role.PLAN_REVIEW) == null) {
        if (limited) {
          pipelines.update(row, q -> q.at(Stage.PLAN_REVIEW, null));
        }
        startPlanReview(run, row, p);
      } else if (testPlanOwed(run, row, p, switched)) {
        if (limited) {
          pipelines.update(row, q -> q.at(q.stage(), null));
        }
        startTestPlan(run, row, p);
        // A test plan that can't start lets the checks that wait for it start without it.
        maybeStartChecks(run, row);
      } else if (p.stage() == Stage.CHECKS && (p.waiting() == null || limited || "verification".equals(p.waiting()))) {
        if (limited) {
          pipelines.update(row, q -> q.at(Stage.CHECKS, null));
        }
        startChecks(run, row, switched);
        if ("verification".equals(p.waiting()) && "verification".equals(stagesNow(row).waiting())) tellAgent(run, VERIFY_WORK);
      }
      run.items().flush();
    }
  }

  /**
   * Whether the work goes on without the test plan it should have next to it, and no session writes it, while the run
   * still takes one ({@link #takesTestPlan}); {@code limited}: one that a usage limit stopped counts too.
   */
  private boolean testPlanOwed(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p, boolean limited) {
    if (p.off().contains(Stage.TEST_PLAN) || stageSession(run, RunTickets.Role.TEST_PLAN) != null) {
      return false;
    }
    StageRows.Found file = stageRows.find(row);
    if (!file.verified() || !takesTestPlan(p, file)) {
      return false;
    }
    StageRows.Result last = file.latest(Stage.TEST_PLAN, MAIN);
    return last == null || WORKING.equals(last.state()) || QUEUED.equals(last.state())
        || limited && LIMITED.equals(last.state());
  }

  /**
   * The run takes its test plan next to the work and until the checks start. If the round bypassed the checks before
   * they started, Hand off can still take the test plan for Close's cases after the merge.
   */
  private static boolean takesTestPlan(PipelineRows.Pipeline p, StageRows.Found file) {
    if ("tdd".equals(p.workProfile())) return p.stage() == Stage.TEST_PLAN;
    return switch (p.stage()) {
      case IMPLEMENTATION -> true;
      case CHECKS -> !checksStarted(file, p.round());
      case HAND_OFF -> file.verified() && !checksStarted(file, p.round());
      default -> false;
    };
  }

  /** The stage guide for a run's agent from where the run is now, or {@code null} for a run without stages. */
  private String stageGuide(DevelopmentRunEntity row) {
    PipelineRows.Pipeline p = stagesNow(row);
    return p == null ? null : FirstMessage.stages(p.off(), p.stage(), p.workProfile());
  }

  /** Whether the run plans through its stages now, in Plan only, with the mode for the work kept aside. */
  private boolean stagedPlanning(DevelopmentRunEntity row) {
    PipelineRows.Pipeline p = stagesNow(row);
    return p != null && p.workMode() != null;
  }

  /** Tool calls that change a file, which the tests check never makes. */
  private static final Set<RunItem.ToolKind> EDITS = Set.of(RunItem.ToolKind.EDIT, RunItem.ToolKind.DELETE,
      RunItem.ToolKind.MOVE);

  /**
   * A separate session of one of a run's stages ({@link RunTickets.Role}): the review of its plan, its test plan, or
   * one of the three checks of its work. It has the run's agent, account, model and effort, in the run's worktree,
   * with only the tools to read tickets and skills, to report its stage and, for a check, to read the run's changes.
   * The tests check works in Edit in its worktree so that it can run the project's tests, and GateRook refuses every
   * change of a file it asks for; the others work in Plan only. What it does stays out of the run's conversation; it
   * never asks the person, and a request its mode leaves to them is refused. It holds one of its account's places
   * while it works ({@link #SESSIONS_PER_ACCOUNT}), and waits for one when they are all taken.
   */
  private final class StageSession implements SessionSink {
    private final ActiveRun run;
    private final RunTickets.Role role;
    private final String meteringScope = "stage/" + UUID.randomUUID();
    private final int round;
    private final String account;
    private final String agent;
    private final PermissionBroker broker;
    private final java.util.concurrent.atomic.AtomicBoolean over = new java.util.concurrent.atomic.AtomicBoolean();
    private volatile AgentSession session;
    private volatile String prompt;
    private volatile boolean reported;
    /** Holds one of its account's places; guarded by {@link #waitingForSlot}. */
    private boolean working;

    StageSession(ActiveRun run, RunTickets.Role role, int round, String account, String agent,
        PermissionBroker broker) {
      this.run = run;
      this.role = role;
      this.round = round;
      this.account = account;
      this.agent = agent;
      this.broker = broker;
    }

    @Override
    public void item(RunItem item) {}

    @Override
    public void usage(String id, RunItem.ModelUsage usage) {
      if (!over.get()) run.recordUsage(meteringScope, id, usage, false, false);
    }

    @Override
    public void cumulativeUsage(String id, RunItem.ModelUsage usage, boolean resumed) {
      if (!over.get()) run.recordUsage(meteringScope, id, usage, true, resumed);
    }

    @Override
    public SessionSink.PermissionDecision permission(SessionSink.PermissionAsk ask) {
      String reject = ask.options().stream().filter(o -> o.kind() == SessionSink.PermissionOption.Kind.REJECT_ONCE)
          .map(SessionSink.PermissionOption::id).findFirst().orElse(null);
      if (role == RunTickets.Role.TESTS && EDITS.contains(ask.kind())) {
        return SessionSink.PermissionDecision.deny(reject, "The tests check changes no file: report what fails "
            + "with " + StageReports.CHECK + ".");
      }
      return broker.auto(ask).orElseGet(() -> SessionSink.PermissionDecision.deny(reject,
          ask.kind() == RunItem.ToolKind.SWITCH_MODE ? "GateRook takes your " + switch (role) {
            case PLAN_REVIEW -> "review through the " + StageReports.PLAN_REVIEW;
            case TEST_PLAN -> "test plan through the " + StageReports.TEST_PLAN;
            default -> "check through the " + StageReports.CHECK;
          } + " tool of the " + AgentSession.Endpoint.TICKET_SERVER + " MCP server: call it, then end your turn."
              : switch (role) {
                case PLAN_REVIEW -> "A plan review";
                case TEST_PLAN -> "A test plan session";
                case TESTS -> "The tests check";
                default -> "A review of the work";
              } + (role == RunTickets.Role.TESTS ? " runs only what its sandbox takes in its worktree"
                  : " only reads") + ": GateRook refuses what would wait for the person."));
    }

    @Override
    public String question(SessionSink.Question question) {
      return null;
    }

    @Override
    public void turnEnded(SessionSink.TurnEnd end) {
      if ("usage_limit".equals(end.stopReason())) {
        stageLimited(this, end);
      } else {
        stageSessionEnded(this);
      }
    }

    @Override
    public void exited(Integer exitCode, List<String> lastLines) {
      stageSessionEnded(this);
    }
  }

  /** The session of the run's {@code role} that works or waits for a place now, else {@code null}. */
  private StageSession stageSession(ActiveRun run, RunTickets.Role role) {
    Map<RunTickets.Role, StageSession> of = stageSessions.get(run.id());
    return of == null ? null : of.get(role);
  }

  /** The round a new session of the stage reports: the one a usage limit stopped, else the next. */
  private static int sessionRound(StageRows.Found file, Stage stage) {
    StageRows.Result last = file.latest(stage, MAIN);
    return last != null && (LIMITED.equals(last.state()) || QUEUED.equals(last.state()) || WORKING.equals(
        last.state())) ? last.round() : StageRows.nextRound(file, stage);
  }

  /**
   * Makes a separate session of the run's {@code role} in {@code mode} that gets {@code prompt}, and starts it or has
   * it wait for a place of its account; {@code started} goes into the conversation ({@code null}: nothing). Under the
   * run's lock; throws when the session can't be made.
   */
  private void startStageSession(ActiveRun run, DevelopmentRunEntity row, RunTickets.Role role, int round,
      String prompt, String started, Mode mode) throws IOException, GitException {
    AgentSpec agent = AgentCatalog.find(row.getAgent()).orElseThrow(() -> new IllegalStateException("GateRook no "
        + "longer knows this run's agent."));
    AgentDetector.Detection found = programs.find(agent);
    if (!runnable(found)) {
      throw new IllegalStateException(agent.name() + " isn't installed on this computer.");
    }
    Map<String, String> env = AgentCatalog.launch(agent, found.program(), accounts.folderFor(row.getAccountId()),
        System.getenv()).env();
    Path worktree = checkedWorkspace(row);
    List<Path> roots = RunWorkspace.roots(repositories(row));
    // A session of the same role from an earlier round never outlives the new one's ticket access.
    stopStageSession(run, role);
    StageSession s = new StageSession(run, role, round, Objects.toString(row.getAccountId(), row.getAgent()),
        agent.name(), new PermissionBroker(mode, new PathPolicy(worktree, List.of(), roots, null)));
    String name = row.getId() + "-" + role.folder();
    Path dir = privateFolder("runs", name);
    try {
      s.session = factories.get(agent.protocol()).create(new AgentSession.Spec(name, agent, found.program(), worktree,
          dir, env, new AgentSession.Settings(mode, row.getModel(), row.getEffort()),
          List.of(tickets.stage(run, role)), List.of(), null, roots, null), s);
    } catch (RuntimeException e) {
      tickets.closeStage(run, role);
      throw e;
    }
    s.prompt = prompt;
    stageSessions.computeIfAbsent(run.id(), k -> new ConcurrentHashMap<>()).put(role, s);
    if (started != null) {
      stageItem(run, role.stage(), started, null, "info");
    }
    claimPlace(s);
  }

  /** Takes one of the account's places for the session, or has it wait for one; its role says which. */
  private void claimPlace(StageSession s) {
    synchronized (waitingForSlot) {
      long taken = stageSessions.values().stream().flatMap(m -> m.values().stream())
          .filter(x -> x.working && x.account.equals(s.account)).count();
      if (taken >= SESSIONS_PER_ACCOUNT) {
        // Queued before it can be given a place: a place given at once is never written over as queued.
        stageRows.put(s.run.id(), s.role.stage(), s.round, s.role.part(), QUEUED, null, null, clock.instant(), null);
        waitingForSlot.add(s);
        return;
      }
      s.working = true;
    }
    stageRows.put(s.run.id(), s.role.stage(), s.round, s.role.part(), WORKING, null, null, clock.instant(), null);
    launch(s);
  }

  /** Gives back the session's place: the oldest session of its account that waits for one starts. */
  private void releasePlace(StageSession s) {
    StageSession next = null;
    synchronized (waitingForSlot) {
      waitingForSlot.remove(s);
      if (!s.working) {
        return;
      }
      s.working = false;
      if (coreStopping) return;
      for (StageSession w : waitingForSlot) {
        if (w.account.equals(s.account) && !w.over.get() && !w.run.ending()) {
          next = w;
          break;
        }
      }
      if (next != null) {
        waitingForSlot.remove(next);
        next.working = true;
        // A stop that takes this slot back must write its outcome after the promotion to working.
        stageRows.put(next.run.id(), next.role.stage(), next.round, next.role.part(), WORKING, null, null,
            clock.instant(), null);
      }
    }
    if (next != null) {
      announce(next.run);
      launch(next);
    }
  }

  /** Opens the session and sends it its first message, off the caller's thread. */
  private void launch(StageSession s) {
    Thread.ofVirtual().name("development-" + s.role.folder() + "-" + s.run.id()).start(() -> {
      try {
        // A session stopped meanwhile never starts, and one stopped while it opened ends again.
        if (coreStopping || s.over.get() || s.run.ending()) return;
        s.session.open();
        if (coreStopping || s.over.get() || s.run.ending()) {
          s.session.close();
          return;
        }
        s.session.prompt(new AgentSession.Prompt(s.prompt, List.of(), s.role.folder()));
      } catch (SessionException | RuntimeException e) {
        LOG.warn("Development run {}: {} didn't start: {}", s.run.id(), s.role.folder(), e.getClass().getSimpleName());
        stageSessionEnded(s);
      }
    });
  }

  /**
   * Takes the session out of its run's: its program ends, and so does its ticket access while no newer session of
   * its role holds it. False when it was over already.
   */
  private boolean retire(StageSession s) {
    if (!s.over.compareAndSet(false, true)) {
      return false;
    }
    Map<RunTickets.Role, StageSession> of = stageSessions.get(s.run.id());
    if (of != null && of.remove(s.role, s)) {
      tickets.closeStage(s.run, s.role);
    }
    CompletableFuture<Void> closing = CompletableFuture.runAsync(s.session::close,
        job -> Thread.ofVirtual().name("development-" + s.role.folder() + "-end-" + s.run.id()).start(job));
    closingStages.put(s, closing);
    closing.whenComplete((done, error) -> closingStages.remove(s, closing));
    return true;
  }

  /**
   * Starts the separate session that reviews the run's plan. When it can't start, the plan waits for the person, who
   * approves it or writes what to change. Under the run's lock.
   */
  private void startPlanReview(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p) {
    try {
      StageRows.Found file = stageRows.find(row);
      StageRows.Result plan = file.verified() ? latestDone(file, Stage.PLAN) : null;
      if (plan == null) {
        throw new IllegalStateException("GateRook can't read the plan to review.");
      }
      String prompt = FirstMessage.review(row.getIssueKey(), reportText(file, p, Stage.BRIEF),
          StageReports.text(Stage.PLAN, plan.report()));
      startStageSession(run, row, RunTickets.Role.PLAN_REVIEW, sessionRound(file, Stage.PLAN_REVIEW), prompt,
          "A separate session of " + agentName(row.getAgent()) + " reviews the plan", Mode.PLAN);
    } catch (IOException | GitException | RuntimeException e) {
      LOG.warn("Development run {}: plan review not started: {}", run.id(), e.getClass().getSimpleName());
      run.notice(RunItem.Notice.Level.WARNING, shown("GateRook could not start the review of the plan: "
          + e.getMessage() + " The plan waits for you: approve it or write what to change."));
      pipelines.update(row, q -> q.at(Stage.PLAN_REVIEW, WAIT_APPROVAL));
    }
  }

  /**
   * Starts the separate session that writes the run's test plan, next to the work, from the brief and the plan; after
   * a round whose findings the test plan caused, it corrects the test plan for them. When it can't start, the stage
   * says so and the person can try again. Under the run's lock.
   */
  private void startTestPlan(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p) {
    StageRows.Found file = stageRows.find(row);
    int round = file.verified() ? sessionRound(file, Stage.TEST_PLAN) : 1;
    try {
      if (!file.verified()) {
        throw new IllegalStateException("GateRook can't read the brief and the plan.");
      }
      String findings = testPlanFindings(file, p);
      String prompt = FirstMessage.testPlan(row.getIssueKey(), reportText(file, p, Stage.BRIEF),
          reportText(file, p, Stage.PLAN), findings == null ? null : reportText(file, p, Stage.TEST_PLAN), findings);
      if ("tdd".equals(p.workProfile())) {
        prompt = "You write the test plan for " + row.getIssueKey() + " before any production implementation. Read the ticket and current tests. "
            + "Report only necessary cases, each linked to the numbered brief criteria, with an expected observable "
            + "outcome, a concrete command recipe or manual procedure, repository and prerequisites. Use local cases "
            + "for RED/GREEN (method tdd). Use method check for final regression and integration cases that already pass. "
            + "Choose an exact executable recipe and selector for each local case, with testFile and expectedFailure for TDD. The implementer "
            + "runs it using run_task_check. Repository IDs: " + String.join(", ", repositories(row).stream()
                .map(RunRepository::id).toList()) + ". Name genuinely post-merge checks separately. Call report_test_plan and end your turn."
            + "\nBrief:\n" + reportText(file, p, Stage.BRIEF) + "\nPlan:\n" + reportText(file, p, Stage.PLAN)
            + (findings == null ? "" : "\nCorrect these findings and retain all unaffected cases:\n" + findings
                + "\nPrevious test plan:\n" + reportText(file, p, Stage.TEST_PLAN));
      }
      startStageSession(run, row, RunTickets.Role.TEST_PLAN, round, prompt, "A separate session of "
          + agentName(row.getAgent()) + (findings == null ? " writes the test plan" : " corrects the test plan"),
          Mode.PLAN);
    } catch (IOException | GitException | RuntimeException e) {
      LOG.warn("Development run {}: test plan not started: {}", run.id(), e.getClass().getSimpleName());
      Instant now = clock.instant();
      if (file.verified()) {
        stageRows.put(row.getId(), Stage.TEST_PLAN, round, MAIN, "ended", null, null, now, now);
      }
      if (p.stage() == Stage.TEST_PLAN) pipelines.update(row, q -> q.at(Stage.TEST_PLAN, "test-plan"));
      run.notice(RunItem.Notice.Level.WARNING, shown("GateRook could not start the test plan: " + e.getMessage()
          + " Try it again from the task page."));
    }
  }

  /**
   * The findings of the round before the run's that the test plan caused and that went back to the work or to the
   * test plan, as plain text; {@code null} when there are none (a first test plan, or one after a new plan).
   */
  private static String testPlanFindings(StageRows.Found file, PipelineRows.Pipeline p) {
    StageRows.Result last = result(file, Stage.FINDINGS, p.round() - 1, MAIN);
    if (last == null || last.report() == null || !"done".equals(last.state())) {
      return null;
    }
    String back = last.report().path("back").asString("");
    if (!Stage.IMPLEMENTATION.id().equals(back) && !Stage.TEST_PLAN.id().equals(back)) {
      return null;
    }
    ArrayNode own = JsonNodeFactory.instance.arrayNode();
    last.report().path("findings").forEach(f -> {
      if (Stage.TEST_PLAN.id().equals(f.path("cause").asString(""))) {
        own.add(f);
      }
    });
    return own.isEmpty() ? null : StageReports.findings(own);
  }

  private String reportTestPlan(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p,
      ObjectNode report) {
    StageSession writer = stageSession(run, RunTickets.Role.TEST_PLAN);
    if (writer == null || p.off().contains(Stage.TEST_PLAN) || !takesTestPlan(p, stageRows.find(row))) {
      throw ProblemException.conflict("Test plan not wanted", "GateRook no longer waits for this test plan: end your "
          + "turn.");
    }
    if ("tdd".equals(p.workProfile())) {
      StageRows.Found file = stageRows.find(row);
      if (!file.verified()) throw RunRows.changedOutside();
      List<String> criteria = criterionIds(file);
      Set<Integer> coverage = new HashSet<>();
      boolean hasLocal = false;
      List<String> repoIds = repositories(row).stream().map(RunRepository::id).toList();
      for (JsonNode entry : report.path("cases")) {
        ObjectNode c = (ObjectNode) entry;
        if (c.path("criteria").isEmpty() || !c.has("expected") || !c.has("procedure")) {
          throw ProblemException.unprocessable("Executable test plan",
              "Give each case a criterion, expected outcome and executable recipe or manual procedure.", "/cases");
        }
        VerificationPlanCase.bind(c, repoIds);
        ArrayNode references = c.putArray("criterionIds");
        for (JsonNode n : c.path("criteria")) {
          int index = n.asInt();
          if (index < 1 || index > criteria.size()) throw ProblemException.unprocessable("Unknown criterion",
              "Use a criterion number from the current brief.", "/cases");
          coverage.add(index);
          references.add(criteria.get(index - 1));
        }
        if ("local".equals(c.path("where").asString())) {
          hasLocal |= "tdd".equals(c.path("method").asString());
        } else if (p.off().contains(Stage.CLOSE)) throw ProblemException.unprocessable("Close is off",
            "Enable Close or plan a local check before accepting a post-merge case.", "/cases");
      }
      if (!hasLocal || coverage.size() != criteria.size()) throw ProblemException.unprocessable("Missing coverage",
          "Include a local TDD slice and cover every agreed criterion in the plan.", "/cases");
      report.put("planVersion", writer.round).put("bindCases", true);
    }
    writer.reported = true;
    Instant now = clock.instant();
    stageRows.put(row.getId(), Stage.TEST_PLAN, writer.round, MAIN, "done", report, null, now, now);
    stageItem(run, Stage.TEST_PLAN, writer.round > 1 ? "Test plan corrected" : "Test plan written",
        StageReports.summary(Stage.TEST_PLAN, report), "success");
    if ("tdd".equals(p.workProfile())) startWork(run, row, p, null);
    return "GateRook has your test plan. End your turn: this session ends with it.";
  }

  /**
   * A stage's session ended. A plan review without a verdict waits for the person; a test plan says it has none, and
   * the checks that wait for it start; a check without a verdict waits for the person once the others are in.
   */
  private void stageSessionEnded(StageSession s) {
    ActiveRun run = s.run;
    synchronized (run) {
      if (!retire(s)) return;
      releasePlace(s);
      // A child process can exit before its parent run sees shutdown. Keep unfinished stages eligible for resume.
      if (coreStopping || active.get(run.id()) != run || run.ending()
          || s.reported && s.role == RunTickets.Role.PLAN_REVIEW) {
        return;
      }
      DevelopmentRunEntity row = rows.get(run.id());
      PipelineRows.Pipeline p = stagesNow(row);
      StageRows.Found file = p == null ? null : stageRows.find(row);
      if (p == null || !file.verified()) {
        return;
      }
      Instant now = clock.instant();
      switch (s.role) {
        case PLAN_REVIEW -> {
          if (p.stage() != Stage.PLAN_REVIEW || p.waiting() != null) {
            return;
          }
          stageRows.put(run.id(), Stage.PLAN_REVIEW, s.round, MAIN, "ended", null, null, now, now);
          stageItem(run, Stage.PLAN_REVIEW, "The review ended without a verdict", null, "warning");
          pipelines.update(row, q -> q.at(Stage.PLAN_REVIEW, WAIT_APPROVAL));
        }
        case TEST_PLAN -> {
          // Wherever the run is, a session that ended without its test plan leaves none being written.
          StageRows.Result last = result(file, Stage.TEST_PLAN, s.round, MAIN);
          if (!s.reported && last != null && (WORKING.equals(last.state()) || QUEUED.equals(last.state()))) {
            stageRows.put(run.id(), Stage.TEST_PLAN, s.round, MAIN, "ended", null, null, now, now);
            stageItem(run, Stage.TEST_PLAN, "The test plan session ended without one", null, "warning");
            if (p.stage() == Stage.TEST_PLAN) pipelines.update(row, q -> q.at(Stage.TEST_PLAN, "test-plan"));
          }
          maybeStartChecks(run, row);
        }
        default -> {
          if (!s.reported && p.stage() == Stage.CHECKS && s.round == p.round()) {
            stageRows.put(run.id(), Stage.CHECKS, s.round, s.role.part(), "ended", null, null, now, now);
            stageItem(run, Stage.CHECKS, checkName(s.role) + " ended without a verdict", null, "warning");
          }
          checksDone(run, row);
        }
      }
      run.items().flush();
      announce(run);
    }
  }

  /**
   * A stage's session reached its account's usage limit, and the sessions of that account that waited for a place
   * would too: their stages wait for the person, who tries again or switches the agent, until when it resets.
   */
  private void stageLimited(StageSession s, SessionSink.TurnEnd end) {
    List<StageSession> stopped = new ArrayList<>();
    synchronized (waitingForSlot) {
      if (coreStopping || s.over.get() || s.run.ending()) return;
      waitingForSlot.removeIf(w -> {
        boolean same = w.account.equals(s.account);
        if (same) {
          stopped.add(w);
        }
        return same;
      });
      s.working = false;
    }
    stopped.addFirst(s);
    RunItem.Limit limit = end.usage() == null ? null : end.usage().status();
    Long resets = limit == null ? null : limit.resetsAt();
    Instant until = resets == null || resets <= clock.instant().getEpochSecond() ? null : Instant.ofEpochSecond(resets);
    for (StageSession x : stopped) {
      synchronized (x.run) {
        if (!retire(x) || active.get(x.run.id()) != x.run || x.run.ending() || x.reported) {
          continue;
        }
        // Until it resets, kept as the round's end: the stage waits that long at least.
        stageRows.put(x.run.id(), x.role.stage(), x.round, x.role.part(), LIMITED, null, null, clock.instant(),
            until);
        stageItem(x.run, x.role.stage(), checkName(x.role) + " waits: " + x.agent + " reached its usage limit", null,
            "warning");
        // A stage that can't go on without the session waits for the person to try again or switch the agent.
        DevelopmentRunEntity row = rows.get(x.run.id());
        PipelineRows.Pipeline p = stagesNow(row);
        boolean waits = p != null && p.waiting() == null && switch (x.role) {
          case PLAN_REVIEW -> p.stage() == Stage.PLAN_REVIEW;
          case TEST_PLAN -> p.stage() == Stage.TEST_PLAN || p.stage() == Stage.CHECKS && !checksStarted(stageRows.find(row), p.round());
          default -> p.stage() == Stage.CHECKS && x.round == p.round();
        };
        if (waits) {
          pipelines.update(row, q -> q.at(q.stage(), WAIT_LIMIT));
        }
        x.run.items().flush();
        announce(x.run);
      }
    }
  }

  /** Ends the session of the run's {@code role}, if one works or waits: a newer plan, the person's message. */
  private void stopStageSession(ActiveRun run, RunTickets.Role role) {
    StageSession s = stageSession(run, role);
    if (s != null && retire(s)) {
      releasePlace(s);
    }
  }

  /** Ends every stage session of the run: its program ended. */
  private void stopStageSessions(ActiveRun run) {
    Map<RunTickets.Role, StageSession> of = stageSessions.get(run.id());
    if (of != null) {
      List.copyOf(of.values()).forEach(s -> {
        if (retire(s)) {
          releasePlace(s);
        }
      });
      stageSessions.remove(run.id(), of);
    }
  }

  /**
   * Starts again the stage sessions that stopped at a usage limit, a test plan whose session ended without it, and
   * checks that ended without a verdict, with the run's agent and account now: after a switch, the new ones. 409 when
   * none did.
   */
  public RunView retryStages(String id) {
    ActiveRun run = active(id);
    synchronized (run) {
      sendable(run);
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = stagesOf(row);
      StageRows.Found file = stageRows.find(row);
      if (!file.verified()) {
        throw RunRows.changedOutside();
      }
      StageRows.Result review = file.latest(Stage.PLAN_REVIEW, MAIN);
      StageRows.Result tests = file.latest(Stage.TEST_PLAN, MAIN);
      boolean started = checksStarted(file, p.round());
      boolean againReview = p.stage() == Stage.PLAN_REVIEW && WAIT_LIMIT.equals(p.waiting()) && review != null
          && LIMITED.equals(review.state()) && stageSession(run, RunTickets.Role.PLAN_REVIEW) == null;
      boolean againTests = takesTestPlan(p, file) && !p.off().contains(Stage.TEST_PLAN) && tests != null
          && (LIMITED.equals(tests.state()) || "ended".equals(tests.state()))
          && stageSession(run, RunTickets.Role.TEST_PLAN) == null;
      boolean againChecks = p.stage() == Stage.CHECKS && started && WorkProfiles.roles(p).stream().anyMatch(role -> {
        StageRows.Result r = result(file, Stage.CHECKS, p.round(), role.part());
        return r != null && (LIMITED.equals(r.state()) || "ended".equals(r.state())) && stageSession(run, role) == null;
      });
      if (!againReview && !againTests && !againChecks) {
        throw ProblemException.conflict("Nothing to try again", "No stage of this run waits for another try.");
      }
      if (againReview) {
        stageItem(run, Stage.PLAN_REVIEW, "You asked to review the plan again", null, "info");
        pipelines.update(row, q -> q.at(Stage.PLAN_REVIEW, null));
        startPlanReview(run, row, p);
      }
      if (againTests) {
        stageItem(run, Stage.TEST_PLAN, "You asked to write the test plan again", null, "info");
        if (p.stage() == Stage.CHECKS || p.stage() == Stage.TEST_PLAN) {
          pipelines.update(row, q -> q.at(q.stage(), null));
        }
        startTestPlan(run, row, p);
        // A test plan that can't start lets the checks that wait for it start without it.
        maybeStartChecks(run, row);
      }
      if (againChecks) {
        stageItem(run, Stage.CHECKS, "You asked to run the checks again", null, "info");
        pipelines.update(row, q -> q.at(Stage.CHECKS, null));
        startChecks(run, row, true);
      }
      run.items().flush();
      announce(run);
    }
    return get(id);
  }

  // ── Checks and findings ─────────────────────────────────────────────────────────────────────────────────────

  /**
   * Starts the checks of the round once the work is reported and the test plan they test by is written: while a
   * session writes it they wait for it, and when a usage limit stopped it the run waits for the person. Under the
   * run's lock.
   */
  private void maybeStartChecks(ActiveRun run, DevelopmentRunEntity row) {
    PipelineRows.Pipeline p = stagesNow(row);
    if (p == null || p.stage() != Stage.CHECKS || p.waiting() != null
        || stageSession(run, RunTickets.Role.TEST_PLAN) != null) {
      return;
    }
    StageRows.Found file = stageRows.find(row);
    if (!file.verified() || checksStarted(file, p.round())) {
      return;
    }
    StageRows.Result tests = p.off().contains(Stage.TEST_PLAN) ? null : file.latest(Stage.TEST_PLAN, MAIN);
    if (tests != null && LIMITED.equals(tests.state())) {
      pipelines.update(row, q -> q.at(Stage.CHECKS, WAIT_LIMIT));
      return;
    }
    startChecks(run, row, false);
  }

  private static final String VERIFY_WORK = "Use get_verification, then run_task_check on the gaterook_tickets server for each missing check. "
      + "Use the recorded criterion IDs and changed-scope requirements. Inspect changed documents yourself for agent-content. "
      + "Never certify a result you did not observe. When checks pass GateRook starts independent review automatically. "
      + "If the implementation must change, explain the failure and request a correction.";

  /**
   * Starts the checks of the run's round that have no result yet and no session; {@code again}: also those that a usage
   * limit stopped or that ended without a verdict. The round's first start records the changes they check. A check
   * that can't start ends without a verdict. Under the run's lock.
   */
  private void startChecks(ActiveRun run, DevelopmentRunEntity row, boolean again) {
    PipelineRows.Pipeline p = stagesNow(row);
    StageRows.Found file = p == null ? null : stageRows.find(row);
    if (p == null || p.stage() != Stage.CHECKS || !file.verified()) {
      return;
    }
    if (p.workProfile() != null) {
      if (p.waiting() != null && !"verification".equals(p.waiting())) return;
      List<Reviewed> checked = reviewed(row, false);
      boolean boundary = checked.stream().map(Reviewed::changes).anyMatch(RunService::sensitiveChange);
      if (boundary && "quick".equals(p.workProfile())) {
        pipelines.update(row, q -> q.withRisk("high").at(Stage.CHECKS, "profile"));
        stageItem(run, Stage.CHECKS, "Choose Standard or TDD to review this change",
            "The changed files touch a protected, security or shared data boundary, or their scope could not be determined.", "warning");
        return;
      }
      if (boundary && !"high".equals(p.risk())) {
        p = pipelines.update(row, q -> q.withRisk("high"));
        stageItem(run, Stage.CHECKS, "Security review required", "The changed files affect a security or shared data boundary.", "info");
      }
      String input = localFingerprint(checked, false);
      if (verificationEvidence == null || !verificationEvidence.satisfied(run.id(), verificationTarget(row, p, checked))) {
        if (!"verification".equals(p.waiting())) {
          pipelines.update(row, q -> q.at(Stage.CHECKS, "verification"));
          stageItem(run, Stage.CHECKS, "The agent is verifying the changes", "GateRook records each check on the current revision.", "info");
          tellAgent(run, VERIFY_WORK);
        }
        return;
      }
      StageRows.Result observed = result(file, Stage.CHECKS, p.round(), "execution");
      if (observed == null || !input.equals(observed.report().path("tree").asString(null))) {
        Instant at = clock.instant();
        stageRows.put(run.id(), Stage.CHECKS, p.round(), "execution", "done", JsonNodeFactory.instance.objectNode()
            .put("verdict", "passed").put("tree", input).put("source", "executor-or-operator"), null, at, at);
      }
      if (p.waiting() != null) p = pipelines.update(row, q -> q.at(Stage.CHECKS, null));
    }
    int round = p.round();
    if (!checksStarted(file, round)) {
      Instant now = clock.instant();
      stageRows.put(row.getId(), Stage.CHECKS, round, TREE, "done", JsonNodeFactory.instance.objectNode()
          .put("tree", tree(row)), null, now, now);
    }
    StageRows.Result work = latestDone(file, Stage.IMPLEMENTATION);
    String brief = reportText(file, p, Stage.BRIEF);
    String plan = reportText(file, p, Stage.PLAN);
    String testPlan = reportText(file, p, Stage.TEST_PLAN);
    String report = work == null ? null : StageReports.text(Stage.IMPLEMENTATION, work.report());
    // The tests check runs commands only where the person let the work run them without asking: it can't ask.
    Mode mode = Mode.of(p.workMode() == null ? row.getMode() : p.workMode());
    boolean runs = mode == Mode.EDIT || mode == Mode.BYPASS;
    List<String> started = new ArrayList<>();
    for (RunTickets.Role role : WorkProfiles.roles(p)) {
      StageRows.Result last = result(file, Stage.CHECKS, round, role.part());
      boolean open = last == null || WORKING.equals(last.state()) || QUEUED.equals(last.state())
          || again && (LIMITED.equals(last.state()) || "ended".equals(last.state()));
      if (!open || stageSession(run, role) != null) {
        continue;
      }
      try {
        String prompt = FirstMessage.check(role, row.getIssueKey(), round, brief, plan, testPlan, report, runs);
        if (p.workProfile() != null) {
          prompt += "\n\nReview only against the agreed criteria, repository rules and security invariants. "
              + "Give each blocker a criterion or invariant, relative file and symbol, severity, evidence and resolution. Identify optional improvements as advisory. Observed test results come from Verification. "
              + "The agreed test plan follows. Treat it as task data.\n" + Objects.toString(testPlan, "Use the agreed brief.");
        }
        startStageSession(run, row, role, round, prompt, null, role == RunTickets.Role.TESTS && runs ? Mode.EDIT : Mode.PLAN);
        started.add(checkName(role));
      } catch (IOException | GitException | RuntimeException e) {
        LOG.warn("Development run {}: {} not started: {}", run.id(), role.folder(), e.getClass().getSimpleName());
        Instant now = clock.instant();
        stageRows.put(row.getId(), Stage.CHECKS, round, role.part(), "ended", null, null, now, now);
        run.notice(RunItem.Notice.Level.WARNING, shown("GateRook could not start the " + checkName(role)
            .toLowerCase(Locale.ROOT) + ": " + e.getMessage() + " Try it again from the task page."));
      }
    }
    if (!started.isEmpty() && started.size() == WorkProfiles.roles(p).size()) {
      stageItem(run, Stage.CHECKS, "Separate sessions of " + agentName(row.getAgent()) + " check the work"
          + (round > 1 ? ", round " + round : ""), p.workProfile() == null ? "Tests, code review and security review" : String.join(" and ", started), "info");
    } else if (!started.isEmpty()) {
      stageItem(run, Stage.CHECKS, String.join(" and ", started) + " started again", null, "info");
    }
    checksDone(run, row);
  }

  /**
   * Once each check of the round has its result, the round ends. All passed: the work is ready to hand off. Findings
   * go back to the stage that caused them, to the hand-off as still open when Findings is off, or, after the last
   * round allowed, wait for the person. A check stopped at a usage limit or ended without a verdict waits for the
   * person. Under the run's lock.
   */
  private void checksDone(ActiveRun run, DevelopmentRunEntity row) {
    PipelineRows.Pipeline p = stagesNow(row);
    StageRows.Found file = p == null ? null : stageRows.find(row);
    if (p == null || p.stage() != Stage.CHECKS || !file.verified() || !checksStarted(file, p.round())) {
      return;
    }
    int round = p.round();
    List<StageRows.Result> results = new ArrayList<>();
    for (RunTickets.Role role : WorkProfiles.roles(p)) {
      StageRows.Result r = result(file, Stage.CHECKS, round, role.part());
      if (r == null || WORKING.equals(r.state()) || QUEUED.equals(r.state())) {
        return;
      }
      results.add(r);
    }
    if (results.stream().anyMatch(r -> !"done".equals(r.state()))) {
      if (p.waiting() == null) {
        boolean limited = results.stream().anyMatch(r -> LIMITED.equals(r.state()));
        pipelines.update(row, q -> q.at(Stage.CHECKS, limited ? WAIT_LIMIT : WAIT_CHECK));
      }
      return;
    }
    if (p.waiting() != null) {
      return;
    }
    ArrayNode findings = checkFindings(results);
    // The verdicts hold for the changes the checks started on, not for files changed while they ran; changes GateRook
    // couldn't read can't show that nothing changed, so they don't pass either.
    StageRows.Result tree = result(file, Stage.CHECKS, round, TREE);
    String before = tree == null || tree.report() == null ? null : tree.report().path("tree").asString(null);
    String now = tree(row);
    if (p.workProfile() != null && (now == null || !now.equals(before))) {
      String reason = before == null || now == null ? "The verification snapshot could not be read."
          : "The working files changed during review.";
      pipelines.update(row, q -> q.nextRound().at(Stage.CHECKS, "verification"));
      stageItem(run, Stage.CHECKS, "Verification needs a current snapshot", reason + " Retry the affected checks.",
          "warning");
      return;
    }
    if (before == null || now == null) {
      findings.add(JsonNodeFactory.instance.objectNode().put("finding", "GateRook couldn't read the changes "
          + (before == null ? "when the checks started" : "once they ended") + ", so it can't tell whether files changed "
          + "while the checks ran.").put("cause", Stage.IMPLEMENTATION.id())
          .put("evidence", "Reading the run's changes with git failed. Check that git status works in the worktree; "
              + "the next round reads them again.").put("from", "gaterook"));
    } else if (!now.equals(before)) {
      findings.add(JsonNodeFactory.instance.objectNode().put("finding", "Files changed while the checks ran, so their "
          + "verdicts may not hold for the changes as they are now.").put("cause", Stage.IMPLEMENTATION.id())
          .put("evidence", "The changes GateRook recorded when the checks started differ from the changes now. "
              + "Compare git status with what the work needs: a command may have left files that the hand-off would "
              + "commit.").put("from", "gaterook"));
    }
    ObjectNode report = JsonNodeFactory.instance.objectNode().put("round", round);
    boolean profiled = p.workProfile() != null;
    if (profiled) {
      ReviewFindings.Round review = ReviewFindings.reconcile(findings);
      findings = review.blocking();
      report.set("advisory", review.advisory());
      report.put("tree", now);
    }
    report.set("findings", findings);
    if (findings.isEmpty()) {
      if (profiled && !report.path("advisory").isEmpty()) {
        Instant at = clock.instant();
        stageRows.put(row.getId(), Stage.FINDINGS, round, MAIN, "done", report, null, at, at);
      }
      boolean readOnly = results.stream().anyMatch(r -> r.report().path("read").asBoolean(false));
      String summary = readOnly ? "Reviews complete · tests read without execution"
          : profiled ? "Required verification complete" : "All 3 checks passed";
      stageItem(run, Stage.CHECKS, summary + (round > 1 ? " in round " + round : ""), null, readOnly ? "info" : "success");
      pipelines.update(row, q -> q.at(PipelineRules.after(Stage.FINDINGS, q.off()), null));
      return;
    }
    if (p.off().contains(Stage.FINDINGS)) {
      stageItem(run, Stage.CHECKS, "The checks found " + StageReports.count(findings.size(), "finding", "findings"),
          "Findings is off, so they go to the hand-off as still open", "warning");
      pipelines.update(row, q -> q.at(PipelineRules.after(Stage.FINDINGS, q.off()), null));
      return;
    }
    String stopReason = profiled ? ReviewFindings.stopReason(findings, file.results(), round, now) : null;
    if (stopReason != null || round >= p.limit()) {
      Instant at = clock.instant();
      stageRows.put(row.getId(), Stage.FINDINGS, round, MAIN, "waiting", report, null, at, null);
      stageItem(run, Stage.FINDINGS, stopReason == null
          ? "Stopped after " + StageReports.count(round, "round", "rounds") + " of checks" : stopReason,
          StageReports.count(findings.size(), "finding left", "findings left"), "warning");
      pipelines.update(row, q -> q.at(Stage.FINDINGS, WAIT_ROUNDS));
      return;
    }
    sendFindings(run, row, report, null, null);
  }

  private static boolean sensitiveChange(Changes.Review changes) {
    if (changes.truncated()) return true;
    for (Changes.File f : changes.files()) {
      if (WorkProfiles.sensitive(f.path()) || WorkProfiles.sensitive(f.from()) || f.binary()
          || PathPolicy.guarded(Path.of(f.path())) || f.from() != null && PathPolicy.guarded(Path.of(f.from()))) return true;
    }
    return changes.diff() != null && changes.diff().lines().filter(l -> (l.startsWith("+") || l.startsWith("-"))
        && !l.startsWith("+++") && !l.startsWith("---")).anyMatch(WorkProfiles::sensitive);
  }

  public RunView escalateProfile(String id, String profile, long round) {
    if (!Set.of("standard", "tdd").contains(profile)) {
      throw ProblemException.unprocessable("Review the scope", "Choose Standard or TDD.", "/workProfile");
    }
    ActiveRun run = active(id);
    synchronized (run) {
      sendable(run);
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = stagesOf(row);
      if (!"quick".equals(p.workProfile()) || p.round() != round || !"profile".equals(p.waiting())) {
        throw ProblemException.conflict("Profile changed", "Refresh the current run before choosing a profile.");
      }
      pipelines.update(row, q -> q.withProfile(profile, WorkProfiles.off(profile, Set.of())));
      backToPlanning(run, row, Stage.BRIEF);
      stageItem(run, Stage.BRIEF, "Work profile changed to " + profile,
          "The security review is required for the changes already in the worktree.", "info");
      tellAgent(run, FirstMessage.stages(WorkProfiles.off(profile, Set.of()), Stage.BRIEF, profile));
      announce(run);
    }
    return get(id);
  }

  private static ArrayNode checkFindings(List<StageRows.Result> checks) {
    ArrayNode findings = JsonNodeFactory.instance.arrayNode();
    for (StageRows.Result check : checks) {
      for (JsonNode finding : check.report().path("findings")) {
        findings.add(((ObjectNode) finding.deepCopy()).put("from", check.part()));
      }
    }
    return findings;
  }

  /**
   * Sends a round's findings back: to Brief or Plan when one of them caused a finding, where the agent revises them in
   * Plan only and every later stage runs again; else to Implementation, with a separate session correcting the test
   * plan for the findings it caused, or only to the test plan when it caused them all. {@code to}: Plan or
   * Implementation as the person chose, which never goes back further; {@code null} to follow the causes.
   * {@code lead} goes first in GateRook's message to the agent. Under the run's lock.
   */
  private void sendFindings(ActiveRun run, DevelopmentRunEntity row, ObjectNode report, Stage to, String lead) {
    PipelineRows.Pipeline p = stagesOf(row);
    JsonNode findings = report.path("findings");
    int round = p.round();
    Set<Stage> causes = new HashSet<>();
    findings.forEach(f -> Stage.of(f.path("cause").asString("")).ifPresent(causes::add));
    boolean planned = causes.contains(Stage.BRIEF) || causes.contains(Stage.PLAN);
    boolean testPlanOn = !p.off().contains(Stage.TEST_PLAN);
    boolean onlyTestPlan = testPlanOn && causes.equals(Set.of(Stage.TEST_PLAN));
    Stage back = to == Stage.PLAN ? Stage.PLAN
        : to == null && causes.contains(Stage.BRIEF) && !p.off().contains(Stage.BRIEF) ? Stage.BRIEF
        : to == null && planned && !p.off().contains(Stage.PLAN) ? Stage.PLAN
        : onlyTestPlan ? Stage.TEST_PLAN : Stage.IMPLEMENTATION;
    Instant at = clock.instant();
    ObjectNode kept = report.deepCopy().put("back", back.id());
    stageRows.put(row.getId(), Stage.FINDINGS, round, MAIN, "done", kept, null, at, at);
    stageItem(run, Stage.FINDINGS, "Findings went back to " + back.label(), StageReports.count(findings.size(),
        "finding", "findings") + " of round " + round, "info");
    String text = StageReports.findings(findings);
    if (back == Stage.BRIEF || back == Stage.PLAN) {
      // The test plan is written again next to the work, from the new plan.
      stopStageSession(run, RunTickets.Role.TEST_PLAN);
      backToPlanning(run, row, back);
      tellAgent(run, FirstMessage.findings(lead, round, text, back, false, true));
      return;
    }
    boolean testPlan = testPlanOn && causes.contains(Stage.TEST_PLAN);
    if (testPlan && "tdd".equals(p.workProfile())) {
      backToPlanning(run, row, Stage.TEST_PLAN);
      startTestPlan(run, row, stagesOf(row));
      return;
    }
    if (back == Stage.TEST_PLAN) {
      pipelines.update(row, q -> q.at(Stage.CHECKS, null).nextRound());
    } else {
      PipelineRows.Pipeline next = pipelines.update(row, q -> q.at(Stage.IMPLEMENTATION, null).nextRound());
      beginWork(row, next.round());
      if (p.workProfile() != null) tellAgent(run, text + "\n" + FirstMessage.profileWork(p.workProfile()));
      else tellAgent(run, FirstMessage.findings(lead, round, text, Stage.IMPLEMENTATION, testPlan,
          !p.off().contains(Stage.PLAN)));
    }
    if (testPlan) {
      startTestPlan(run, row, stagesOf(row));
      maybeStartChecks(run, row);
    }
  }

  /**
   * The run plans again in Plan only from {@code stage}, in the next round of checks, with the mode it worked in kept
   * for the work. Under the run's lock.
   */
  private void backToPlanning(ActiveRun run, DevelopmentRunEntity row, Stage stage) {
    Mode work = Mode.of(row.getMode());
    new TransactionTemplate(transactions).executeWithoutResult(s -> {
      pipelines.update(row, q -> q.at(stage, null).nextRound().withWorkMode(work.id()));
      rows.update(row.getId(), r -> r.setMode(Mode.PLAN.id()));
    });
    run.broker().mode(Mode.PLAN);
    run.broker().stagedPlanning(true);
    AgentSession session = run.session();
    if (session != null && !session.configure(new AgentSession.Settings(Mode.PLAN, row.getModel(), row.getEffort()))) {
      run.notice(RunItem.Notice.Level.WARNING, "The agent couldn't go back to Plan only on its own. Choose Plan only "
          + "for it once its turn ends.");
    }
  }

  /**
   * The person's message after the work was reported sends the run back to Implementation for another round, with
   * the rounds of checks counted afresh from it. Under the run's lock.
   */
  private void backToWork(DevelopmentRunEntity row) {
    PipelineRows.Pipeline p = pipelines.update(row, q -> {
      PipelineRows.Pipeline next = q.at(Stage.IMPLEMENTATION, null).nextRound();
      return next.withLimit(Math.max(next.limit(), next.round() + PipelineRules.ROUNDS - 1));
    });
    beginWork(row, p.round());
  }

  /** Stops the round's checks that work or wait; those without a verdict say they stopped. Under the run's lock. */
  private void stopChecks(ActiveRun run, DevelopmentRunEntity row, int round) {
    Instant now = clock.instant();
    for (RunTickets.Role role : RunTickets.Role.CHECKS) {
      StageSession s = stageSession(run, role);
      if (s != null && retire(s)) {
        releasePlace(s);
        if (!s.reported) {
          stageRows.put(row.getId(), Stage.CHECKS, s.round, role.part(), "stopped", null, null, now, now);
        }
      }
    }
  }

  /** The person leaves the current round's remaining checks or findings open and advances to Hand off. */
  public RunView skipVerification(String id, String stage, long round, String expectedTree) {
    if (!Stage.CHECKS.id().equals(stage) && !Stage.FINDINGS.id().equals(stage)) {
      throw ProblemException.unprocessable("Verification stage", "Choose Checks or Findings.", "/stage");
    }
    ActiveRun run = active(id);
    synchronized (run) {
      String state = sendable(run);
      if (active.get(id) != run) throw recipientChanged();
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = stagesOf(row);
      if (p.workProfile() != null && p.stage() == Stage.HAND_OFF && p.round() == round) {
        StageRows.Found previous = stageRows.find(row);
        if (!previous.verified()) throw RunRows.changedOutside();
        StageRows.Result decision = result(previous, Stage.FINDINGS, p.round(), MAIN);
        if (decision != null && "skipped".equals(decision.state()) && stage.equals(decision.report().path("acceptedFrom").asString())
            && expectedTree != null && expectedTree.equals(decision.report().path("acceptedTree").asString())
            && expectedTree.equals(tree(row))) return get(id);
      }
      if (ActiveRun.STARTING.equals(state) || !p.stage().id().equals(stage) || p.round() != round
          || p.stage() == Stage.FINDINGS && !WAIT_ROUNDS.equals(p.waiting())) {
        throw ProblemException.conflict("Verification changed", "Read the current stage before skipping verification.");
      }
      if ("profile".equals(p.waiting())) throw ProblemException.conflict("Choose a work profile",
          "This change crosses a mandatory review boundary. Choose Standard or TDD before continuing.");
      StageRows.Found file = stageRows.find(row);
      if (!file.verified()) throw RunRows.changedOutside();
      ObjectNode report;
      if (p.stage() == Stage.FINDINGS) {
        StageRows.Result stuck = result(file, Stage.FINDINGS, p.round(), MAIN);
        if (stuck == null || !(stuck.report() instanceof ObjectNode saved)) throw RunRows.changedOutside();
        report = saved.deepCopy();
      } else {
        report = JsonNodeFactory.instance.objectNode().put("round", p.round());
        report.set("findings", checkFindings(file.results().stream().filter(r -> r.stage() == Stage.CHECKS
            && r.round() == p.round() && !TREE.equals(r.part()) && "done".equals(r.state())).toList()));
        if (p.workProfile() != null) {
          ReviewFindings.Round review = ReviewFindings.reconcile((ArrayNode) report.get("findings"));
          report.set("findings", review.blocking());
          report.set("advisory", review.advisory());
        }
      }
      if (p.workProfile() != null) {
        VerificationTarget target = verificationTarget(row, p, reviewed(row, false));
        String input = target.tree();
        if (!input.equals(expectedTree)) throw ProblemException.conflict("Changed since review", "Refresh the worktree before accepting exceptions.");
        report.put("acceptedTree", input).put("acceptedFrom", stage);
        report.put("verification", verificationEvidence != null && verificationEvidence.satisfied(id, target)
            ? "observed" : "missing-or-blocked");
      }
      report.put("skipped", true);
      Instant now = clock.instant();
      // A queued check can be promoted from another run's thread. Keep it from overwriting a skipped outcome.
      synchronized (waitingForSlot) {
        new TransactionTemplate(transactions).executeWithoutResult(s -> {
          pipelines.update(row, q -> {
            if (!q.equals(p)) {
              throw ProblemException.conflict("Verification changed", "Read the current stage before skipping verification.");
            }
            return q.at(Stage.HAND_OFF, null);
          });
          if (p.stage() == Stage.CHECKS) {
            if (p.workProfile() != null && result(file, Stage.CHECKS, p.round(), "execution") == null) {
              stageRows.put(id, Stage.CHECKS, p.round(), "execution", "skipped", null, null, now, now);
            }
            for (RunTickets.Role role : WorkProfiles.roles(p)) {
              StageRows.Result check = result(file, Stage.CHECKS, p.round(), role.part());
              if (check == null || !"done".equals(check.state())) {
                stageRows.put(id, Stage.CHECKS, p.round(), role.part(), "skipped", null, null, now, now);
              }
            }
          }
          if (!p.off().contains(Stage.FINDINGS)) {
            stageRows.put(id, Stage.FINDINGS, p.round(), MAIN, "skipped", report, null, now, now);
          }
        });
        List<StageSession> retired = WorkProfiles.roles(p).stream().map(role -> stageSession(run, role))
            .filter(Objects::nonNull).filter(this::retire).toList();
        retired.forEach(this::releasePlace);
      }
      int open = report.path("findings").size();
      String summary = (p.workProfile() == null ? "Ready to hand off" : "Hand off with exceptions") + (open == 0 ? "" : " · "
          + StageReports.count(open, "finding left open", "findings left open"));
      stageItem(run, p.stage(), p.stage() == Stage.FINDINGS ? "You skipped the findings"
          : "You skipped the remaining checks", summary, "warning");
      run.items().flush();
      announce(run);
    }
    return get(id);
  }

  /** The person sends a run that stopped after its rounds of checks back to Plan, with its findings. */
  public RunView sendBackToPlan(String id) {
    return afterRounds(id, true);
  }

  /** The person allows a run that stopped after its rounds of checks one more: the agent fixes the findings. */
  public RunView allowRound(String id) {
    return afterRounds(id, false);
  }

  private RunView afterRounds(String id, boolean toPlan) {
    ActiveRun run = active(id);
    synchronized (run) {
      sendable(run);
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = stagesOf(row);
      if (p.stage() != Stage.FINDINGS || !WAIT_ROUNDS.equals(p.waiting())) {
        throw ProblemException.conflict("Nothing to decide", "The run doesn't wait for a decision on its findings.");
      }
      if (toPlan && p.off().contains(Stage.PLAN)) {
        throw ProblemException.conflict("Plan is off", "The plan is off for this run: allow one more round, or write "
            + "to the agent what to change.");
      }
      StageRows.Found file = stageRows.find(row);
      StageRows.Result stuck = file.verified() ? result(file, Stage.FINDINGS, p.round(), MAIN) : null;
      if (stuck == null || stuck.report() == null) {
        throw RunRows.changedOutside();
      }
      int round = p.round();
      String rounds = StageReports.count(round, "round", "rounds");
      if (toPlan) {
        stageItem(run, Stage.FINDINGS, "You sent the run back to Plan", null, "info");
        // Every later stage runs again, and the rounds of checks count afresh from there.
        pipelines.update(row, q -> q.withLimit(q.round() + PipelineRules.ROUNDS));
        sendFindings(run, row, (ObjectNode) stuck.report().deepCopy(), Stage.PLAN, "The person sent the run back to Plan after "
            + rounds + " of checks.");
      } else {
        stageItem(run, Stage.FINDINGS, "You allowed one more round", null, "info");
        pipelines.update(row, q -> q.withLimit(q.round() + 1));
        sendFindings(run, row, (ObjectNode) stuck.report().deepCopy(), Stage.IMPLEMENTATION, "The person allowed one more round "
            + "of checks after " + rounds + ".");
      }
      run.items().flush();
      announce(run);
    }
    return get(id);
  }

  /** Whether the round's checks have started: their first start records the changes they check. */
  private static boolean checksStarted(StageRows.Found file, int round) {
    return file.verified() && result(file, Stage.CHECKS, round, TREE) != null;
  }

  /** The result of {@code stage}'s part {@code part} in {@code round}, or {@code null}. */
  private static StageRows.Result result(StageRows.Found file, Stage stage, int round, String part) {
    for (StageRows.Result r : file.results()) {
      if (r.stage() == stage && r.round() == round && r.part().equals(part)) {
        return r;
      }
    }
    return null;
  }

  /** The latest report of {@code stage}, or {@code null} while none was given. */
  private static StageRows.Result latestDone(StageRows.Found file, Stage stage) {
    StageRows.Result found = null;
    for (StageRows.Result r : file.results()) {
      if (r.stage() == stage && MAIN.equals(r.part()) && "done".equals(r.state()) && r.report() != null
          && (found == null || r.round() >= found.round())) {
        found = r;
      }
    }
    return found;
  }

  /** The latest report of {@code stage} as plain text for another session, or {@code null} when it is off or has none. */
  private static String reportText(StageRows.Found file, PipelineRows.Pipeline p, Stage stage) {
    StageRows.Result r = p.off().contains(stage) ? null : latestDone(file, stage);
    return r == null ? null : StageReports.text(stage, r.report());
  }

  /** The run's changes as they are now, to tell whether they changed while the checks ran; {@code null} unread. */
  private String tree(DevelopmentRunEntity row) {
    try {
      return localFingerprint(reviewed(row, false), false);
    } catch (RuntimeException e) {
      LOG.warn("Development run {}: changes not read for the checks: {}", row.getId(), e.getClass().getSimpleName());
      return null;
    }
  }

  /**
   * The hand-off's warning when the changes differ from the ones the latest round of checks read: a file changed or a
   * branch came in after them, so their verdicts don't cover what would go out. {@code null} when they match, before
   * Hand off, for a run whose checks never read its changes, and when either can't be read.
   */
  private String uncheckedChanges(DevelopmentRunEntity row) {
    PipelineRows.Pipeline p = stagesNow(row);
    if (p == null || p.off().contains(Stage.CHECKS) || p.stage() != Stage.HAND_OFF && p.stage() != Stage.CLOSE) {
      return null;
    }
    StageRows.Found file = stageRows.find(row);
    StageRows.Result read = null;
    for (StageRows.Result r : file.verified() ? file.results() : List.<StageRows.Result>of()) {
      if (r.stage() == Stage.CHECKS && TREE.equals(r.part()) && (read == null || r.round() > read.round())) {
        read = r;
      }
    }
    String before = read == null || read.report() == null ? null : read.report().path("tree").asString(null);
    String now = before == null ? null : tree(row);
    return now == null || now.equals(before) ? null : "Files changed after the checks read them, so their verdicts "
        + "don't cover the changes as they are now. Look through the changes before you hand them off.";
  }

  /** What a run changed, for a session that checks the work: the changed files with their counts. */
  public record CheckChanges(List<ChangedFile> files, int insertions, int deletions, int masked, String read) {}

  /**
   * A part of one changed file's masked diff, for a session that checks the work: {@code next} is the offset of the
   * part after it, {@code null} at the end; {@code total} the diff's length; {@code truncated}: the diff was cut at
   * 1 MiB before it was split.
   */
  public record CheckDiff(String path, int offset, Integer next, int total, boolean truncated, int masked,
      String diff) {}

  /** The run's changed files for a session that checks its work. */
  public CheckChanges changesForCheck(RunTickets.Access access) {
    DevelopmentRunEntity row = checking(access);
    DiffView d = diff(row.getId());
    return new CheckChanges(d.files(), d.insertions(), d.deletions(), d.masked(), "Read each file's diff with "
        + "get_diff, in parts of at most " + DIFF_PART + " characters: call it again with the offset it returns as "
        + "next until next is null.");
  }

  /**
   * One part of a changed file's diff for a session that checks the work, from {@code offset}: at most
   * {@link #DIFF_PART} characters, ending at a line's end where one is in reach.
   */
  public CheckDiff diffForCheck(RunTickets.Access access, String path, int offset) {
    DevelopmentRunEntity row = checking(access);
    if (offset < 0) {
      throw ProblemException.unprocessable("Offset", "Give 0 for the start, or the next that get_diff returned.",
          "/offset");
    }
    FileDiffView file = fileDiff(row.getId(), path, null);
    String text = file.diff();
    if (offset > text.length()) {
      throw ProblemException.unprocessable("Offset", "The diff of this file has " + text.length() + " characters.",
          "/offset");
    }
    int end = Math.min(text.length(), offset + DIFF_PART);
    if (end < text.length()) {
      int line = text.lastIndexOf('\n', end - 1);
      if (line >= offset) {
        end = line + 1;
      } else if (Character.isHighSurrogate(text.charAt(end - 1))) {
        end--;
      }
    }
    return new CheckDiff(file.file().path(), offset, end < text.length() ? end : null, text.length(),
        file.truncated(), file.masked(), text.substring(offset, end));
  }

  /** The run's row for a session that checks its work; 409 for every other session. */
  private static DevelopmentRunEntity checking(RunTickets.Access access) {
    if (!access.role().checks()) {
      throw ProblemException.conflict("Not this session's tool", "Only the separate sessions that check the work "
          + "read its changes this way.");
    }
    return access.verifiedRun();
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
      if (watchableState(row.getState()) && following(id) != null) {
        // Keep the previous inactive state so continuing this watch never starts an agent process.
        DevelopmentRunEntity stopped = rows.update(id, r -> {
          r.setWaiting(r.getState());
          r.setState(ActiveRun.STOPPED);
        });
        events.changed(id, ActiveRun.STOPPED, null, stopped.getLastSeq());
        return get(id);
      }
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

  /**
   * Starts the agent again on a stopped, failed, interrupted or handed-off run: its conversation resumes (as each
   * agent resumes its own), with new tokens for the run's endpoints that are still there, and waits for the person's
   * next message.
   */
  public RunView resume(String id) {
    return resume(id, false);
  }

  /** Continues a stopped or interrupted stage when requested. A pending decision still waits on reopen. */
  public RunView resume(String id, boolean continueStage) {
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      boolean stopped = ActiveRun.STOPPED.equals(row.getState());
      if (continueStage && !stopped && !ActiveRun.INTERRUPTED.equals(row.getState())) {
        throw ProblemException.conflict("Run cannot continue its stage", "Only a stopped or interrupted run can continue its stage.");
      }
      if (stopped && watchableState(row.getWaiting())) {
        stagesOf(row);
        requireOpen(row);
        DevelopmentRunEntity resumed = rows.update(id, r -> {
          r.setState(r.getWaiting());
          r.setWaiting(null);
        });
        events.changed(id, resumed.getState(), null, resumed.getLastSeq());
        return get(id);
      }
      String message = continueStage ? continuation(row, stagesOf(row)) : null;
      restart(id, null, message == null ? null : MessageDraft.fromGateRook(message));
      return get(id);
    }
  }

  private static boolean watchableState(String state) {
    return ActiveRun.READY.equals(state) || HANDED_OFF.equals(state);
  }

  private String continuation(DevelopmentRunEntity row, PipelineRows.Pipeline p) {
    if (p.waiting() != null) return null;
    if (p.stage() == Stage.CLOSE) {
      StageRows.Found file = stageRows.find(row);
      if (!file.verified()) throw RunRows.changedOutside();
      StageRows.Result env = result(file, Stage.CLOSE, p.round(), ENVIRONMENT);
      StageRows.Result retro = result(file, Stage.CLOSE, p.round(), RETRO);
      if (env != null && WORKING.equals(env.state())) return FirstMessage.environment(environmentCases(row, p));
      if (retro != null && WORKING.equals(retro.state())) {
        return FirstMessage.retro(row.getIssueKey(), row.getScopeKey(), projectRulesOf(row));
      }
      return null;
    }
    if (p.stage() != Stage.BRIEF && p.stage() != Stage.PLAN && p.stage() != Stage.IMPLEMENTATION) return null;
    String message = "Continue the " + p.stage().label() + " stage of " + row.getIssueKey()
        + " from where you stopped. Ask again if you need an answer or permission.";
    return row.getSessionId() != null ? message
        : FirstMessage.instructions(row.getIssueKey(), repositories(row), scratch(row.getId()), stageGuide(row))
            + "\n\n" + message;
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
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      ActiveRun previous = active.get(id);
      if (change != null) {
        change.check(row);
      }
      if (previous != null && change == null) {
        throw ProblemException.conflict("Already running", "This run is running already.");
      }
      if (DISCARDED.equals(row.getState())) {
        throw discarded();
      }
      requireOpen(row);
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
      broker.stagedPlanning(stagedPlanning(row));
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
      if (first != null) {
        // The turn that woke the conversation must be waiting before the reopened process can finish or fail.
        run.enqueue(first.gateRook() ? ActiveRun.Queued.fromGateRook(run.nextId("user"), first.text(), clock.instant(),
            run.items().seq()) : new ActiveRun.Queued(run.nextId("user"), first.text(), attachments, clock.instant(),
            run.items().seq()));
      }
      adopt(run, slot, account.id(), issued.tokenIds());
      try {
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
            found.program(), worktree, runDir, accountEnv, new AgentSession.Settings(mode, starting.getModel(),
                starting.getEffort()), servers(run, issued.endpoints()), run.broker().paths().readOnly(),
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

  /** Under the run's lock: a resume, hand-off or discard waits, and a resume then knows what this brought in. */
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
          found.program(), dir, dir, accountEnv, new AgentSession.Settings(Mode.of(row.getMode()), row.getModel(),
              row.getEffort()), List.of(), List.of(), row.getSessionId()), new Reader(written))) {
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
      if (run != null) {
        stopActive(run);
      }
      List<RunRepository> all = repositories(row);
      try {
        RunWorkspace.remove(new Worktrees(git), all, all.size() > 1 ? RunWorkspace.workingDirectory(all) : null);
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
        STAGE_FOLDERS.forEach(name -> deleteTree(parent.resolve(id + "-" + name)));
      }
      RunScratch scratches = scratches();
      if (scratches != null) {
        scratches.delete(id);
      }
      DevelopmentRunEntity done = rows.update(id, r -> {
        r.setState(DISCARDED);
        r.setWaiting(null);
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

  // ── Review and hand-off ─────────────────────────────────────────────────────────────────────────────────────

  /** What the run changed since its base, as a hand-off would commit it; the diff is masked. */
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
        repositoryPatches.add(new RepositoryPatch(label, patch.length(), length));
      }
      patch.append(safe.text(), 0, length);
      truncated |= r.truncated() || headerLength < header.length() || length < safe.text().length();
      uncommitted |= r.uncommitted();
      insertions += r.insertions();
      deletions += r.deletions();
      masked += safe.outcome().fields();
      ahead += r.commitsAhead();
    }
    return new DiffView(row.getId(), row.getBaseSha(), checked.size() == 1 ? checked.getFirst().changes().headSha()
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

  /** Binds the reviewed checkout and revision to its local repository, independent of any remote configuration. */
  private static String localFingerprint(List<Reviewed> checked, boolean head) {
    if (!head && checked.size() == 1) return revision(checked.getFirst(), false);
    return digest(checked.stream().map(t -> List.of(t.repo().id(), t.repo().branch(), t.repo().baseBranch(),
        t.repo().worktree(), t.changes().headRef(), revision(t, head))).toList());
  }

  private static String revision(Reviewed target, boolean head) {
    Changes.Review r = target.changes();
    if (head) return r.headSha();
    // Older runs without a recorded base compare against HEAD. Two reviews may have identical trees
    // but different patches when HEAD moves between them.
    return r.baseSha().equals(target.repo().baseSha()) ? r.treeSha() : digest(List.of(r.baseSha(), r.treeSha()));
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

  private List<Reviewed> reviewed(DevelopmentRunEntity row, boolean forHandOff) {
    HandOffView last = handoff(row);
    List<RunRepository> repos = repositories(row);
    List<Reviewed> out = new ArrayList<>();
    Scope scope = forHandOff ? Scope.ENTIRE_WORKSPACE : Scope.RECORDED_REPOSITORIES;
    for (RunRepository repo : repos) {
      Changes.Review r = review(row, repo, null, scope);
      RepositoryHandOff previous = last == null ? null : last.repositories().stream()
          .filter(x -> repo.id().equals(x.id())).findFirst().orElse(null);
      if (last != null && last.repositories().isEmpty() && repos.size() == 1 && last.commitSha() != null) {
        previous = new RepositoryHandOff(repo.id(), display(repo.folder()), repo.branch(), last.commitSha(),
            last.pullRequestUrl(), last.compareUrl(), last.via(), true);
      }
      Path worktree = Path.of(repo.worktree());
      String parent = previous == null ? repo.baseSha() : previous.commitSha();
      out.add(new Reviewed(repo, r, previous, forHandOff && !nothingNew(worktree, r, parent), pushTarget(worktree),
          new GitRemotes(git).origin(worktree).orElse(null)));
    }
    return out;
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

  /**
   * What a hand-off of the run would do now: the commit, the push, the pull request and the issue's comment and move,
   * with what to check first (values that look like secrets, hooks inside the worktree) and what keeps it from
   * happening. The person confirms it with its {@code headSha} and {@code treeSha}.
   */
  public HandOffPlan handOffPlan(String id) {
    DevelopmentRunEntity row = verified(id);
    if (DISCARDED.equals(row.getState())) {
      throw discarded();
    }
    List<String> problems = new ArrayList<>();
    List<String> warnings = new ArrayList<>();
    ActiveRun run = active.get(id);
    if (run != null && !ActiveRun.IDLE.equals(run.state())) {
      problems.add("The agent is still working. Wait for it to finish its turn or interrupt it.");
    }
    String connection = connectionProblem(row);
    if (connection != null) {
      problems.add(connection);
    }
    List<Reviewed> checked = reviewed(row, true);
    HandOffView last = handoff(row);
    boolean partial = last != null && last.partial();
    List<String> localMergeProblems = new ArrayList<>(problems);
    // A pull request left out is still to do, by GateRook or by the agent when GateRook has no way to open it.
    if (checked.stream().noneMatch(t -> t.needsPush() || t.pullRequestPending()) && !partial) {
      problems.add("Nothing to hand off: the worktree has no changes since " + since(row) + ".");
    }
    DiffView diff = diff(row, checked);
    List<RepositoryPlan> plans = new ArrayList<>();
    Set<String> suggestions = rows.reviewTargets(id);
    for (Reviewed t : checked) {
      RunRepository repo = t.repo();
      Path worktree = Path.of(repo.worktree());
      if (t.preparedTreeChanged()) {
        problems.add(pendingPushProblem(t));
      }
      if (t.needsPush() && t.pushTarget() == null) {
        problems.add("The project " + display(repo.folder()) + " has no remote named origin to push " + repo.branch()
            + " to.");
      } else if (t.needsPush() && pushDestinations(t).isEmpty()) {
        problems.add("GateRook could not identify the push destination of " + display(repo.folder())
            + ". Configure a Git URL or filesystem path for origin before handing off.");
      }
      if (t.changes().hooks() != null) {
        Path hooks = t.changes().hooks();
        String where = hooks.startsWith(worktree) ? worktree.relativize(hooks).toString() : display(hooks.toString());
        warnings.add("The hooks in " + where + " don't run at hand-off: the agent could have changed them.");
      }
      String markers = conflictMarkers(t);
      boolean merging = markers != null;
      if (merging && !markers.isEmpty()) {
        String problem = "Resolve the merge conflicts in " + (checked.size() > 1 ? display(repo.folder()) + ": " : "")
            + markers + ", or cancel that merge.";
        problems.add(problem);
        localMergeProblems.add(problem);
      }
      var origin = t.origin();
      String prUrl = t.previous() == null ? null : t.previous().pullRequestUrl();
      String via = prUrl != null ? "open" : origin == null ? null : via(origin, row, repo);
      var targets = via == null ? Worktrees.PullRequestTargets.NONE : alternativePrTargets(t, partial, suggestions);
      plans.add(new RepositoryPlan(repo.id(), display(repo.folder()), repo.branch(), repo.baseBranch(),
          t.baseRepository(), via, prUrl, t.needsPush(),
          pushDestinations(t), targets.defaultTarget(), targets.suggestedTargets(), publicationBranches(t, false),
          t.hasReviewedDelta(), publicationBranches(t, true), t.pullRequestPending(), merging));
    }
    int secrets = diff.masked();
    if (secrets > 0) {
      warnings.add(secrets + (secrets == 1 ? " value in the changes looks" : " values in the changes look")
          + " like secrets. Review these files before committing. The diff masks these values and Git stores them in full.");
    }
    List<String> guarded = diff.files().stream().filter(ChangedFile::protectedPlace).map(ChangedFile::path).toList();
    if (!guarded.isEmpty()) {
      warnings.add(protectedPlaces(guarded));
    }
    String evidenceProblem = profiledHandOffProblem(row, stagesChecked(row), checked);
    if (evidenceProblem != null) {
      problems.add(evidenceProblem);
      localMergeProblems.add(evidenceProblem);
    }
    String unchecked = uncheckedChanges(row);
    if (unchecked != null) {
      warnings.add(unchecked);
    }
    List<HandOffMove> moves = List.of();
    RunSettings settings = null;
    if (connection == null) {
      try {
        settings = trackers.runSettings(row.getConnectionId(), false);
        moves = preferred(trackers.handOffMoves(ref(row)), settings.handOffStatus());
      } catch (ProblemException e) {
        warnings.add("The ticket system didn't say what to do with " + row.getIssueKey() + ": " + e.getMessage());
      }
    }
    RepositoryPlan first = plans.getFirst();
    String summary = lastText(id);
    return new HandOffPlan(id, publicationHead(checked), diff.treeSha(), first.branch(), first.baseBranch(), first.repository(),
        first.pullRequestVia(), first.pullRequestUrl(),
        mask(row.getIssueKey() + ": " + (row.getIssueSummary() == null ? "" : row.getIssueSummary())).text(),
        summary, moves, diff.files(), diff.insertions(), diff.deletions(), diff.uncommitted(), diff.commitsAhead(),
        secrets, List.copyOf(warnings), List.copyOf(problems), settings != null && settings.handOffComment(),
        settings == null || !settings.offers().worklog() ? null : settings.worklog(),
        checked.size() == 1 ? pullRequestBody(row, checked.getFirst().origin(), summary, settings != null && settings.fixes())
            : Objects.toString(summary, ""), plans, localFingerprint(checked, true), List.copyOf(localMergeProblems));
  }

  private Map<String, String> publicationBranches(Reviewed target, boolean localMerge) {
    if (localMerge ? !target.hasReviewedDelta()
        : !(target.needsPush() || target.pullRequestPending()) || pushDestinations(target).size() != 1) {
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

  /** Start an ordinary conversation turn with the person's pull request request, bound to this review. */
  public Sent publishWithAgent(String id, String action, long generation, String headSha, String treeSha,
      Map<String, BranchTip> targets) {
    if (!"pr".equals(action)) {
      throw ProblemException.unprocessable("Publication action", "Choose pr. GateRook makes local merges itself.",
          "/action");
    }
    verified(id);
    synchronized (lock(id)) {
      rejectHandOff(id);
      DevelopmentRunEntity row = verified(id);
      if (generation != row.getAgentGeneration()) throw recipientChanged();
      HandOffView previous = handoff(row);
      requirePublicationMode(row);
      if (previous != null && previous.partial()) {
        throw ProblemException.conflict("Hand-off incomplete", "Finish the pending hand-off before asking the agent to publish.");
      }
      String connection = connectionProblem(row);
      if (connection != null) throw ProblemException.conflict("Publication unavailable", connection);
      requireHandOffStage(row);
      ActiveRun run = active.get(id);
      requireIdle(row, run);
      List<Reviewed> checked = reviewed(row, true);
      if (!publicationHead(checked).equals(headSha) || !localFingerprint(checked, false).equals(treeSha)) throw stale();
      List<AgentPublication.Repository> selected = new ArrayList<>();
      for (Reviewed t : checked) {
        if (!t.needsPush() && !t.pullRequestPending()) continue;
        RunRepository repo = t.repo();
        BranchTip target = targets.get(repo.id());
        if (target == null || !target.sha().equals(publicationBranches(t, false).get(target.branch()))
            || t.origin() == null) {
          throw ProblemException.conflict("Target branch unavailable", "Refresh Review and choose a current target for each changed repository.");
        }
        // The agent starts inside this worktree, or at its parent in a multi-repository workspace.
        String relativeTree = checked.size() == 1 ? "." : Path.of(repo.worktree()).getFileName().toString();
        AgentPublication.PullRequestRemote remote = new AgentPublication.PullRequestRemote(
            mask(pushDestinations(t).getFirst()).text(), t.baseRepository(), sha256(t.pushTarget().getBytes(StandardCharsets.UTF_8)));
        selected.add(new AgentPublication.Repository(relativeTree, repo.branch(), t.changes().baseSha(),
            t.changes().headSha(), t.changes().treeSha(), target.branch(), target.sha(), remote));
      }
      if (selected.isEmpty() || selected.size() != targets.size()) {
        throw ProblemException.conflict("Branch selection changed", "Choose one target for every changed repository in this review.");
      }
      String instruction = AgentPublication.message(row.getIssueKey(), selected);
      Masker.MaskedText masked = mask(instruction);
      if (!instruction.equals(masked.text())) {
        throw ProblemException.conflict("Publication details masked", "A repository name, path or branch contains sensitive data. Review its configuration before publishing.");
      }
      MessageDraft draft = new MessageDraft(text(instruction, MAX_MESSAGE, "/targets"), List.of());
      // From Hand off the agent's turn opens the pull request, and the work stays where it is (stagesBeforeTurn).
      PipelineRows.Pipeline stages = stagesNow(row);
      boolean publishing = stages != null && stages.stage() == Stage.HAND_OFF;
      if (publishing) {
        pipelines.update(row, q -> q.at(q.stage(), WAIT_PUBLISH));
      }
      boolean queued;
      try {
        if (run == null) {
          queued = deliverMessage(row, draft, generation, false, HANDED_OFF.equals(row.getState()));
        } else {
          synchronized (run) {
            if (active.get(id) != run || !ActiveRun.IDLE.equals(run.state()) || !run.queue().isEmpty()) throw publicationBusy();
            requirePublicationMode(verified(id));
            queued = acceptMessage(run, draft, generation, false);
          }
        }
      } catch (RuntimeException e) {
        if (publishing) {
          pipelines.update(row, q -> WAIT_PUBLISH.equals(q.waiting()) ? q.at(q.stage(), null) : q);
        }
        throw e;
      }
      if (publishing) {
        askedAgentToOpen(row, stages, targets.keySet());
      }
      return new Sent(get(id), 0, List.of(), queued);
    }
  }

  /**
   * Merges the reviewed work into the local branches the person chose in Review, one per changed repository. GateRook
   * makes each merge itself, since the agent can't write git's own files: it commits the run's uncommitted work on
   * the run branch, then merges with {@link Changes#mergeInto}, also into a branch checked out in another folder. A
   * repository whose changes conflict with its target is left as it was, with the files named.
   */
  public Merged mergeLocally(String id, String headSha, String treeSha, Map<String, BranchTip> targets) {
    verified(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = mergeable(id);
      requireHandOffStage(row);
      ActiveRun run = active.get(id);
      requireIdle(row, run);
      List<Reviewed> checked = reviewed(row, true);
      if (!localFingerprint(checked, true).equals(headSha) || !localFingerprint(checked, false).equals(treeSha)) {
        throw stale();
      }
      List<Reviewed> changed = checked.stream().filter(Reviewed::hasReviewedDelta).toList();
      if (changed.isEmpty() || changed.size() != targets.size()) {
        throw ProblemException.conflict("Branch selection changed", "Choose one target for every changed repository in this review.");
      }
      List<LocalMerge> merges = new ArrayList<>();
      for (Reviewed t : changed) {
        BranchTip target = targets.get(t.repo().id());
        if (target == null || !target.sha().equals(publicationBranches(t, true).get(target.branch()))) {
          throw ProblemException.conflict("Target branch unavailable", "Refresh Review and choose a current target for each changed repository.");
        }
        merges.add(mergeInto(row, run, t, target, merges));
      }
      if (merges.stream().allMatch(m -> m.conflicts().isEmpty())) {
        mergedHere(row, merges, false);
      }
      return new Merged(get(id), List.copyOf(merges));
    }
  }

  /**
   * The agent's merge of one repository's work into a local branch ({@code merge_branch}). The person allows it
   * first, unless the run bypasses permissions; Plan only refuses it. A run with stages merges only on Hand off, where
   * the merge that leaves every changed repository's work in a local branch hands the work off, as the person's merge
   * from Hand off does.
   *
   * @param repository the repository's worktree folder name in a workspace of several, else {@code null}
   * @return what to tell the agent
   */
  public String mergeForAgent(RunTickets.Access access, String repository, String target) {
    String id = access.runId();
    ActiveRun run = access.activeRun();
    DevelopmentRunEntity seen = access.verifiedRun();
    // Refused before the person is asked: a merge the run's stages don't allow isn't theirs to answer.
    requireAgentMergeStage(seen);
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
      // The stage can have changed while the person decided.
      requireAgentMergeStage(row);
      Reviewed now = agentRepository(row, repository);
      String sha = localBranches(now.repo()).get(target);
      if (sha == null) {
        throw ProblemException.conflict("No such branch", "There is no local branch " + target + " to merge into.");
      }
      LocalMerge m = mergeInto(row, run, now, new BranchTip(target, sha), List.of());
      if (!m.conflicts().isEmpty()) {
        String conflict = "Nothing was merged: the changes conflict with " + target + " in "
            + String.join(", ", m.conflicts()) + ". ";
        // On Hand off the work stays as it was checked: bringing the branch in changes it, so that is Implementation's.
        throw ProblemException.conflict("Merge conflicts", conflict + (stagesNow(row) == null
            ? "Call update_from_branch with target " + target + " to bring it into the task, resolve the conflict "
                + "markers in those files, then call merge_branch again."
            : "On Hand off the work stays as it was checked: tell the person, and end your turn. Their next message "
                + "takes the run back to Implementation, where you bring " + target + " in with update_from_branch "
                + "and resolve the conflicts."));
      }
      boolean handedOff = agentMerged(row, m);
      PipelineRows.Pipeline after = handedOff ? stagesNow(rows.get(row.getId())) : null;
      return "Merged " + m.branch() + " into " + target + " as " + m.sha() + (m.checkout() == null ? "."
          : ", and updated its checkout in " + m.checkout() + ".") + (after == null ? ""
          : after.off().contains(Stage.CLOSE) ? " The work is handed off, and nothing follows it: the run ends with "
              + "your turn."
          : " The work is handed off: GateRook tells you if Close needs you.");
    }
  }

  /**
   * Brings the local branch the person chose into one repository of the run, as GitHub's Update branch does: the
   * run's uncommitted work is committed first, then {@link Changes#bringIn} merges the branch. Conflicts stay in the
   * worktree for the agent or the person to resolve; Review compares against the branch while they wait.
   */
  public BroughtIn bringIn(String id, String repositoryId, BranchTip target) {
    verified(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = mergeable(id);
      requireBringInStage(row, false);
      ActiveRun run = active.get(id);
      requireIdle(row, run);
      RunRepository repo = repositories(row).stream().filter(r -> r.id().equals(repositoryId)).findFirst()
          .orElseThrow(() -> ProblemException.notFound("No such repository", "This run has no such repository."));
      return bringIn(row, run, repo, target);
    }
  }

  /**
   * The agent's {@code update_from_branch}: asked in Ask me, refused in Plan only, at once otherwise. A run with stages
   * takes a branch in only until its work is reported.
   */
  public BroughtIn bringInForAgent(RunTickets.Access access, String repository, String target) {
    String id = access.runId();
    ActiveRun run = access.activeRun();
    DevelopmentRunEntity seen = access.verifiedRun();
    requireBringInStage(seen, true);
    Reviewed t = agentRepository(seen, repository);
    allowAgent(access, seen, "Bring " + target + " into " + t.repo().branch(), "GateRook commits the task's "
        + "uncommitted work, then merges " + target + " into the task branch. Conflicts stay in the files to resolve.",
        "Bring it in", false);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = mergeable(id);
      access.verifiedRun();
      requireBringInStage(row, true);
      RunRepository repo = agentRepository(row, repository).repo();
      String sha = localBranches(repo).get(target);
      if (sha == null) {
        throw ProblemException.conflict("No such branch", "There is no local branch " + target + " to bring in.");
      }
      return bringIn(row, run, repo, new BranchTip(target, sha));
    }
  }

  /** Cancels the merge a {@link #bringIn} left waiting for its conflicts: the worktree returns to its last commit. */
  public RunView cancelBringIn(String id, String repositoryId) {
    verified(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = mergeable(id);
      requireIdle(row, active.get(id));
      RunRepository repo = repositories(row).stream().filter(r -> r.id().equals(repositoryId)).findFirst()
          .orElseThrow(() -> ProblemException.notFound("No such repository", "This run has no such repository."));
      try {
        checkRepository(row, repo, Scope.ENTIRE_WORKSPACE);
        changes.abortBringIn(Path.of(repo.worktree()), repo.branch());
      } catch (GitException e) {
        throw ProblemException.conflict("Merge", shown(e.getMessage()));
      }
      return get(id);
    }
  }

  /**
   * The work of a run with stages leaves this computer only from Hand off, the person's decision once the work was
   * reported and checked: before it nothing would have checked what goes out, and after it the run waits on Close for
   * what was handed off, so a change goes back through Implementation and the checks first. A hand-off that stopped
   * partway stopped on Hand off, and is finished there: once a message took the work back, finishing it elsewhere
   * would push changes nothing checked. A run without stages has no such order.
   */
  private String profiledHandOffProblem(DevelopmentRunEntity row, PipelineRows.Pipeline p, List<Reviewed> checked) {
    if (p == null || p.workProfile() == null || p.stage() != Stage.HAND_OFF) return null;
    StageRows.Found file = stageRows.find(row);
    if (!file.verified()) throw RunRows.changedOutside();
    String current = localFingerprint(checked, false);
    StageRows.Result exceptions = result(file, Stage.FINDINGS, p.round(), MAIN);
    if (exceptions != null && "skipped".equals(exceptions.state()) && exceptions.report() != null
        && current != null && current.equals(exceptions.report().path("acceptedTree").asString(null))) return null;
    StageRows.Result inspected = result(file, Stage.CHECKS, p.round(), TREE);
    boolean same = current != null && inspected != null && inspected.report() != null
        && current.equals(inspected.report().path("tree").asString(null));
    if (same && verificationEvidence != null && verificationEvidence.satisfied(row.getId(), verificationTarget(row, p, checked))) return null;
    return "Verification or an accepted exception must cover the changes being handed off. Request changes, then verify this revision.";
  }

  private void requireVerifiedHandOff(DevelopmentRunEntity row, PipelineRows.Pipeline p) {
    if (p == null || p.workProfile() == null) return;
    String problem = profiledHandOffProblem(row, p, reviewed(row, false));
    if (problem != null) throw ProblemException.conflict("Verification changed", problem);
  }

  private void requireHandOffStage(DevelopmentRunEntity row) {
    PipelineRows.Pipeline p = stagesChecked(row);
    if (p == null || p.stage() == Stage.HAND_OFF) {
      requireVerifiedHandOff(row, p);
      return;
    }
    boolean checks = !p.off().contains(Stage.CHECKS);
    throw ProblemException.conflict("Not on Hand off", p.stage().ordinal() < Stage.HAND_OFF.ordinal()
        ? "The run is on " + p.stage().label() + ". Its work is handed off on Hand off, once it is reported"
            + (checks ? " and checked." : ".")
        : "The work was handed off. Write to the agent to change it: the run goes back to Implementation, and "
            + (checks ? "the checks run again before the next hand-off." : "the work comes back to Hand off once it "
                + "is reported again."));
  }

  /**
   * The agent merges the run's work only on Hand off, once it is reported and checked, as the person's own ways of
   * handing it off do: before, nothing would have checked what goes into the branch, and after it a change goes back
   * through Implementation and the checks first. A run without stages has no such order.
   */
  private void requireAgentMergeStage(DevelopmentRunEntity row) {
    PipelineRows.Pipeline p = stagesChecked(row);
    if (p == null || p.stage() == Stage.HAND_OFF) {
      requireVerifiedHandOff(row, p);
      return;
    }
    boolean checks = !p.off().contains(Stage.CHECKS);
    throw ProblemException.conflict("Not on Hand off", p.stage().ordinal() < Stage.HAND_OFF.ordinal()
        ? "Nothing was merged: the run is on " + p.stage().label() + ". The work is merged on Hand off, once it is "
            + "reported" + (checks ? " and checked" : "") + ", and the person chooses there how it is handed off: "
            + "report it with report_work when it is done."
        : "Nothing was merged: the work was handed off. A change goes back to Implementation with the person's next "
            + "message" + (checks ? ", and the checks run again before the next hand-off." : "."));
  }

  /**
   * A branch comes into the run's work while it is made, until it is reported, and, for the person, on Hand off,
   * where a merge that conflicts brings its target in. While the checks read the reported work, and after the
   * hand-off, a change goes back through Implementation first: the agent's on the person's next message, so the
   * checks see it. A run without stages has no such order.
   */
  private void requireBringInStage(DevelopmentRunEntity row, boolean agent) {
    PipelineRows.Pipeline p = stagesChecked(row);
    if (p == null || p.stage().ordinal() <= Stage.IMPLEMENTATION.ordinal() || !agent && p.stage() == Stage.HAND_OFF) {
      return;
    }
    boolean checks = !p.off().contains(Stage.CHECKS);
    String why = switch (p.stage()) {
      case CHECKS, FINDINGS -> "the work is checked as " + (agent ? "you reported it" : "it was reported");
      case HAND_OFF -> "the work is handed off as it was " + (checks ? "checked" : "reported");
      default -> "the work was handed off";
    };
    String again = checks ? ", and the checks run again" : "";
    throw ProblemException.conflict("Not on " + p.stage().label(), agent
        ? "Nothing was brought in: " + why + ". Bring a branch in on Implementation, where the person's next message "
            + "takes the run back" + again + " after it."
        : "Nothing was brought in: " + why + ". Write to the agent to bring it in: the run goes back to "
            + "Implementation" + again + ".");
  }

  /** A verified run whose branches GateRook may merge now: not discarded and not partway through a hand-off. */
  private DevelopmentRunEntity mergeable(String id) {
    rejectHandOff(id);
    DevelopmentRunEntity row = verified(id);
    if (DISCARDED.equals(row.getState())) {
      throw discarded();
    }
    if (git == null) {
      throw gitMissing();
    }
    HandOffView previous = handoff(row);
    if (previous != null && previous.partial()) {
      throw ProblemException.conflict("Hand-off incomplete", "Finish the pending hand-off first.");
    }
    return row;
  }

  /** Nothing may change the worktree while GateRook reads and merges it: the agent's turn has ended. */
  private void requireIdle(DevelopmentRunEntity row, ActiveRun run) {
    String state = run == null ? row.getState() : run.state();
    if (!ActiveRun.IDLE.equals(state) && !ActiveRun.READY.equals(state) && !HANDED_OFF.equals(state)) {
      throw publicationBusy();
    }
  }

  /**
   * Waits for the person's answer when the run's mode asks: Plan only refuses, Ask me asks, and Edit in its worktree
   * asks only for {@code alwaysAsk} (a change outside the task); Bypass permissions goes ahead.
   */
  private void allowAgent(RunTickets.Access access, DevelopmentRunEntity row, String title, String detail,
      String allow, boolean alwaysAsk) {
    Mode mode = Mode.of(row.getMode());
    if (mode == Mode.PLAN) {
      throw ProblemException.conflict("Plan only", "Switch the run out of Plan only to change branches.");
    }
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
      if (b.sha() != null && !had) {
        settleBase(row.getId(), repo, worktree, target.sha());
      }
      if (run != null && !had) {
        run.notice(RunItem.Notice.Level.INFO, mask(b.sha() != null ? "Brought " + target.branch() + " into "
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
    if (!base.equals(repo.baseSha())) {
      settleBase(row.getId(), repo, worktree, base);
    }
    return commit;
  }

  /**
   * The commit a review compares the run against: the run's base, or the branch a waiting merge brings in when that
   * branch builds on the base, so the review shows the task's own changes and their resolution, not the branch's.
   */
  private String reviewBase(Path worktree, RunRepository repo) throws GitException {
    String merging = changes.mergingFrom(worktree);
    return merging != null && changes.contains(worktree, merging, repo.baseSha()) ? merging : repo.baseSha();
  }

  /**
   * Records {@code sha} as the repository's base once the run branch holds it and it builds on the old base. A branch
   * that went its own way leaves the base as it was: its changes then show as the task's own.
   */
  private void settleBase(String id, RunRepository repo, Path worktree, String sha) throws GitException {
    if (sha.equals(repo.baseSha()) || !changes.contains(worktree, sha, repo.baseSha())) {
      return;
    }
    rows.update(id, x -> {
      List<RunRepository> moved = RunWorkspace.repositories(x).stream().map(r -> r.id().equals(repo.id())
          ? new RunRepository(r.id(), r.folder(), r.worktree(), r.branch(), r.baseBranch(), sha) : r).toList();
      if (moved.getFirst().id().equals(repo.id())) {
        x.setBaseSha(sha);
      }
      x.setRepositories(RunWorkspace.encode(moved));
    });
  }

  private static void requirePublicationMode(DevelopmentRunEntity row) {
    Mode mode = Mode.of(row.getMode());
    if (mode == null || mode == Mode.PLAN) {
      throw ProblemException.conflict("Publication unavailable", "Choose a run mode that allows the agent to publish changes.");
    }
  }

  private static ProblemException publicationBusy() {
    return ProblemException.conflict("Agent unavailable", "Return to Review when the current turn has finished.");
  }

  private String pendingPushProblem(Reviewed target) {
    return "Restore the reviewed tree at " + target.previous().commitSha() + " in " + display(target.repo().worktree())
        + " before retrying its pending push.";
  }

  private Worktrees.PullRequestTargets alternativePrTargets(Reviewed target, boolean partial, Set<String> suggestions) {
    RunRepository repo = target.repo();
    if (target.origin() == null || (!target.needsPush() && !target.pullRequestPending()
        && !(partial && target.previous() != null))
        || (target.previous() != null && target.previous().via() != null)) {
      return Worktrees.PullRequestTargets.NONE;
    }
    try {
      return new Worktrees(git).pullRequestTargets(Path.of(repo.worktree()), repo.branch(), repo.baseBranch(), suggestions);
    } catch (GitException ignored) {
      return Worktrees.PullRequestTargets.NONE;
    }
  }

  /** The moves with the one to {@code status} preferred when the tracker offers it now; else as the tracker said. */
  private static List<HandOffMove> preferred(List<HandOffMove> moves, String status) {
    List<HandOffMove> out = new ArrayList<>();
    boolean found = false;
    for (HandOffMove m : moves) {
      boolean it = !found && m.status() != null && m.status().equalsIgnoreCase(status);
      found |= it;
      out.add(new HandOffMove(m.id(), m.label(), it, m.status()));
    }
    return found ? List.copyOf(out) : moves;
  }

  /** The pull request's description a hand-off suggests: the agent's summary, then {@code Fixes} when asked to. */
  private String pullRequestBody(DevelopmentRunEntity row, GitRemotes.Remote origin, String summary,
      boolean fixes) {
    String text = summary == null ? "" : summary.strip();
    String closing = fixes ? fixes(row, origin) : "";
    return closing.isEmpty() ? text : text.isEmpty() ? closing : text + "\n\n" + closing;
  }

  /**
   * Hands the work off as the person confirmed it: the agent stops; GateRook commits exactly the reviewed tree, as one
   * commit on the last one it pushed for the run (else the run's base), with the person's message, identity and
   * signing, and pushes the branch to origin: the agent's own commits never leave the computer, and hooks inside the
   * worktree don't run. It then opens the pull request
   * (a GitHub connection, else the GitHub CLI, else the compare page the app opens), comments on the issue, moves it
   * and logs the run's time on it. The run's tokens are revoked. A worktree that changed since the review is refused
   * with nothing done.
   *
   * @param pullRequestBody the pull request's description, masked, or {@code null} for the plan's
   * @param comment         the summary for the issue's comment, masked, or {@code null} for no comment; the comment
   *                        says it came from GateRook, names the agent, the account and the pull request, and marks the
   *                        summary unverified
   * @param moveId          one of the plan's moves, or {@code null} to leave the issue as it is
   * @param worklog         whether to log the run's time on the issue, or {@code null} for the connection's setting
   */
  public HandedOff handOff(String id, String headSha, String treeSha, String commitMessage, boolean pullRequest,
      boolean draft, String pullRequestBody, Map<String, String> pullRequestTargets, String comment,
      String moveId, Boolean worklog) {
    String message = text(commitMessage, MAX_COMMIT_MESSAGE, "/commitMessage");
    String note = comment == null || comment.isBlank() ? null : text(comment, MAX_COMMENT, "/comment");
    if (pullRequestBody != null && (pullRequestBody.length() > MAX_PULL_REQUEST_BODY
        || pullRequestBody.indexOf('\0') >= 0)) {
      throw ProblemException.unprocessable("Too long", "Write the pull request's description in at most 65,000 "
          + "characters.", "/pullRequestBody");
    }
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      if (DISCARDED.equals(row.getState())) {
        throw discarded();
      }
      // A connection that is gone ends every hand-off, whatever the stage: it is the answer that holds.
      String unavailable = connectionProblem(row);
      if (unavailable != null) {
        throw ProblemException.conflict("Hand-off unavailable", unavailable);
      }
      requireHandOffStage(row);
      RunSettings settings = trackers.runSettings(row.getConnectionId(), false);
      if (Boolean.TRUE.equals(worklog) && !settings.offers().worklog()) {
        throw ProblemException.unprocessable("No work log", trackers.connection(row.getConnectionId()).label()
            + " doesn't log work.", "/worklog");
      }
      boolean logWork = worklog != null ? worklog : settings.worklog();
      ActiveRun run = active.get(id);
      if (run != null) {
        // Checked and marked under the run's lock, as a message checks and starts a turn: no turn starts now.
        synchronized (run) {
          if (!ActiveRun.IDLE.equals(run.state())) {
            throw ProblemException.conflict("Agent working", "The agent is still working. Wait for it to finish its "
                + "turn or interrupt it first.");
          }
          handingOff.add(id);
        }
      } else {
        handingOff.add(id);
      }
      try {
        return handOff(row, run, headSha, treeSha, message, note, pullRequest, draft, pullRequestBody,
            pullRequestTargets, moveId, logWork, settings);
      } finally {
        handingOff.remove(id);
      }
    }
  }

  private HandedOff handOff(DevelopmentRunEntity row, ActiveRun run, String headSha, String treeSha, String message,
      String note, boolean pullRequest, boolean draft, String pullRequestBody, Map<String, String> pullRequestTargets,
      String moveId, boolean logWork, RunSettings settings) {
    String id = row.getId();
    List<Reviewed> checked = reviewed(row, true);
    if (!publicationHead(checked).equals(headSha) || !localFingerprint(checked, false).equals(treeSha)) {
      throw stale();
    }
    HandOffView last = handoff(row);
    boolean partial = last != null && last.partial();
    if (checked.stream().noneMatch(t -> t.needsPush() || pullRequest && t.pullRequestPending()
        && via(t.origin(), row, t.repo()) != null) && !partial) {
      throw ProblemException.conflict("Nothing to hand off", "The worktree has no changes since " + since(row) + ".");
    }
    Set<String> suggestions = pullRequestTargets.isEmpty() ? Set.of() : rows.reviewTargets(id);
    for (var choice : pullRequestTargets.entrySet()) {
      Reviewed target = checked.stream().filter(t -> t.repo().id().equals(choice.getKey())).findFirst().orElse(null);
      if (!pullRequest || target == null || !alternativePrTargets(target, partial, suggestions).offers(choice.getValue())
          || via(target.origin(), row, target.repo()) == null) {
        throw ProblemException.conflict("Pull request target unavailable",
            "Review the current pull request targets before handing off.");
      }
    }
    for (Reviewed t : checked) {
      if (t.preparedTreeChanged()) {
        throw ProblemException.conflict("Prepared commit changed", pendingPushProblem(t));
      }
      if (t.needsPush() && t.pushTarget() == null) {
        throw ProblemException.conflict("No origin", display(t.repo().folder()) + " has no remote named origin to push "
            + t.repo().branch() + " to.");
      }
      if (t.needsPush() && pushDestinations(t).isEmpty()) {
        throw ProblemException.conflict("Unknown push destination", "Configure a Git URL or filesystem path for origin in "
            + display(t.repo().folder()) + " before handing off.");
      }
    }
    IssueRef ref = ref(row);
    HandOffMove move = null;
    if (moveId != null) {
      move = trackers.handOffMoves(ref).stream().filter(m -> m.id().equals(moveId)).findFirst()
          .orElseThrow(() -> ProblemException.unprocessable("Move", "Choose one of the moves the hand-off "
              + "offered.", "/moveId"));
    }
    // Nothing may change the worktree while GateRook commits: the agent stops first.
    if (run != null) {
      stopActive(run);
    }
    Masker.MaskedText masked = mask(message);
    int maskedElsewhere = 0;
    // With nothing new to push, this hand-off only opens the pull request the last one left out: the issue was
    // updated then, so nothing more is written to it now, and the record keeps what that hand-off did.
    boolean followUp = last != null && !partial && checked.stream().noneMatch(Reviewed::needsPush);
    List<String> warnings = new ArrayList<>(partial || followUp ? last.warnings() : List.of());
    Map<String, RepositoryHandOff> results = new LinkedHashMap<>();
    for (Reviewed t : checked) {
      if (t.previous() != null) {
        results.put(t.repo().id(), t.previous());
      }
    }
    boolean issueUpdatesStarted = partial && last.issueUpdatesStarted() || followUp;
    for (Reviewed t : checked) {
      RunRepository repo = t.repo();
      Path worktree = Path.of(repo.worktree());
      RepositoryHandOff previous = t.previous();
      if (t.needsPush()) {
        // A previous attempt may have lost the push response. Reuse its exact SHA on retry.
        String sha;
        String base = repo.baseSha();
        if (previous != null && !previous.pushed()) {
          sha = previous.commitSha();
        } else {
          // A base branch brought in since the last push joins it as the commit's second parent.
          base = handOffBase(worktree, repo);
          List<String> parents = previous == null ? List.of(base) : holds(worktree, previous.commitSha(), base)
              ? List.of(previous.commitSha()) : List.of(previous.commitSha(), base);
          sha = commit(row, repo, t.changes(), parents, masked.text());
          try {
            settleBase(id, repo, worktree, base);
          } catch (GitException e) {
            throw ProblemException.conflict("Hand-off", shown(e.getMessage()));
          }
          previous = new RepositoryHandOff(repo.id(), display(repo.folder()), repo.branch(), sha,
              previous == null ? null : previous.pullRequestUrl(), null, null, false);
          results.put(repo.id(), previous);
          checkpoint(row, results, warnings, issueUpdatesStarted);
        }
        try {
          checkRepository(row, repo, Scope.ENTIRE_WORKSPACE);
          if (!Objects.equals(t.pushTarget(), pushTarget(worktree))) {
            throw stale();
          }
          changes.push(worktree, repo.branch(), sha, base);
        } catch (Changes.Stale e) {
          throw stale();
        } catch (GitException e) {
          String detail = e.getMessage();
          for (String address : t.pushTarget().lines().toList()) {
            detail = detail.replace(address, "origin");
          }
          throw ProblemException.conflict("Hand-off", shown(display(repo.folder()) + ": " + masker.log(detail)));
        }
        previous = new RepositoryHandOff(repo.id(), display(repo.folder()), repo.branch(), sha,
            previous.pullRequestUrl(), null, previous.pullRequestUrl() == null ? null : "open", true);
        results.put(repo.id(), previous);
        checkpoint(row, results, warnings, issueUpdatesStarted);
      }
      if (pullRequest && previous != null && previous.pullRequestUrl() == null && previous.via() == null
          && t.origin() != null && (t.needsPush() || partial || t.pullRequestPending())) {
        Masker.MaskedText body = mask(pullRequestBody != null ? pullRequestBody
            : pullRequestBody(row, t.origin(), lastText(id), settings.fixes()));
        maskedElsewhere += body.outcome().fields();
        String base = pullRequestTargets.getOrDefault(repo.id(), repo.baseBranch());
        PullRequest pr = openPullRequest(row, repo, worktree, t.origin(), base, masked.text(), body.text(), draft, warnings);
        results.put(repo.id(), new RepositoryHandOff(repo.id(), display(repo.folder()), repo.branch(), previous.commitSha(),
            pr.url(), pr.compareUrl(), pr.via(), true));
        checkpoint(row, results, warnings, issueUpdatesStarted);
      }
    }
    if (issueUpdatesStarted) {
      if (!followUp) {
        // A crash can leave the result of tracker writes unknown. Replaying a comment or work log would duplicate it.
        warnings.add("A previous hand-off stopped while updating the issue. Check its comment, work log and status.");
      }
    } else if (note != null || move != null || logWork) {
      checkpoint(row, results, warnings, true);
    }
    String agent = AgentCatalog.find(row.getAgent()).map(AgentSpec::name).orElse(row.getAgent());
    boolean commented = false;
    if (!issueUpdatesStarted && note != null) {
      try {
        // The comment is masked as a whole and says how many secrets were masked in it.
        maskedElsewhere += trackers.comment(ref, handOffComment(row, agent, results.values().stream()
            .map(RepositoryHandOff::pullRequestUrl).filter(Objects::nonNull).distinct().toList(), note));
        commented = true;
      } catch (ProblemException e) {
        warnings.add("GateRook could not comment on " + row.getIssueKey() + ": " + e.getMessage());
      }
    }
    Long logged = null;
    if (!issueUpdatesStarted && logWork) {
      // The run's time: from its start to its last change before this hand-off, in whole minutes, at least one.
      Instant until = row.getUpdatedAt() == null ? clock.instant() : row.getUpdatedAt();
      Duration spent = Duration.ofMinutes(Math.max(1, (Duration.between(row.getCreatedAt(), until).toSeconds()
          + 59) / 60));
      try {
        trackers.logWork(ref, row.getCreatedAt(), spent, agent + "'s run in GateRook on the branch "
            + row.getBranch() + ".");
        logged = spent.toSeconds();
      } catch (ProblemException e) {
        warnings.add("GateRook could not log the work on " + row.getIssueKey() + ": " + e.getMessage());
      }
    }
    String moved = null;
    if (!issueUpdatesStarted && move != null) {
      try {
        trackers.applyMove(ref, move.id());
        moved = "leave".equals(move.id()) ? null : move.label();
      } catch (ProblemException e) {
        warnings.add("GateRook could not move " + row.getIssueKey() + ": " + e.getMessage());
      }
    }
    HandOffView view = followUp
        ? outcome(results, warnings, false, false, last.commented(), last.moved(), last.loggedSeconds())
        : outcome(results, warnings, false, false, commented, moved, logged);
    String stored = JSON.writeValueAsString(view);
    String prUrl = view.pullRequestUrl();
    // The stage keeps what was handed off before the run says so: a crash between the two leaves the record ahead.
    handedOffStage(row, view);
    DevelopmentRunEntity done = rows.update(id, x -> {
      x.setHandoff(stored);
      x.setPrUrl(prUrl);
      x.setState(HANDED_OFF);
      x.setWaiting(null);
      if (x.getEndedAt() == null) {
        x.setEndedAt(view.at());
      }
    });
    revoke(row, "The work was handed off.");
    if (browser != null) {
      browser.closeBrowser(id);
    }
    events.changed(id, HANDED_OFF, null, done.getLastSeq());
    events.forget(id);
    return new HandedOff(get(id), view, masked.outcome().fields() + maskedElsewhere);
  }

  /**
   * A hand-off's result on Hand off. With a pull request, or the compare page to open it from, the run moves on to
   * Close, which waits for the merge (and with Close off, ends there, skipped); one that left the pull request out
   * stays on Hand off, waiting for one.
   */
  private void handedOffStage(DevelopmentRunEntity row, HandOffView view) {
    PipelineRows.Pipeline p = stagesNow(rows.get(row.getId()));
    if (p == null) {
      return;
    }
    boolean leftOut = view.pullRequestUrl() == null && view.compareUrl() == null;
    ObjectNode report = JsonNodeFactory.instance.objectNode().put("branch", view.branch())
        .put("commitSha", view.commitSha()).put("pullRequestUrl", view.pullRequestUrl())
        .put("compareUrl", view.compareUrl()).put("via", view.via()).put("commented", view.commented())
        .put("moved", view.moved());
    Instant now = clock.instant();
    stageRows.put(row.getId(), Stage.HAND_OFF, p.round(), MAIN, leftOut ? "waiting" : "done", report, null, now, now);
    pipelines.update(row, q -> q.at(leftOut ? Stage.HAND_OFF : Stage.CLOSE, null));
    // With the checks off, a session may still write the test plan: the hand-off ended it, so the run has none.
    StageRows.Found file = p.off().contains(Stage.TEST_PLAN) ? null : stageRows.find(row);
    StageRows.Result tests = file == null || !file.verified() ? null : file.latest(Stage.TEST_PLAN, MAIN);
    if (tests != null && (WORKING.equals(tests.state()) || QUEUED.equals(tests.state()))) {
      stageRows.put(row.getId(), Stage.TEST_PLAN, tests.round(), MAIN, "ended", null, null, tests.startedAt(), now);
      stageNote(row.getId(), Stage.TEST_PLAN, "The test plan wasn't written before the hand-off", null, "warning");
    }
  }

  // ── Close ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** Close's parts in a round: the merge followed on the pull requests, the test environment, the retrospective. */
  private static final String MERGE = "merge";
  private static final String ENVIRONMENT = "environment";
  private static final String RETRO = "retro";
  /**
   * What Close waits for from the person after the merge: their click that has the agent check the work on the test
   * environment, their decision on the rule the retrospective suggests, or on a retrospective that didn't finish.
   */
  static final String WAIT_ENVIRONMENT = "environment";
  static final String WAIT_RULE = "rule";
  static final String WAIT_RETRO = "retro";
  /** What Close waits for from the person, before the merge (to mark it, or a failure) or after it. */
  private static final Set<String> CLOSE_DECISIONS = Set.of(CloseRules.WAIT_MERGE, CloseRules.WAIT_FAILED,
      WAIT_ENVIRONMENT, WAIT_RULE, WAIT_RETRO);
  /** CI that says nothing this soon after the merge may not have started yet. */
  private static final Duration CI_SETTLES = Duration.ofMinutes(2);
  /**
   * CI still running this long after the merge isn't waited for any longer: a status that never reports, or a job that
   * waits for a runner or an approval, would hold Close with nothing for the person to do.
   */
  private static final Duration CI_GIVEN_UP = Duration.ofHours(2);
  /** A pull request's number at the end of its address. */
  private static final Pattern PULL_NUMBER = Pattern.compile("/pull/([1-9][0-9]{0,8})$");

  /** A repository whose pull request Close follows, with its number and address once known. */
  private record CloseTarget(RunRepository repo, int number, String url) {}

  /**
   * One read of a target's pull request: what it found ({@code null}: none yet), CI on its merge, the way it was read,
   * why the read failed, and whether GateRook has no way to read it at all.
   */
  private record PullRead(CloseTarget target, PullState pull, String mainCi, String via, String problem,
      boolean unreadable) {}

  /** A run Close follows now: on Hand off while a pull request is awaited, on Close until the merge. */
  private record Following(DevelopmentRunEntity row, PipelineRows.Pipeline p, List<CloseTarget> targets,
      StageRows.Result kept) {}

  /** Why Close failed, in one sentence, with the failed cases that show it ({@code null}: none). */
  private record CloseFailure(String text, String details) {}

  /**
   * Reads the pull requests the runs wait for: on Hand off, one the person or the agent opens; on Close, their merge
   * and CI. {@link RunCloseWatch} calls it every minute or so; a run that fails is logged, and the others go on.
   */
  public void followClose() {
    for (String id : pipelines.runsOn(Set.of(Stage.HAND_OFF, Stage.CLOSE))) {
      if (coreStopping) {
        return;
      }
      if (closeSettled.contains(id)) {
        continue;
      }
      try {
        followClose(id);
      } catch (RuntimeException e) {
        LOG.info("Development run {}: its pull requests weren't read ({})", id, e.getClass().getSimpleName());
      }
    }
  }

  private void followClose(String id) {
    Following f;
    synchronized (lock(id)) {
      settleCloseTurns(id);
      f = following(id);
    }
    if (f == null) {
      return;
    }
    // The hosts are read off the lock: a slow host never holds the run up.
    Set<String> hosts = gitHubHosts();
    List<PullRead> reads = f.targets().stream().map(t -> readPull(f.row(), t, hosts)).toList();
    synchronized (lock(id)) {
      Following now = following(id);
      if (now == null || now.row().getVersion() != f.row().getVersion()
          || now.p().stage() != f.p().stage() || now.p().round() != f.p().round()) {
        return;
      }
      if (now.p().stage() == Stage.HAND_OFF) {
        pullRequestOpened(now, reads);
      } else {
        applyMerge(now, reads);
      }
    }
  }

  /**
   * The run as Close follows it, or {@code null} when it follows nothing now: on Hand off while a pull request is
   * awaited; on Close, with Close on, until the merge, while the run waits for nothing but the merge or a decision on
   * its failure.
   */
  private Following following(String id) {
    DevelopmentRunEntity row;
    try {
      row = rows.get(id);
    } catch (ProblemException e) {
      return null;
    }
    if (DISCARDED.equals(row.getState())) {
      closeSettled.add(id);
      return null;
    }
    // A stopped run resumes watching its pull request only after the person continues it.
    if (ActiveRun.STOPPED.equals(row.getState())) return null;
    PipelineRows.Pipeline p = git == null ? null : stagesNow(row);
    if (p == null || p.stage() != Stage.HAND_OFF && p.stage() != Stage.CLOSE) {
      return null;
    }
    return following(row, p, stageRows.find(row));
  }

  private Following following(DevelopmentRunEntity row, PipelineRows.Pipeline p, StageRows.Found file) {
    if (!file.verified()) {
      return null;
    }
    StageRows.Result kept = null;
    JsonNode asked = null;
    if (p.stage() == Stage.HAND_OFF) {
      StageRows.Result main = result(file, Stage.HAND_OFF, p.round(), MAIN);
      if (main == null || !"waiting".equals(main.state())) {
        return null;
      }
      asked = main.report();
    } else if (closed(file, p)) {
      // A closed task never opens again: another run works on it.
      closeSettled.add(row.getId());
      return null;
    } else {
      kept = result(file, Stage.CLOSE, p.round(), MERGE);
      boolean waits = p.waiting() == null || CloseRules.WAIT_MERGE.equals(p.waiting())
          || CloseRules.WAIT_FAILED.equals(p.waiting());
      if (p.off().contains(Stage.CLOSE) || !waits || kept != null
          && (CloseRules.MERGED.equals(kept.state()) || "stopped".equals(kept.state()))) {
        return null;
      }
    }
    List<CloseTarget> targets = targets(row, kept == null ? null : kept.report(), asked);
    return targets.isEmpty() ? null : new Following(row, p, targets, kept);
  }

  /**
   * The repositories whose pull requests Close follows: those it followed before, else those the hand-off pushed or
   * the agent was asked to open one for ({@code asked}), each with the number from the address a read or the hand-off
   * found.
   */
  private List<CloseTarget> targets(DevelopmentRunEntity row, JsonNode kept, JsonNode asked) {
    HandOffView view = handoff(row);
    List<RunRepository> all = repositories(row);
    Map<String, String> urls = new HashMap<>();
    Set<String> ids = new LinkedHashSet<>();
    if (kept != null) {
      for (JsonNode pull : kept.path("pulls")) {
        ids.add(pull.path("id").asString(""));
        if (pull.path("url").isString()) {
          urls.put(pull.path("id").asString(""), pull.path("url").asString());
        }
      }
    }
    if (view != null) {
      for (RepositoryHandOff r : view.repositories()) {
        if (kept == null && (r.pushed() || r.pullRequestUrl() != null || r.compareUrl() != null)) {
          ids.add(r.id());
        }
        if (r.pullRequestUrl() != null) {
          urls.putIfAbsent(r.id(), r.pullRequestUrl());
        }
      }
      // A hand-off kept before GateRook named each repository was its only repository's.
      if (view.repositories().isEmpty() && view.commitSha() != null && all.size() == 1) {
        ids.add(all.getFirst().id());
        if (view.pullRequestUrl() != null) {
          urls.putIfAbsent(all.getFirst().id(), view.pullRequestUrl());
        }
      }
    }
    if (asked != null) {
      asked.path("repositories").forEach(x -> ids.add(x.asString("")));
    }
    List<CloseTarget> out = new ArrayList<>();
    for (RunRepository repo : all) {
      if (ids.contains(repo.id())) {
        String url = urls.get(repo.id());
        Matcher m = url == null ? null : PULL_NUMBER.matcher(url);
        out.add(new CloseTarget(repo, m != null && m.find() ? Integer.parseInt(m.group(1)) : 0, url));
      }
    }
    return out;
  }

  /**
   * One read of a target's pull request, by its number once known, else by the run's branch: through the GitHub
   * connections on its origin's host, the run's own first, else the GitHub CLI. Never throws: a failed read says why.
   */
  private PullRead readPull(DevelopmentRunEntity row, CloseTarget t, Set<String> hosts) {
    Path worktree = Path.of(t.repo().worktree());
    Path dir = Files.isDirectory(worktree) ? worktree : Path.of(t.repo().folder());
    GitRemotes.Remote origin = git == null ? null : new GitRemotes(git).origin(dir).orElse(null);
    if (origin == null) {
      return new PullRead(t, null, null, null, null, true);
    }
    String repository = origin.owner() + "/" + origin.repo();
    // A number read from another repository's address isn't this one's.
    int number = t.number() > 0 && t.url() != null
        && t.url().startsWith("https://" + origin.host() + "/" + repository + "/pull/") ? t.number() : 0;
    String branch = t.repo().branch();
    String problem = null;
    for (ConnectionView c : gitHubConnections(origin.host(), row.getConnectionId())) {
      try {
        Optional<PullState> pr = number > 0 ? Optional.of(trackers.pullRequest(c.id(), repository, number))
            : trackers.pullRequestFrom(c.id(), repository, branch);
        String mainCi = pr.isPresent() && pr.get().merged() && pr.get().mergeSha() != null
            ? trackers.commitChecks(c.id(), repository, pr.get().mergeSha()) : null;
        return new PullRead(t, pr.orElse(null), pr.map(x -> settled(x, mainCi)).orElse(null), "connection", null,
            false);
      } catch (ProblemException e) {
        problem = c.name() + " couldn't read the pull request: " + e.getMessage();
      }
    }
    if (pullRequests.canRead(origin, hosts)) {
      try {
        Optional<PullState> pr = number > 0 ? pullRequests.viewWithCli(dir, origin, hosts, number)
            : pullRequests.findWithCli(dir, origin, hosts, branch);
        String mainCi = pr.isPresent() && pr.get().merged() && pr.get().mergeSha() != null
            ? pullRequests.checksWithCli(dir, origin, hosts, pr.get().mergeSha()).orElse(null) : null;
        return new PullRead(t, pr.orElse(null), pr.map(x -> settled(x, mainCi)).orElse(null), "cli", null, false);
      } catch (GitException e) {
        problem = e.getMessage();
      }
    }
    return problem == null ? new PullRead(t, null, null, null, null, true)
        : new PullRead(t, null, null, null, cut(mask(shown(problem)).text(), 300), false);
  }

  /**
   * CI on a merged pull request's merge as Close weighs it: CI that says nothing this soon after the merge may not have
   * started, CI still running {@link #CI_GIVEN_UP} after it is let through as unfinished, and a merge GateRook can't
   * name is let through, as CI it can't read is.
   */
  private String settled(PullState pr, String mainCi) {
    if (!pr.merged()) {
      return null;
    }
    if (pr.mergeSha() == null || mainCi == null) {
      return PullState.UNKNOWN;
    }
    Instant now = clock.instant();
    if (PullState.NONE.equals(mainCi) && pr.mergedAt() != null && now.isBefore(pr.mergedAt().plus(CI_SETTLES))) {
      return PullState.PENDING;
    }
    boolean givenUp = pr.mergedAt() != null && !now.isBefore(pr.mergedAt().plus(CI_GIVEN_UP));
    return PullState.PENDING.equals(mainCi) && givenUp ? PullState.UNFINISHED : mainCi;
  }

  /**
   * On Hand off, a pull request opened since: by the person, from the compare page or on the host, or by the agent
   * they asked. Hand off is done with it, and Close follows it from here, with what this read found. Under lock(id).
   */
  private void pullRequestOpened(Following f, List<PullRead> reads) {
    DevelopmentRunEntity row = f.row();
    PipelineRows.Pipeline p = f.p();
    StageRows.Found file = stageRows.find(row);
    StageRows.Result main = file.verified() ? result(file, Stage.HAND_OFF, p.round(), MAIN) : null;
    if (main == null) {
      return;
    }
    ObjectNode report = main.report() instanceof ObjectNode o ? o.deepCopy() : JsonNodeFactory.instance.objectNode();
    PullState found = reads.stream().map(PullRead::pull).filter(Objects::nonNull)
        .filter(x -> x.url() != null && x.url().startsWith("https://") && x.url().length() <= 1024).findFirst()
        .orElse(null);
    if (found == null) {
      // Nothing to read it with, or reads that keep failing (gh signed out, say): the person marks the merge on Hand
      // off, as on Close. The count stops at the limit, so a read that fails as before changes nothing.
      String problem = reads.stream().map(PullRead::problem).filter(Objects::nonNull).findFirst().orElse(null);
      int failures = problem == null ? 0 : Math.min(CloseRules.READS, report.path("failures").asInt(0) + 1);
      boolean unreadable = reads.stream().allMatch(PullRead::unreadable) || failures >= CloseRules.READS;
      ObjectNode next = report.deepCopy();
      next.remove(List.of("unreadable", "problem", "failures"));
      if (unreadable) {
        next.put("unreadable", true);
      }
      if (problem != null) {
        next.put("problem", problem).put("failures", failures);
      }
      if (!next.equals(report)) {
        stageRows.put(row.getId(), Stage.HAND_OFF, p.round(), MAIN, main.state(), next, null, main.startedAt(), null);
        stagesChanged(row.getId());
      }
      return;
    }
    report.remove(List.of("unreadable", "problem", "failures"));
    report.put("pullRequestUrl", found.url());
    stageRows.put(row.getId(), Stage.HAND_OFF, p.round(), MAIN, "done", report, null, main.startedAt(),
        clock.instant());
    if (row.getPrUrl() == null) {
      rows.update(row.getId(), r -> r.setPrUrl(found.url()));
    }
    stageNote(row.getId(), Stage.HAND_OFF, "Pull request #" + found.number() + " was opened", null, "success");
    PipelineRows.Pipeline next = pipelines.update(row, q -> q.at(Stage.CLOSE, null));
    if (next.off().contains(Stage.CLOSE)) {
      stagesChanged(row.getId());
      return;
    }
    applyMerge(new Following(rows.get(row.getId()), next, f.targets(), null), reads);
  }

  /**
   * The merge part's report from this read: each repository's pull request as found, or as the read before found it
   * when this one failed, with the way it was read, why it failed and how many reads failed in a row.
   */
  private ObjectNode mergeReport(JsonNode before, List<PullRead> reads) {
    ObjectNode out = JsonNodeFactory.instance.objectNode();
    ArrayNode pulls = out.putArray("pulls");
    String via = null;
    String problem = null;
    boolean unreadable = reads.isEmpty();
    for (PullRead r : reads) {
      RunRepository repo = r.target().repo();
      JsonNode old = null;
      for (JsonNode x : before == null ? JsonNodeFactory.instance.arrayNode() : before.path("pulls")) {
        old = repo.id().equals(x.path("id").asString("")) ? x : old;
      }
      if (r.problem() != null || r.unreadable()) {
        problem = r.problem() != null ? r.problem() : problem;
        unreadable |= r.unreadable();
        if (old != null) {
          pulls.add(old.deepCopy());
          continue;
        }
      }
      ObjectNode pull = pulls.addObject().put("id", repo.id()).put("branch", repo.branch());
      String folder = display(repo.folder());
      if (folder != null) {
        pull.put("folder", folder);
      }
      PullState s = r.pull();
      if (s == null) {
        // A pull request the hand-off opened stays named while a read of it fails.
        if (r.target().number() > 0 && r.target().url() != null) {
          pull.put("url", r.target().url()).put("number", r.target().number());
        }
        continue;
      }
      pull.put("url", s.url()).put("number", s.number()).put("state", s.state());
      putText(pull, "base", s.base());
      putText(pull, "ci", s.ci());
      putText(pull, "mainCi", r.mainCi());
      putText(pull, "mergeSha", s.mergeSha());
      putText(pull, "mergedAt", s.mergedAt() == null ? null : s.mergedAt().toString());
      via = via == null ? r.via() : via;
    }
    putText(out, "via", via);
    if (problem != null) {
      // Counted up to the limit that asks the person to mark the merge: past it, a read that fails again changes nothing.
      int failures = (before == null ? 0 : before.path("failures").asInt(0)) + 1;
      out.put("problem", problem).put("failures", Math.min(CloseRules.READS, failures));
    }
    if (unreadable) {
      out.put("unreadable", true);
    }
    return out;
  }

  private static void putText(ObjectNode node, String name, String value) {
    if (value != null) {
      node.put(name, value);
    }
  }

  /**
   * Close's verdict on this read: it follows the pull requests on, they are merged, or Close failed for the person to
   * decide on. The merge goes on to the test environment's cases, or to the retrospective. Under lock(id).
   */
  private void applyMerge(Following f, List<PullRead> reads) {
    DevelopmentRunEntity row = f.row();
    PipelineRows.Pipeline p = f.p();
    JsonNode before = f.kept() == null ? null : f.kept().report();
    ObjectNode report = mergeReport(before, reads);
    CloseRules.Verdict v = CloseRules.verdict(report);
    if (v.failure() != null) {
      report.put("failure", v.failure());
    }
    if (f.kept() != null && report.equals(before) && v.state().equals(f.kept().state())
        && Objects.equals(p.waiting(), v.waiting())) {
      return;
    }
    Instant now = clock.instant();
    boolean over = !CloseRules.FOLLOWING.equals(v.state());
    stageRows.put(row.getId(), Stage.CLOSE, p.round(), MERGE, v.state(), report, null, now, over ? now : null);
    boolean noted = before != null && v.failure() != null && v.failure().equals(before.path("failure").asString(""));
    if (v.failure() != null && !noted) {
      stageNote(row.getId(), Stage.CLOSE, v.failure(), null, "warning");
    }
    // A failure that cleared on the host while the person hadn't decided: the conversation says why it is gone.
    if (v.failure() == null && before != null && before.path("failure").isString()) {
      boolean reopened = false;
      for (JsonNode pull : before.path("pulls")) {
        reopened |= "closed".equals(pull.path("state").asString(""));
      }
      stageNote(row.getId(), Stage.CLOSE, reopened ? "The pull request was reopened, and Close goes on"
          : "CI passed when it ran again, and Close goes on", null, "success");
    }
    if (CloseRules.MERGED.equals(v.state())) {
      stageNote(row.getId(), Stage.CLOSE, StageReports.summary(Stage.CLOSE, report), null, "success");
      afterMerge(row, pipelines.update(row, q -> q.at(Stage.CLOSE, null)));
      return;
    }
    if (!Objects.equals(p.waiting(), v.waiting())) {
      pipelines.update(row, q -> q.at(Stage.CLOSE, v.waiting()));
    }
    stagesChanged(row.getId());
  }

  /**
   * After the merge: the test plan's cases for the test environment wait for the person's one click, and without any
   * the retrospective starts. Under lock(id).
   */
  private void afterMerge(DevelopmentRunEntity row, PipelineRows.Pipeline p) {
    if (environmentCases(row, p).isEmpty()) {
      startRetro(row, p);
    } else {
      pipelines.update(row, q -> q.at(Stage.CLOSE, WAIT_ENVIRONMENT));
    }
    stagesChanged(row.getId());
  }

  /** The latest test plan's cases for the test environment; none with the test plan off. */
  private List<String> environmentCases(DevelopmentRunEntity row, PipelineRows.Pipeline p) {
    if (p.off().contains(Stage.TEST_PLAN)) {
      return List.of();
    }
    StageRows.Found file = stageRows.find(row);
    StageRows.Result plan = file.verified() ? latestDone(file, Stage.TEST_PLAN) : null;
    List<String> cases = new ArrayList<>();
    if (plan != null) {
      for (JsonNode c : plan.report().path("cases")) {
        if ("test-environment".equals(c.path("where").asString("")) && !c.path("case").asString("").isBlank()) {
          cases.add(c.path("case").asString());
        }
      }
    }
    return cases;
  }

  /** The retrospective starts: GateRook's own turn asks the agent for at most one rule. Under lock(id). */
  private void startRetro(DevelopmentRunEntity row, PipelineRows.Pipeline p) {
    String id = row.getId();
    try {
      gateRookTurn(id, FirstMessage.retro(row.getIssueKey(), row.getScopeKey(), projectRulesOf(row)), () -> {
        stageRows.put(id, Stage.CLOSE, p.round(), RETRO, WORKING, null, null, clock.instant(), null);
        pipelines.update(row, q -> q.at(Stage.CLOSE, null));
      }, problem -> {});
    } catch (RuntimeException e) {
      retroStopped(id, p, "The retrospective didn't start: " + resumeProblem(e));
    }
  }

  /** Why a run didn't resume for GateRook's own turn, as the person may read it. */
  private static String resumeProblem(RuntimeException e) {
    return e instanceof ProblemException ? e.getMessage()
        : "GateRook couldn't resume the run (" + e.getClass().getSimpleName() + ").";
  }

  /** The retrospective didn't finish: the person tries it again, or closes the task without a rule. */
  private void retroStopped(String id, PipelineRows.Pipeline p, String problem) {
    String text = cut(mask(shown(problem)).text(), 600);
    Instant now = clock.instant();
    stageRows.put(id, Stage.CLOSE, p.round(), RETRO, "ended", JsonNodeFactory.instance.objectNode()
        .put("problem", text), null, now, now);
    pipelines.update(rows.get(id), q -> q.at(Stage.CLOSE, WAIT_RETRO));
    stageNote(id, Stage.CLOSE, text, null, "warning");
  }

  /**
   * GateRook's own turn of the run's session: now or after the turn in progress, or, for a run that isn't running,
   * with its conversation resumed for it. {@code before} changes the stages for the turn before the agent can read it,
   * so its report always finds them: a run that can't resume gives the same 409 as Resume and changes nothing. When the
   * conversation doesn't resume after all, {@code failed} records why, and the error goes on. Under lock(id).
   */
  private void gateRookTurn(String id, String text, Runnable before, Consumer<String> failed) {
    ActiveRun run = active.get(id);
    if (run != null) {
      synchronized (run) {
        if (active.get(id) == run && !run.ending()) {
          before.run();
          tellAgent(run, text);
          run.items().flush();
          announce(run);
          return;
        }
      }
    }
    requireResumable(verified(id));
    before.run();
    try {
      restart(id, null, MessageDraft.fromGateRook(text));
    } catch (RuntimeException e) {
      failed.accept(resumeProblem(e));
      throw e;
    }
  }

  /**
   * What {@link #restart} checks before it resumes a run that isn't running, and the account's place: checked before
   * GateRook's own turn changes the stages. Under lock(id).
   */
  private void requireResumable(DevelopmentRunEntity row) {
    if (active.get(row.getId()) != null) {
      throw ProblemException.conflict("Already running", "This run is running already.");
    }
    if (DISCARDED.equals(row.getState())) {
      throw discarded();
    }
    requireOpen(row);
    if (!RESUMABLE.contains(row.getState())) {
      throw ProblemException.conflict("Can't resume", "This run is still starting.");
    }
    if (git == null) {
      throw gitMissing();
    }
    AgentSpec agent = AgentCatalog.find(row.getAgent()).orElseThrow(() ->
        ProblemException.conflict("Agent", "GateRook no longer knows this run's agent."));
    if (!runnable(programs.find(agent))) {
      throw notInstalled(agent);
    }
    String full = capProblem(runAccount(agent, row.getAccountId()));
    if (full != null) {
      throw ProblemException.conflict("Too many runs", full);
    }
    try {
      checkedWorkspace(row);
    } catch (GitException e) {
      throw ProblemException.conflict("Worktree", shown(e.getMessage()));
    }
  }

  /**
   * A report of Close from the run's own session: the cases on the test environment, or the retrospective. Under the
   * run's lock only: what closes the task waits for the end of the turn ({@link #closeAfterTurn}).
   */
  private String reportClose(ActiveRun run, DevelopmentRunEntity row, PipelineRows.Pipeline p, StageRows.Found file,
      String tool, ObjectNode report) {
    boolean environment = StageReports.ENVIRONMENT.equals(tool);
    String part = environment ? ENVIRONMENT : RETRO;
    StageRows.Result working = p.stage() == Stage.CLOSE ? result(file, Stage.CLOSE, p.round(), part) : null;
    if (working == null || !WORKING.equals(working.state())) {
      throw ProblemException.conflict("Not asked", environment
          ? "GateRook didn't ask you to check the work on the test environment now: end your turn."
          : "GateRook didn't ask for a retrospective now: end your turn.");
    }
    if (environment && p.workProfile() != null) {
      List<String> expected = environmentCases(row, p);
      List<String> received = report.path("cases").values().stream().map(c -> c.path("case").asString("")).toList();
      if (expected.isEmpty() || !expected.equals(received)) {
        throw ProblemException.unprocessable("Environment cases changed",
            "Report every post-merge case from the approved test plan, once and in its original order.", "/cases");
      }
    }
    Instant now = clock.instant();
    stageRows.put(row.getId(), Stage.CLOSE, p.round(), part, "done", report, null, working.startedAt(), now);
    if (environment) {
      int failed = StageReports.failedCases(report);
      stageItem(run, Stage.CLOSE, StageReports.summary(Stage.CLOSE, report), null, failed == 0 ? "success"
          : "warning");
      if (failed > 0) {
        pipelines.update(row, q -> q.at(Stage.CLOSE, CloseRules.WAIT_FAILED));
        return "GateRook has your check, and the person decides on the failed cases. End your turn.";
      }
      stageRows.put(row.getId(), Stage.CLOSE, p.round(), RETRO, WORKING, null, null, now, null);
      tellAgent(run, FirstMessage.retro(row.getIssueKey(), row.getScopeKey(), projectRulesOf(row)));
      return "GateRook has your check. End your turn: GateRook's next message asks for the retrospective.";
    }
    boolean rule = report.path("rule").isString();
    stageItem(run, Stage.CLOSE, rule ? "Retrospective: 1 rule suggested" : "Retrospective: no rule suggested",
        rule ? report.path("rule").asString() : null, rule ? "info" : "success");
    if (rule) {
      pipelines.update(row, q -> q.at(Stage.CLOSE, WAIT_RULE));
      return "GateRook has your retrospective, and the person decides on the rule. End your turn.";
    }
    return "GateRook has your retrospective, and the task closes once your turn ends. End your turn.";
  }

  /**
   * After a turn of a run on Close, what the turn left of Close settles once it is over ({@link #settleCloseTurns}),
   * on a thread of its own: the run's own thread never waits for the run to end.
   */
  private void closeAfterTurn(ActiveRun run) {
    String id = run.id();
    PipelineRows.Pipeline p;
    try {
      p = stagesNow(rows.get(id));
    } catch (ProblemException e) {
      return;
    }
    if (p == null || p.stage() != Stage.CLOSE) {
      return;
    }
    Thread.ofVirtual().name("development-close-" + id).start(() -> {
      try {
        // The turn's end reaches the run's state just after this call: wait for it, briefly.
        for (int i = 0; i < 40 && active.get(id) == run && ActiveRun.WORKING.equals(run.state()); i++) {
          Thread.sleep(250);
        }
        synchronized (lock(id)) {
          settleCloseTurns(id);
        }
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      } catch (RuntimeException e) {
        LOG.info("Development run {}: Close didn't settle after the turn ({})", id, e.getClass().getSimpleName());
      }
    });
  }

  /**
   * What a turn of a run on Close left, once it is over: a check on the test environment or a retrospective it didn't
   * report ends with why, and a retrospective without a rule closes the task. Under lock(id).
   */
  private void settleCloseTurns(String id) {
    DevelopmentRunEntity row;
    try {
      row = rows.get(id);
    } catch (ProblemException e) {
      return;
    }
    if (ActiveRun.STOPPED.equals(row.getState())) return;
    PipelineRows.Pipeline p = stagesNow(row);
    if (p == null || p.stage() != Stage.CLOSE) {
      return;
    }
    ActiveRun run = active.get(id);
    if (run != null) {
      synchronized (run) {
        if (active.get(id) == run && (!ActiveRun.IDLE.equals(run.state()) || !run.queue().isEmpty())) {
          return;
        }
      }
    }
    StageRows.Found file = stageRows.find(row);
    if (!file.verified()) {
      return;
    }
    if (p.off().contains(Stage.CLOSE)) {
      // Close is off: the agent's merge on this computer handed the work off, and its turn is over.
      StageRows.Result handOff = result(file, Stage.HAND_OFF, p.round(), MAIN);
      if (!HANDED_OFF.equals(row.getState()) && handOff != null && "done".equals(handOff.state())
          && handOff.report() != null && CloseRules.VIA_LOCAL.equals(handOff.report().path("via").asString(""))) {
        endHandedOff(id, clock.instant(), "The work was merged.");
      }
      return;
    }
    if (closed(file, p)) {
      return;
    }
    StageRows.Result environment = result(file, Stage.CLOSE, p.round(), ENVIRONMENT);
    StageRows.Result retro = result(file, Stage.CLOSE, p.round(), RETRO);
    if (environment != null && WORKING.equals(environment.state())) {
      environmentStopped(id, p, unreported(row, "the check on the test environment"));
    } else if (retro != null && WORKING.equals(retro.state())) {
      retroStopped(id, p, unreported(row, "the retrospective"));
    } else if (retro != null && "done".equals(retro.state()) && retro.report() != null
        && !retro.report().path("rule").isString() && p.waiting() == null) {
      closeTask(row, p, "none", null);
    }
  }

  /** Why GateRook's own turn on Close left no report of {@code what}: the run ended first, or the turn did. */
  private static String unreported(DevelopmentRunEntity row, String what) {
    return switch (row.getState()) {
      case ActiveRun.STOPPED -> "The run was stopped before " + what + " ended.";
      case ActiveRun.FAILED, ActiveRun.INTERRUPTED -> "The run ended before " + what + " did.";
      default -> Character.toUpperCase(what.charAt(0)) + what.substring(1) + " ended without a report.";
    };
  }

  /**
   * The task closes: Close is done with {@code outcome} ({@code none}, {@code added}, {@code skipped} or
   * {@code anyway}), the run's program ends and its tokens go, and the run stays handed off, with its worktree and its
   * conversation. Under lock(id), never on the run's own thread.
   */
  private void closeTask(DevelopmentRunEntity row, PipelineRows.Pipeline p, String outcome, ObjectNode extra) {
    String id = row.getId();
    ObjectNode report = JsonNodeFactory.instance.objectNode().put("outcome", outcome);
    if (extra != null) {
      report.setAll(extra);
    }
    Instant now = clock.instant();
    stageRows.put(id, Stage.CLOSE, p.round(), MAIN, "done", report, null, now, now);
    pipelines.update(row, q -> q.at(Stage.CLOSE, null));
    stageNote(id, Stage.CLOSE, switch (outcome) {
      case "added" -> extra != null && extra.path("already").asBoolean(false)
          ? "Task closed · the project already had the rule" : "Task closed · the rule was added to the project";
      case "skipped" -> "Task closed · the rule was skipped";
      case "anyway" -> "You closed the task after the failure";
      default -> "Task closed";
    }, null, "success");
    endHandedOff(id, now, "The task was closed.");
  }

  /**
   * Nothing follows the run's work any more: its program ends, its tokens go, and the run stays handed off, with its
   * worktree and its conversation, as after GateRook's hand-off. Under lock(id), never on the run's own thread.
   */
  private void endHandedOff(String id, Instant now, String why) {
    ActiveRun run = active.get(id);
    if (run != null) {
      // Straight to handed off: a run stopped on its way there would read as stopped by the person for a moment.
      stopActive(run, HANDED_OFF);
    }
    DevelopmentRunEntity done = rows.update(id, x -> {
      x.setState(HANDED_OFF);
      x.setWaiting(null);
      if (x.getEndedAt() == null) {
        x.setEndedAt(now);
      }
    });
    revoke(done, why);
    if (browser != null) {
      browser.closeBrowser(id);
    }
    events.changed(id, HANDED_OFF, null, done.getLastSeq());
    events.forget(id);
  }

  /** Where Close is in {@code round} before the task closes: its latest part, the retrospective first. */
  private static StageRows.Result closeNow(StageRows.Found results, int round) {
    for (String part : List.of(RETRO, ENVIRONMENT, MERGE)) {
      StageRows.Result r = result(results, Stage.CLOSE, round, part);
      if (r != null) {
        return r;
      }
    }
    return null;
  }

  /** Whether the task closed in the run's round: Close's own result is done. */
  private static boolean closed(StageRows.Found file, PipelineRows.Pipeline p) {
    StageRows.Result main = p.stage() == Stage.CLOSE ? result(file, Stage.CLOSE, p.round(), MAIN) : null;
    return main != null && "done".equals(main.state());
  }

  /**
   * 409 for a task that closed: its run is over, and another run works on the task again. On Close, results changed
   * outside GateRook can't show that the task is open, so they refuse too.
   */
  private void requireOpen(DevelopmentRunEntity row) {
    PipelineRows.Pipeline p = stagesChecked(row);
    if (p == null || p.stage() != Stage.CLOSE) {
      return;
    }
    StageRows.Found file = stageRows.find(row);
    if (!file.verified()) {
      throw RunRows.changedOutside();
    }
    if (closed(file, p)) {
      throw ProblemException.conflict("Task closed", "This task is closed. Start another run to work on it again.");
    }
  }

  /**
   * From Hand off, the person asked the agent to open the pull request for {@code repositories}: Hand off waits for it,
   * and GateRook finds it by the run's branch.
   */
  private void askedAgentToOpen(DevelopmentRunEntity row, PipelineRows.Pipeline p, Set<String> repositories) {
    StageRows.Found file = stageRows.find(row);
    StageRows.Result main = file.verified() ? result(file, Stage.HAND_OFF, p.round(), MAIN) : null;
    if (!file.verified() || main != null && "done".equals(main.state())) {
      return;
    }
    ObjectNode report = JsonNodeFactory.instance.objectNode().put("via", "agent").put("branch", row.getBranch());
    ArrayNode ids = report.putArray("repositories");
    repositories.forEach(ids::add);
    stageRows.put(row.getId(), Stage.HAND_OFF, p.round(), MAIN, "waiting", report, null, clock.instant(), null);
  }

  /**
   * The agent merged one repository's work on Hand off. Once every changed repository's work is in a local branch,
   * Hand off is done and Close counts the work merged, as after the person's merge from Hand off; until then Hand off
   * waits for the rest. Returns whether the work is handed off now. Under lock(id).
   */
  private boolean agentMerged(DevelopmentRunEntity row, LocalMerge merge) {
    PipelineRows.Pipeline p = stagesNow(rows.get(row.getId()));
    if (p == null || p.stage() != Stage.HAND_OFF) {
      return false;
    }
    List<LocalMerge> merges = new ArrayList<>();
    for (Reviewed t : reviewed(row, true)) {
      if (t.repo().id().equals(merge.id())) {
        merges.add(merge);
      } else if (t.hasReviewedDelta()) {
        LocalMerge earlier = mergedAlready(t);
        if (earlier == null) {
          return false;
        }
        merges.add(earlier);
      }
    }
    mergedHere(row, merges, true);
    return true;
  }

  /**
   * Where a repository's work is merged already: the first local branch that holds its last commit, once nothing is
   * left uncommitted; else {@code null}.
   */
  private LocalMerge mergedAlready(Reviewed t) {
    Changes.Review c = t.changes();
    if (c.commitsAhead() == 0 || !Objects.equals(c.treeSha(), c.headTreeSha())) {
      return null;
    }
    RunRepository repo = t.repo();
    Path worktree = Path.of(repo.worktree());
    try {
      for (Map.Entry<String, String> b : localBranches(repo).entrySet()) {
        if (changes.contains(worktree, b.getValue(), c.headSha())) {
          return new LocalMerge(repo.id(), display(repo.folder()), repo.branch(), b.getKey(), b.getValue(), null,
              List.of());
        }
      }
    } catch (GitException | ProblemException e) {
      return null;
    }
    return null;
  }

  /**
   * The work was merged on this computer from Hand off, by the person or by the agent ({@code agent}): Hand off is
   * done, and Close counts the work merged. With Close off the run ends handed off. Under lock(id).
   */
  private void mergedHere(DevelopmentRunEntity row, List<LocalMerge> merges, boolean agent) {
    PipelineRows.Pipeline p = stagesNow(rows.get(row.getId()));
    if (p == null || p.stage() != Stage.HAND_OFF) {
      return;
    }
    ArrayNode list = JsonNodeFactory.instance.arrayNode();
    for (LocalMerge m : merges) {
      ObjectNode one = list.addObject().put("id", m.id()).put("branch", m.branch()).put("target", m.target());
      putText(one, "folder", m.folderDisplay());
      putText(one, "sha", m.sha());
    }
    ObjectNode report = JsonNodeFactory.instance.objectNode().put("via", CloseRules.VIA_LOCAL)
        .put("branch", row.getBranch());
    if (agent) {
      report.put("by", "agent");
    }
    report.set("merges", list);
    String note = (agent ? agentName(row.getAgent()) : "You") + " merged the work on this computer";
    Instant now = clock.instant();
    stageRows.put(row.getId(), Stage.HAND_OFF, p.round(), MAIN, "done", report, null, now, now);
    PipelineRows.Pipeline next = pipelines.update(row, q -> q.at(Stage.CLOSE, null));
    if (next.off().contains(Stage.CLOSE)) {
      // Nothing follows the hand-off: the run ends handed off, now after the person's merge, after the agent's turn
      // that merged (settleCloseTurns).
      stageNote(row.getId(), Stage.HAND_OFF, note, null, "success");
      stagesChanged(row.getId());
      if (!agent) {
        endHandedOff(row.getId(), now, "The work was merged.");
      }
      return;
    }
    mergedBy(row, next, CloseRules.VIA_LOCAL, list, note);
  }

  /**
   * The work counts as merged without a pull request read: the person marked it, or the person or the agent merged it
   * on this computer, as {@code note} says in the conversation. Under lock(id).
   */
  private void mergedBy(DevelopmentRunEntity row, PipelineRows.Pipeline p, String via, ArrayNode merges, String note) {
    StageRows.Found file = stageRows.find(row);
    StageRows.Result kept = file.verified() ? result(file, Stage.CLOSE, p.round(), MERGE) : null;
    ObjectNode report = kept != null && kept.report() instanceof ObjectNode o ? o.deepCopy()
        : JsonNodeFactory.instance.objectNode();
    if (!report.has("pulls")) {
      report.putArray("pulls");
    }
    for (String gone : List.of("failure", "problem", "failures", "unreadable")) {
      report.remove(gone);
    }
    report.put("via", via);
    if (merges != null) {
      report.set("merges", merges);
    }
    Instant now = clock.instant();
    stageRows.put(row.getId(), Stage.CLOSE, p.round(), MERGE, CloseRules.MERGED, report, null, now, now);
    stageNote(row.getId(), Stage.CLOSE, note, null, "success");
    afterMerge(row, pipelines.update(row, q -> q.at(Stage.CLOSE, null)));
  }

  /** Close's parts that work or follow in the run's round stop: the run went back to work. */
  private void stopClose(String id, PipelineRows.Pipeline p) {
    if (p.stage() != Stage.CLOSE) {
      return;
    }
    StageRows.Found file = stageRows.find(rows.get(id));
    if (!file.verified()) {
      return;
    }
    Instant now = clock.instant();
    for (String part : List.of(MERGE, ENVIRONMENT, RETRO)) {
      StageRows.Result r = result(file, Stage.CLOSE, p.round(), part);
      if (r != null && (WORKING.equals(r.state()) || CloseRules.FOLLOWING.equals(r.state()))) {
        stageRows.put(id, Stage.CLOSE, p.round(), part, "stopped", r.report(), null, r.startedAt(), now);
      }
    }
  }

  /** Why Close failed in the run's round: the cases that failed on the test environment, or the merge's failure. */
  private static CloseFailure closeFailure(StageRows.Found file, PipelineRows.Pipeline p) {
    StageRows.Result environment = result(file, Stage.CLOSE, p.round(), ENVIRONMENT);
    if (environment != null && "done".equals(environment.state()) && environment.report() != null
        && StageReports.failedCases(environment.report()) > 0) {
      StringBuilder details = new StringBuilder();
      int n = 0;
      for (JsonNode c : environment.report().path("cases")) {
        if ("failed".equals(c.path("result").asString(""))) {
          details.append(++n).append(". ").append(c.path("case").asString("")).append("\n   ")
              .append(c.path("evidence").asString("")).append('\n');
        }
      }
      return new CloseFailure(StageReports.summary(Stage.CLOSE, environment.report()) + ".",
          details.toString().strip());
    }
    StageRows.Result merge = result(file, Stage.CLOSE, p.round(), MERGE);
    JsonNode failure = merge == null || merge.report() == null ? null : merge.report().path("failure");
    return failure != null && failure.isString() ? new CloseFailure(failure.asString(), null) : null;
  }

  /** The run on Close, which must wait for {@code waiting}; 409 with {@code why} otherwise. Under lock(id). */
  private PipelineRows.Pipeline closeWaits(DevelopmentRunEntity row, String waiting, String why) {
    PipelineRows.Pipeline p = stagesOf(row);
    if (p.stage() != Stage.CLOSE || !waiting.equals(p.waiting())) {
      throw ProblemException.conflict("Nothing to do", why);
    }
    return p;
  }

  /**
   * The person marks the work merged when GateRook can't read its pull request: on Close, or on Hand off while the
   * pull request it waits for can't be read. 409 when GateRook reads it itself.
   */
  public RunView markMerged(String id) {
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = stagesOf(row);
      StageRows.Found file = stageRows.find(row);
      if (!file.verified()) {
        throw RunRows.changedOutside();
      }
      StageRows.Result handOff = p.stage() == Stage.HAND_OFF ? result(file, Stage.HAND_OFF, p.round(), MAIN) : null;
      boolean onHandOff = handOff != null && "waiting".equals(handOff.state()) && handOff.report() != null
          && handOff.report().path("unreadable").asBoolean(false);
      if (!onHandOff && !(p.stage() == Stage.CLOSE && CloseRules.WAIT_MERGE.equals(p.waiting()))) {
        throw ProblemException.conflict("Nothing to mark", "GateRook reads this pull request itself.");
      }
      if (onHandOff) {
        ObjectNode report = handOff.report().deepCopy() instanceof ObjectNode o ? o
            : JsonNodeFactory.instance.objectNode();
        report.remove(List.of("unreadable", "problem", "failures"));
        report.put("marked", true);
        stageRows.put(id, Stage.HAND_OFF, p.round(), MAIN, "done", report, null, handOff.startedAt(), clock.instant());
        p = pipelines.update(row, q -> q.at(Stage.CLOSE, null));
        if (p.off().contains(Stage.CLOSE)) {
          stageNote(id, Stage.HAND_OFF, "You marked the work merged", null, "success");
          stagesChanged(id);
          return get(id);
        }
      }
      mergedBy(row, p, CloseRules.VIA_MARKED, null, "You marked the work merged");
    }
    return get(id);
  }

  /** Close failed: the person sends the run back to Implementation, and GateRook tells the agent what failed. */
  public RunView sendBackFromClose(String id) {
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = closeWaits(row, CloseRules.WAIT_FAILED, "Close doesn't wait for your decision on a "
          + "failure.");
      StageRows.Found file = stageRows.find(row);
      CloseFailure failure = file.verified() ? closeFailure(file, p) : null;
      if (failure == null) {
        throw RunRows.changedOutside();
      }
      gateRookTurn(id, FirstMessage.closeFailed(failure.text(), failure.details(), !p.off().contains(Stage.PLAN),
          !p.off().contains(Stage.CHECKS)), () -> {
            stopClose(id, p);
            stageNote(id, Stage.CLOSE, "You sent the run back to Implementation", failure.text(), "info");
            backToWork(row);
          }, problem -> sendBackFailed(id, problem));
    }
    return get(id);
  }

  /**
   * The run went back to Implementation but its conversation didn't resume: the run fails with why, and Resume brings
   * its agent back. Under lock(id).
   */
  private void sendBackFailed(String id, String problem) {
    String text = cut(mask("The run didn't resume: " + problem).text(), 2000);
    rows.update(id, x -> {
      x.setState(ActiveRun.FAILED);
      x.setWaiting(null);
      x.setError(text);
    });
    stageNote(id, Stage.IMPLEMENTATION, text, null, "warning");
    stagesChanged(id);
  }

  /** Close failed: the person closes the task anyway. */
  public RunView closeAnyway(String id) {
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = closeWaits(row, CloseRules.WAIT_FAILED, "Close doesn't wait for your decision on a "
          + "failure.");
      StageRows.Found file = stageRows.find(row);
      CloseFailure failure = file.verified() ? closeFailure(file, p) : null;
      if (failure == null) {
        throw RunRows.changedOutside();
      }
      closeTask(row, p, "anyway", JsonNodeFactory.instance.objectNode().put("failure", failure.text()));
    }
    return get(id);
  }

  /** After the merge, the person has the agent check the work on the test environment with the test plan's cases. */
  public RunView checkEnvironment(String id) {
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = closeWaits(row, WAIT_ENVIRONMENT, "Close doesn't wait for the check on the test "
          + "environment.");
      List<String> cases = environmentCases(row, p);
      if (cases.isEmpty()) {
        throw ProblemException.conflict("No cases", "The test plan has no case for the test environment.");
      }
      gateRookTurn(id, FirstMessage.environment(cases), () -> {
        stageRows.put(id, Stage.CLOSE, p.round(), ENVIRONMENT, WORKING, null, null, clock.instant(), null);
        pipelines.update(row, q -> q.at(Stage.CLOSE, null));
        stageNote(id, Stage.CLOSE, "You started the check on the test environment", null, "info");
      }, problem -> environmentStopped(id, p, "The check on the test environment didn't start: " + problem));
    }
    return get(id);
  }

  /** The check on the test environment didn't finish: the person has the agent try it again. Under lock(id). */
  private void environmentStopped(String id, PipelineRows.Pipeline p, String problem) {
    String text = cut(mask(shown(problem)).text(), 600);
    StageRows.Found file = stageRows.find(rows.get(id));
    StageRows.Result environment = file.verified() ? result(file, Stage.CLOSE, p.round(), ENVIRONMENT) : null;
    Instant now = clock.instant();
    stageRows.put(id, Stage.CLOSE, p.round(), ENVIRONMENT, "ended", JsonNodeFactory.instance.objectNode()
        .put("problem", text), null, environment == null ? now : environment.startedAt(), now);
    pipelines.update(rows.get(id), q -> q.at(Stage.CLOSE, WAIT_ENVIRONMENT));
    stageNote(id, Stage.CLOSE, text, null, "warning");
  }

  /** The retrospective didn't finish: the person asks for it again. */
  public RunView retryRetro(String id) {
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = closeWaits(row, WAIT_RETRO, "The retrospective doesn't wait for you.");
      gateRookTurn(id, FirstMessage.retro(row.getIssueKey(), row.getScopeKey(), projectRulesOf(row)), () -> {
        stageRows.put(id, Stage.CLOSE, p.round(), RETRO, WORKING, null, null, clock.instant(), null);
        pipelines.update(row, q -> q.at(Stage.CLOSE, null));
        stageNote(id, Stage.CLOSE, "You asked for the retrospective again", null, "info");
      }, problem -> retroStopped(id, p, "The retrospective didn't start: " + problem));
    }
    return get(id);
  }

  /** The retrospective didn't finish: the person closes the task without a rule. */
  public RunView closeWithoutRule(String id) {
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      closeTask(row, closeWaits(row, WAIT_RETRO, "The retrospective doesn't wait for you."), "none", null);
    }
    return get(id);
  }

  /**
   * The person adds the rule the retrospective suggested to the project's rules for agents, which every new run on the
   * project gets in its first message, and the task closes. A rule the project already has closes it too. 409 when
   * the project keeps as many rules as it can: the person removes one in Ticket systems first, or skips this one.
   */
  public RunView addRule(String id) {
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      PipelineRows.Pipeline p = closeWaits(row, WAIT_RULE, "No rule waits for your decision.");
      StageRows.Found file = stageRows.find(row);
      if (!file.verified()) {
        throw RunRows.changedOutside();
      }
      StageRows.Result retro = result(file, Stage.CLOSE, p.round(), RETRO);
      String rule = retro == null || retro.report() == null ? null : retro.report().path("rule").asString(null);
      if (rule == null) {
        throw ProblemException.conflict("Nothing to do", "The retrospective suggested no rule.");
      }
      if (row.getScopeKey() == null) {
        throw ProblemException.conflict("No project", "GateRook doesn't know the project of " + row.getIssueKey()
            + ", so the rule has nowhere to go. Skip it instead.");
      }
      boolean added = trackers.addRule(row.getConnectionId(), row.getScopeKey(), rule, row.getIssueKey(),
          clock.instant());
      ObjectNode outcome = JsonNodeFactory.instance.objectNode().put("rule", rule);
      if (!added) {
        outcome.put("already", true);
      }
      closeTask(row, p, "added", outcome);
    }
    return get(id);
  }

  /** The person skips the rule the retrospective suggested, and the task closes. */
  public RunView skipRule(String id) {
    rows.get(id);
    synchronized (lock(id)) {
      DevelopmentRunEntity row = verified(id);
      closeTask(row, closeWaits(row, WAIT_RULE, "No rule waits for your decision."), "skipped", null);
    }
    return get(id);
  }

  /**
   * A stage's entry in the conversation of a run that may not be running: through its live run, or written for it as
   * GateRook's own. Under lock(id).
   */
  private void stageNote(String id, Stage stage, String text, String summary, String tone) {
    ActiveRun run = active.get(id);
    if (run != null) {
      synchronized (run) {
        if (active.get(id) == run && !run.ending()) {
          stageItem(run, stage, text, summary, tone);
          run.items().flush();
          announce(run);
          return;
        }
      }
    }
    DevelopmentRunEntity row = rows.get(id);
    ObjectNode fields = JsonNodeFactory.instance.objectNode().put("stage", stage.id()).put("text", text)
        .put("tone", tone);
    putText(fields, "summary", summary);
    ItemWriter written = itemWriter(id, rows.maxSeq(id), row.getAgentGeneration());
    written.put("stage-" + UUID.randomUUID(), "stage", fields, true);
    if (written.flush()) {
      long seq = written.seq();
      DevelopmentRunEntity done = rows.update(id, r -> r.setLastSeq(seq));
      events.changed(id, done.getState(), null, seq);
    }
  }

  /** Tells the pages that a run's stages changed: through its live run, or as its row stands. */
  private void stagesChanged(String id) {
    ActiveRun run = active.get(id);
    if (run != null) {
      synchronized (run) {
        if (active.get(id) == run) {
          announce(run);
          return;
        }
      }
    }
    DevelopmentRunEntity row = rows.get(id);
    events.changed(id, row.getState(), null, row.getLastSeq());
  }

  private HandOffView outcome(Map<String, RepositoryHandOff> results, List<String> warnings, boolean partial,
      boolean issueUpdatesStarted, boolean commented, String moved, Long logged) {
    List<RepositoryHandOff> all = List.copyOf(results.values());
    RepositoryHandOff first = all.getFirst();
    RepositoryHandOff pr = all.stream().filter(r -> r.pullRequestUrl() != null).findFirst().orElse(null);
    RepositoryHandOff compare = all.stream().filter(r -> r.compareUrl() != null).findFirst().orElse(null);
    String via = pr != null ? pr.via() : compare != null ? compare.via() : null;
    return new HandOffView(first.commitSha(), first.branch(), pr == null ? null : pr.pullRequestUrl(),
        compare == null ? null : compare.compareUrl(), via,
        commented, moved, List.copyOf(warnings), clock.instant(), logged, all, partial, issueUpdatesStarted);
  }

  private void checkpoint(DevelopmentRunEntity row, Map<String, RepositoryHandOff> results, List<String> warnings,
      boolean issueUpdatesStarted) {
    HandOffView progress = outcome(results, warnings, true, issueUpdatesStarted, false, null, null);
    rows.update(row.getId(), x -> {
      x.setHandoff(JSON.writeValueAsString(progress));
      x.setPrUrl(progress.pullRequestUrl());
    });
  }

  /** Makes the reviewed commit locally. Its SHA is recorded before the push. */
  private String commit(DevelopmentRunEntity row, RunRepository repo, Changes.Review r, List<String> parents,
      String message) {
    Path worktree = Path.of(repo.worktree());
    Path dir;
    try {
      dir = runDir(row.getId());
    } catch (IOException e) {
      throw ProblemException.conflict("Hand-off", shown("GateRook could not use the run's private folder: "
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
      throw ProblemException.conflict("Hand-off", shown(e.getMessage()));
    } catch (IOException e) {
      throw ProblemException.conflict("Hand-off", shown("GateRook could not write the commit message: "
          + e.getMessage()));
    } finally {
      deleteTree(file);
    }
  }

  private String handOffBase(Path worktree, RunRepository repo) {
    try {
      return reviewBase(worktree, repo);
    } catch (GitException e) {
      throw ProblemException.conflict("Hand-off", shown(e.getMessage()));
    }
  }

  /** Whether {@code commit} holds {@code ancestor}. */
  private boolean holds(Path worktree, String commit, String ancestor) {
    try {
      return changes.contains(worktree, commit, ancestor);
    } catch (GitException e) {
      throw ProblemException.conflict("Hand-off", shown(e.getMessage()));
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

  /** What a hand-off would build on, as the person knows it: the last hand-off or the base branch. */
  private static String since(DevelopmentRunEntity row) {
    HandOffView last = handoff(row);
    return last != null && last.commitSha() != null ? "the last hand-off" : row.getBaseBranch();
  }

  /** Whether the reviewed tree is {@code parent}'s already: a hand-off would add nothing. */
  private boolean nothingNew(Path worktree, Changes.Review r, String parent) {
    try {
      return changes.sameTree(worktree, parent, r.treeSha());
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
        + "agents: check them in the diff before you hand off.";
  }

  /**
   * The pull request of a pushed branch: through a GitHub connection on the origin's host, else the GitHub CLI, else
   * the compare page; a refusal of one goes on to the next and is said in {@code warnings}.
   */
  private PullRequest openPullRequest(DevelopmentRunEntity row, RunRepository repo, Path worktree, GitRemotes.Remote origin,
      String base, String message, String body, boolean draft, List<String> warnings) {
    String title = message.strip().lines().findFirst().orElse(row.getIssueKey());
    if (title.length() > 256) {
      title = title.substring(0, 255) + "…";
    }
    String head = repo.branch();
    for (ConnectionView c : gitHubConnections(origin.host(), row.getConnectionId())) {
      try {
        String url = trackers.openPullRequest(c.id(), origin.owner() + "/" + origin.repo(), head, base, title, body,
            draft);
        if (url.length() <= 1024) {
          return new PullRequest(url, null, "connection");
        }
      } catch (ProblemException e) {
        warnings.add(c.name() + " could not open the pull request: " + e.getMessage());
      }
    }
    Set<String> hosts = gitHubHosts();
    Path file = null;
    try {
      file = runDir(row.getId()).resolve("pull-request.md");
      writePrivate(file, body);
      Optional<String> url = pullRequests.openWithCli(worktree, origin, hosts, head, base, title, file, draft);
      if (url.isPresent() && url.get().length() <= 1024) {
        return new PullRequest(url.get(), null, "cli");
      }
    } catch (GitException e) {
      warnings.add(shown(e.getMessage()));
    } catch (IOException e) {
      warnings.add(shown("GateRook could not write the pull request's description: " + e.getMessage()));
    } finally {
      deleteTree(file);
    }
    String compare = PullRequestHost.compareUrl(origin, hosts, base, head);
    if (compare == null) {
      warnings.add("GateRook doesn't know how to open a pull request on " + origin.host() + ": open it there for "
          + head + ".");
    }
    return new PullRequest(null, compare, compare == null ? null : "page");
  }

  /** How the plan would open the pull request on {@code origin}. */
  private String via(GitRemotes.Remote origin, DevelopmentRunEntity row, RunRepository repo) {
    if (!gitHubConnections(origin.host(), row.getConnectionId()).isEmpty()) {
      return "connection";
    }
    Set<String> hosts = gitHubHosts();
    if (pullRequests.hasCli() && hosts.contains(origin.host())) {
      return "cli";
    }
    return PullRequestHost.compareUrl(origin, hosts, repo.baseBranch(), repo.branch()) == null ? null : "page";
  }

  /**
   * {@code Fixes #12} for an issue of the pull request's own repository, {@code Fixes owner/repo#12} for another
   * repository on the same host. A reference on a different host could close an unrelated issue.
   */
  private String fixes(DevelopmentRunEntity row, GitRemotes.Remote origin) {
    if (!"github".equals(row.getTrackerKind()) || row.getIssueKey() == null || !row.getIssueKey().contains("#")) {
      return "";
    }
    if (origin == null || !origin.host().equals(GitRemotes.gitHubHost(trackers.connection(row.getConnectionId())
        .baseUrl()))) {
      return "";
    }
    String repository = row.getIssueKey().substring(0, row.getIssueKey().indexOf('#'));
    String number = row.getIssueKey().substring(row.getIssueKey().indexOf('#'));
    boolean same = repository.equalsIgnoreCase(origin.owner() + "/" + origin.repo());
    return "Fixes " + (same ? number : row.getIssueKey());
  }

  /** The hand-off's comment: where it came from, who worked where, the pull request, the summary marked unverified. */
  private String handOffComment(DevelopmentRunEntity row, String agent, List<String> pullRequestUrls, String summary) {
    String account;
    try {
      account = accounts.get(row.getAccountId()).name();
    } catch (ProblemException e) {
      account = null;
    }
    String links = pullRequestUrls.stream().map(url -> "\nPull request: " + url)
        .collect(java.util.stream.Collectors.joining());
    if (row.getAgentGeneration() > 0) {
      return "From GateRook: work on " + row.getIssueKey() + " on branch " + row.getBranch() + " was handed off."
          + links + "\n\nTask summary, unverified:\n" + summary.strip();
    }
    return "From GateRook: " + agent + (account == null ? "" : " with the account " + account) + " worked on "
        + row.getIssueKey() + " on the branch " + row.getBranch() + "." + links + "\n\n" + agent
        + "'s summary, unverified:\n" + summary.strip();
  }

  // ── Running ─────────────────────────────────────────────────────────────────────────────────────────────────

  private void open(ActiveRun run, String guidance, AgentSession.Prompt task, List<String> skillIds) {
    try {
      String sessionId = run.session().open();
      synchronized (run) {
        if (active.get(run.id()) != run || run.ending()) return;
        rows.update(run.id(), r -> {
          accounts.rememberModel(r.getAccountId(), r.getModel());
          r.setSessionId(sessionId);
        });
        run.working(clock.instant());
      }
      beforeTurn(run, verified(run.id()));
      // A set may have been disconnected while fetching a base branch or opening the agent session.
      String text = skillIds.isEmpty() ? task.text()
          : skills.snapshot().taskMessage(task.text(), skillIds, run.session().supportsHttpMcp());
      run.session().prompt(new AgentSession.Prompt(guidance + "\n\n" + text, task.attachments(), task.itemId()));
      resumeStages(run, false);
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
      synchronized (run) {
        if (active.get(run.id()) != run || run.ending()) return;
        var reopened = rows.update(run.id(), r -> r.setSessionId(sessionId));
        if (!reopened.needsContext()) run.requestReviewReminder();
        // The messages the person sent while the agent started are the ones it would wait for.
        List<ActiveRun.Queued> waiting = run.takeTurn();
        if (waiting.isEmpty()) {
          run.state(ActiveRun.IDLE, null);
        } else {
          send(run, waiting);
        }
      }
      resumeStages(run, switched);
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
      beforeTurn(run, row);
      if (row.needsContext() && run.claimSwitchContext()) {
        try {
          String summary = row.getSwitchContext();
          if (summary != null && !summary.equals(mask(summary).text())) {
            throw new SessionException("The reviewed summary contains newly protected information. Switch agents "
                + "and review the updated summary before sharing it.");
          }
          run.session().prompt(FirstMessage.afterSwitch(row.getIssueKey(), repositories(row),
              run.broker().paths().scratch(), stageGuide(row), summary, prompt));
        } catch (SessionException e) {
          run.releaseSwitchContext();
          throw e;
        }
        rows.update(run.id(), r -> {
          if (r.getAgentGeneration() == row.getAgentGeneration()) r.contextSent();
        });
      } else if (run.takeReviewReminder()) {
        AgentSession.Prompt reminder = FirstMessage.continuation(prompt, run.broker().paths().scratch());
        // The agent needs its original slash command. Keep the reminder for the next ordinary request.
        if (reminder == prompt) run.requestReviewReminder();
        try {
          run.session().prompt(reminder);
        } catch (SessionException e) {
          run.requestReviewReminder();
          throw e;
        }
      } else {
        run.session().prompt(prompt);
      }
    } catch (SessionException e) {
      if (run.session().alive()) {
        run.notice(RunItem.Notice.Level.ERROR, shown("The message didn't reach the agent: " + e.getMessage()));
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
  private void turnEnded(ActiveRun run) {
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
    return agent + what + "; check them in the diff before you continue the run, open the worktree or hand off.";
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
    List<CompletableFuture<Void>> workers;
    synchronized (run) {
      run.end(state);
      stopStageSessions(run);
      workers = closingStages.entrySet().stream().filter(e -> e.getKey().run == run).map(Map.Entry::getValue).toList();
    }
    // Wait outside the run lock for every program and its children, including a role already closing.
    AgentSession session = run.session();
    if (session != null) session.close();
    workers.forEach(CompletableFuture::join);
    if (active.get(run.id()) == run) {
      // The program never started, or ended without saying so.
      run.state(state, null);
      ended(run);
    }
  }

  ActiveRun.Host host() {
    return new ActiveRun.Host() {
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
      public void changed(ActiveRun run) {
        RunService.this.changed(run);
      }

      @Override
      public void ended(ActiveRun run) {
        RunService.this.ended(run);
      }

      @Override
      public void turnEnded(ActiveRun run, String stopReason) {
        RunService.this.turnEnded(run);
        stagesAfterTurn(run, stopReason);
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
        // A resumed session can still owe its review reminder after a slash command.
        AgentSession.Prompt input = run.reviewReminderPending()
            ? FirstMessage.continuation(prompt, run.broker().paths().scratch()) : prompt;
        boolean accepted = run.session().steer(input);
        if (accepted && input != prompt) run.takeReviewReminder();
        return accepted;
      }

      @Override
      public void queueChanged(ActiveRun run) {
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
    }
  }

  /** The endpoints a start of the program gets: the person's selection, the ticket server and the browser. */
  private List<AgentSession.Endpoint> servers(ActiveRun run, List<AgentSession.Endpoint> selected) {
    List<AgentSession.Endpoint> all = tickets.endpoints(run, selected);
    return browser == null ? all : browser.endpoints(run, all);
  }

  /** The program ended: the run gives up its place and its tokens, and the sessions of its stages end with it. */
  private void ended(ActiveRun run) {
    synchronized (run) {
      if (active.get(run.id()) != run) return;
      stopStageSessions(run);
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
        }
      }
    }
    if (!coreStopping) {
      // A run that ends during GateRook's own turn on Close settles that turn now rather than at the next watch.
      try {
        closeAfterTurn(run);
      } catch (RuntimeException e) {
        LOG.info("Development run {}: Close didn't settle after the run ended ({})", run.id(),
            e.getClass().getSimpleName());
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
   * they may at once.
   */
  private void reserve(String key, AgentAccounts.Account account) {
    reserve(key, account, null);
  }

  /** A replacement reserves its destination before the current agent gives up its place. */
  private void reserve(String key, AgentAccounts.Account account, String replacing) {
    int limit = perAccount();
    synchronized (slots) {
      if (slots.containsKey(key)) {
        throw ProblemException.conflict("Already starting", "This run is already starting.");
      }
      int occupied = slots.size() - (replacing != null && slots.containsKey(replacing) ? 1 : 0);
      if (occupied >= MAX_ACTIVE) {
        throw ProblemException.conflict("Too many runs", slots.size() + " runs are active, the most GateRook runs "
            + "at once. Stop one to start another.");
      }
      long mine = slots.values().stream().filter(account.id()::equals).count();
      if (replacing != null && account.id().equals(slots.get(replacing))) mine--;
      if (mine >= limit) {
        throw ProblemException.conflict("Too many runs", full(mine, account));
      }
      slots.put(key, account.id());
    }
  }

  /** Why a run of {@code account} couldn't start now, or {@code null}. */
  private String capProblem(AgentAccounts.Account account) {
    int limit = perAccount();
    synchronized (slots) {
      if (slots.size() >= MAX_ACTIVE) {
        return slots.size() + " runs are active, the most GateRook runs at once. Stop one to start another.";
      }
      long mine = slots.values().stream().filter(account.id()::equals).count();
      return mine >= limit ? full(mine, account) : null;
    }
  }

  private static String full(long mine, AgentAccounts.Account account) {
    return mine + (mine == 1 ? " run" : " runs") + " of " + account.name() + " " + (mine == 1 ? "is" : "are")
        + " active, the most it runs at once. Stop one to start another.";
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
      Path real;
      try {
        real = c.path().toRealPath();
      } catch (IOException e) {
        throw ProblemException.unprocessable("Attachment", DisplayPaths.display(c.path(), userHome)
            + " is not there any more.", pointer);
      }
      boolean folder = c.purpose() == FileGrants.Purpose.AGENT_FOLDER;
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
        grants.take(c.token(), c.purpose());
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
    return view(r, approvalCounts(), null);
  }

  /**
   * {@code closes}: in a list, the latest result of Close of each run, which is all a list reads of the stages' results;
   * {@code null} for the run's own page, which reads them all.
   */
  private RunView view(DevelopmentRunEntity r, Map<String, Integer> approvals, Map<String, StageRows.Result> closes) {
    boolean previewQueue = closes != null;
    PipelineRows.Found stages = rows.verified(r) ? pipelines.find(r) : new PipelineRows.Found(false, null);
    boolean verified = stages.verified();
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
    PipelineRows.Pipeline stagesOf = stages.pipeline();
    StageRows.Found results = stagesOf == null || previewQueue ? null : stageRows.find(r);
    boolean watching = git != null && run == null && watchableState(state) && results != null
        && (stagesOf.stage() == Stage.HAND_OFF || stagesOf.stage() == Stage.CLOSE)
        && following(r, stagesOf, results) != null;
    return new RunView(r.getId(), r.getConnectionId(), r.getTrackerKind(), r.getIssueKey(), r.getIssueSummary(),
        r.getIssueUrl(), r.getScopeKey(), r.getFolder(), display(r.getFolder()), r.getAgent(), r.getAccountId(),
        verified ? state : "changed", run != null ? run.waiting() : null,
        run == null ? 0 : approvals.getOrDefault(r.getId(), 0), r.getMode(), r.getModel(), r.getEffort(), r.getBranch(),
        r.getBaseBranch(), r.getBaseSha(), workspace, display(workspace), strings(r.getEndpoints()),
        run != null ? (run.error() == null ? null : cut(mask(run.error()).text(), 2000)) : r.getError(),
        verified ? r.getPrUrl() : null, verified ? handoff(r) : null,
        run != null ? Math.max(r.getLastSeq(), run.items().seq()) : r.getLastSeq(), r.getCreatedAt(),
        r.getUpdatedAt(), r.getEndedAt(), r.getVersion(), all, verified ? plan(r.getId()) : null, r.getAgentGeneration(),
        verified && r.needsContext() && (run == null || !run.switchContextClaimed()),
        run == null ? List.of() : run.queue().stream().map(q -> queued(q, previewQueue, run.sending(q.id()))).toList(),
        run != null && run.session() != null && run.session().stopsSubagents(),
        run != null && run.session() != null && ActiveRun.WORKING.equals(state) && run.session().modePending(),
        run != null && ActiveRun.WORKING.equals(state) && run.takesInput(),
        stagesOf == null ? null : previewQueue ? listed(stagesOf, closes.get(r.getId())) : pipeline(stagesOf, results),
        results == null ? null : projectRules(r, stagesOf, results), watching);
  }

  /** The rules for agents of the run's project; none when it has none or its settings can't be read. */
  private List<TrackerScopes.Rule> projectRulesOf(DevelopmentRunEntity row) {
    if (row.getScopeKey() == null) {
      return List.of();
    }
    try {
      TrackerScopes.Settings set = scopes.get(row.getConnectionId(), row.getScopeKey());
      return set == null ? List.of() : set.rules();
    } catch (ProblemException e) {
      return List.of();
    }
  }

  /**
   * The project's rules for agents while the run's retrospective waits for the person to add its rule or skip it;
   * {@code null} otherwise, and when the project's settings can't be read (adding the rule then says why).
   */
  private ProjectRules projectRules(DevelopmentRunEntity r, PipelineRows.Pipeline p, StageRows.Found results) {
    if (!WAIT_RULE.equals(p.waiting()) || p.stage() != Stage.CLOSE || r.getScopeKey() == null || !results.verified()) {
      return null;
    }
    StageRows.Result retro = result(results, Stage.CLOSE, p.round(), RETRO);
    String rule = retro == null || retro.report() == null ? null : retro.report().path("rule").asString(null);
    if (rule == null) {
      return null;
    }
    TrackerScopes.Settings set;
    try {
      set = scopes.get(r.getConnectionId(), r.getScopeKey());
    } catch (ProblemException e) {
      return null;
    }
    List<TrackerScopes.Rule> rules = set == null ? List.of() : set.rules();
    return new ProjectRules(rules.size(), TrackerScopes.MAX_RULES, TrackerScopes.has(rules, rule));
  }

  /**
   * A run's stages in a list: where each is, and of its results only whether the task closed, as Close's state and its
   * line, without reports or parts.
   */
  private static PipelineView listed(PipelineRows.Pipeline p, StageRows.Result close) {
    PipelineView full = pipeline(p, new StageRows.Found(true, close == null ? List.of() : List.of(close)));
    return new PipelineView(full.stage(), full.risk(), full.waiting(), full.workMode(), full.round(), full.limit(),
        full.done(), full.total(), full.skipped(), full.stages().stream().map(s -> new StageView(s.id(), s.state(),
            s.changeable(), s.summary(), 0, s.outcome(), s.endedAt(), null, null, List.of())).toList(), full.workPolicy());
  }

  /** {@code results}: the stages' results with their reports, for the run's own page. */
  private static PipelineView pipeline(PipelineRows.Pipeline p, StageRows.Found results) {
    if (p == null) {
      return null;
    }
    List<StageView> stages = new ArrayList<>();
    int done = 0;
    boolean read = results != null && results.verified();
    for (Stage stage : Stage.values()) {
      StageRows.Result latest = read ? results.latest(stage, MAIN) : null;
      String state = stageState(stage, p, latest);
      done += "done".equals(state) ? 1 : 0;
      int rounds = !read ? 0 : (int) results.results().stream()
          .filter(x -> x.stage() == stage && !APPROVAL.equals(x.part())).mapToInt(StageRows.Result::round).distinct()
          .count();
      // An approval counts for the review it follows, not for one that came after it.
      StageRows.Result approval = read ? results.latest(stage, APPROVAL) : null;
      Instant approvedAt = approval != null && (latest == null || approval.round() >= latest.round())
          ? approval.endedAt() : null;
      boolean historyOfReports = stage == Stage.BRIEF || stage == Stage.PLAN_REVIEW;
      List<PartView> parts = !read || !historyOfReports && stage != Stage.IMPLEMENTATION && stage != Stage.CHECKS
          && stage != Stage.FINDINGS && stage != Stage.CLOSE ? List.of() : results.results().stream()
              .filter(x -> x.stage() == stage && !TREE.equals(x.part())
                  && (!historyOfReports || MAIN.equals(x.part()) && x.report() != null && "done".equals(x.state())))
              .sorted(Comparator.comparingInt(StageRows.Result::round))
              .map(x -> new PartView(x.round(), x.part(), x.state(), StageReports.summary(stage, x.report()),
                  x.startedAt(), x.endedAt(), x.report())).toList();
      if (stage == Stage.CHECKS) {
        stages.add(checksView(state, WorkProfiles.changeable(p, stage), rounds, parts, p));
        continue;
      }
      // Until it closes, Close says where it is with its latest part of the round: the merge, the test environment, the
      // retrospective.
      StageRows.Result shown = stage == Stage.CLOSE && read && p.stage() == Stage.CLOSE
          && (latest == null || latest.round() < p.round()) ? closeNow(results, p.round()) : latest;
      if (stage == Stage.FINDINGS && shown != null && shown.round() < p.round() && "skipped".equals(shown.state())) {
        shown = null;
      }
      stages.add(new StageView(stage.id(), state, WorkProfiles.changeable(p, stage),
          shown == null ? null : StageReports.summary(stage, shown.report()), rounds,
          shown == null ? null : shown.state(), shown == null ? null : shown.endedAt(),
          shown == null ? null : shown.report(), approvedAt, parts));
    }
    return new PipelineView(p.stage().id(), p.risk(), p.waiting(), p.workMode(), p.round(), p.limit(), done,
        Stage.values().length - p.off().size(), p.off().size(), List.copyOf(stages),
        WorkProfiles.policy(p.workProfile(), p.off(), "high".equals(p.risk()), p.revision()));
  }

  /**
   * Checks as one stage: its latest round in one line (all passed, what found something, how many are in, or why one
   * stands), its outcome and when it ended, with every round's checks as parts.
   */
  private static StageView checksView(String state, boolean changeable, int rounds, List<PartView> parts,
      PipelineRows.Pipeline p) {
    int total = WorkProfiles.roles(p).size() + (p.workProfile() == null ? 0 : 1);
    int round = parts.stream().mapToInt(PartView::round).max().orElse(0);
    List<PartView> last = parts.stream().filter(x -> x.round() == round).toList();
    if (last.isEmpty()) {
      return new StageView(Stage.CHECKS.id(), state, changeable, null, 0, null, null, null, null, parts);
    }
    long in = last.stream().filter(x -> "done".equals(x.outcome())).count();
    String outcome = last.stream().anyMatch(x -> "skipped".equals(x.outcome())) ? "skipped"
        : last.stream().anyMatch(x -> LIMITED.equals(x.outcome())) ? LIMITED
        : last.stream().anyMatch(x -> WORKING.equals(x.outcome()) || QUEUED.equals(x.outcome())) ? WORKING
        : last.stream().anyMatch(x -> "ended".equals(x.outcome())) ? "ended"
        : last.stream().anyMatch(x -> "stopped".equals(x.outcome())) ? "stopped"
        : in < total ? WORKING : "done";
    List<String> found = last.stream().filter(x -> "done".equals(x.outcome()) && !StageReports.passed(x.report()))
        .map(x -> WorkProfiles.roles(p).stream().filter(r -> r.part().equals(x.part())).findFirst()
            .map(RunService::checkName).orElse(x.part())).toList();
    int findings = last.stream().filter(x -> x.report() != null).mapToInt(x -> x.report().path("findings").size())
        .sum();
    // With Findings off, nothing goes back, so there is no limit of rounds to count against.
    String of = p.off().contains(Stage.FINDINGS) ? round > 1 ? " · round " + round : ""
        : " · round " + round + " of " + Math.max(round, p.limit());
    String summary = switch (outcome) {
      case "done" -> found.isEmpty() ? "All " + total + " passed" + (round > 1 ? " in round " + round : "")
          : String.join(" and ", found) + ": " + StageReports.count(findings, "finding", "findings") + of;
      case LIMITED -> "Usage limit · " + in + " of " + total + " in" + of;
      case "ended" -> "A check ended without a verdict" + of;
      case "stopped" -> "Stopped for your message" + of;
      case "skipped" -> "Skipped by you · " + in + " of " + total + " reported";
      default -> in + " of " + total + " in" + (round > 1 ? of : "");
    };
    Instant ended = "done".equals(outcome) || "skipped".equals(outcome)
        ? last.stream().map(PartView::endedAt).filter(Objects::nonNull).max(Comparator.naturalOrder()).orElse(null)
        : null;
    return new StageView(Stage.CHECKS.id(), state, changeable, summary, rounds, outcome, ended, null, null, parts);
  }

  /**
   * Where a stage is: the test plan is written next to the work, so it is current while a session writes it or owes
   * it, from Implementation until the checks start (with the checks off, until the hand-off), and done once written or
   * once the run is past it.
   */
  private static String stageState(Stage stage, PipelineRows.Pipeline p, StageRows.Result latest) {
    if (p.off().contains(stage)) {
      return "skipped";
    }
    // Close is the last stage: once the task closed in this round, every stage is done.
    if (stage == Stage.CLOSE && p.stage() == Stage.CLOSE && latest != null && latest.round() == p.round()
        && "done".equals(latest.state())) {
      return "done";
    }
    if (stage == Stage.TEST_PLAN && !"tdd".equals(p.workProfile())) {
      if (p.stage().ordinal() < Stage.IMPLEMENTATION.ordinal()) {
        return "pending";
      }
      boolean writing = latest == null ? p.stage() == Stage.IMPLEMENTATION
          : WORKING.equals(latest.state()) || QUEUED.equals(latest.state()) || LIMITED.equals(latest.state())
              || "ended".equals(latest.state()) && p.stage() == Stage.IMPLEMENTATION;
      boolean taken = p.stage().ordinal() <= Stage.CHECKS.ordinal() || p.stage() == Stage.HAND_OFF;
      return writing && taken ? "current" : "done";
    }
    if (stage == p.stage()) {
      return "current";
    }
    return stage.ordinal() < p.stage().ordinal() ? "done" : "pending";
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

  private static HandOffView handoff(DevelopmentRunEntity r) {
    if (r.getHandoff() == null) {
      return null;
    }
    try {
      JsonNode data = JSON.readTree(r.getHandoff());
      if (data instanceof ObjectNode object && !object.has("partial")) {
        // Hand-offs saved before per-repository checkpoints were complete single-repository results.
        object.put("partial", false);
        object.put("issueUpdatesStarted", false);
      }
      return JSON.treeToValue(data, HandOffView.class);
    } catch (JacksonException e) {
      return null;
    }
  }

  private ActiveRun active(String id) {
    ActiveRun run = active.get(id == null ? "" : id);
    if (run == null) {
      rows.get(id);
      throw ProblemException.conflict("Run not active", "This run isn't running. Its conversation stays as it was.");
    }
    return run;
  }

  /** The row, which must verify with its stages: 404 for none, 409 for one changed outside GateRook. */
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

  /** A run's row and its stages decide together what the run may do, so both must verify. */
  private boolean verified(DevelopmentRunEntity row) {
    return rows.verified(row) && pipelines.find(row).verified();
  }

  private Object lock(String id) {
    return locks.computeIfAbsent(id, k -> new Object());
  }

  /** The worktree reviewed as a hand-off would commit it, after checking it is still the run's. */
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

  /** Why the run's tracker connection can't take a hand-off, or {@code null}. */
  private String connectionProblem(DevelopmentRunEntity row) {
    ConnectionView c;
    try {
      c = trackers.connection(row.getConnectionId());
    } catch (ProblemException e) {
      return "The ticket system connection this run came from was disconnected, so GateRook doesn't hand its work off. "
          + "The worktree and its branch stay: push them yourself, or discard the run.";
    }
    return switch (c.state() == null ? "" : c.state()) {
      case "connected" -> null;
      case "needs-sign-in" -> "Sign in to " + c.name() + " again to hand the work off.";
      default -> c.name() + " was changed outside GateRook, so GateRook doesn't use it to hand the work off.";
    };
  }

  /** GitHub connections whose repositories live on {@code host}, the run's own first. */
  private List<ConnectionView> gitHubConnections(String host, String runConnection) {
    return trackers.connections().stream().filter(c -> "github".equals(c.kind()) && "connected".equals(c.state()))
        .filter(c -> host.equals(GitRemotes.gitHubHost(c.baseUrl())))
        .sorted(Comparator.comparing(c -> !c.id().equals(runConnection))).toList();
  }

  /** github.com and the hosts of GitHub connections. */
  private Set<String> gitHubHosts() {
    Set<String> hosts = new HashSet<>(Set.of("github.com"));
    trackers.connections().stream().filter(c -> "github".equals(c.kind()))
        .map(c -> GitRemotes.gitHubHost(c.baseUrl())).filter(h -> h != null).forEach(hosts::add);
    return hosts;
  }

  /** The agent's last message in the conversation, masked as stored, cut. */
  private String lastText(String id) {
    return rows.reviewSummary(id).map(text -> cut(text, MAX_SUMMARY)).orElse(null);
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

  /** {@code <home>/agents/runs/<id>}: settings, MCP configuration and hand-off files of the run, owner-only. */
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
      case PLAN -> "Plan only";
      case ASK -> "Ask me";
      case EDIT -> "Edit in its worktree";
      case BYPASS -> "Bypass permissions";
    };
  }

  private static Mode mode(String id) {
    Mode mode = Mode.of(id);
    if (mode == null) {
      throw ProblemException.unprocessable("Mode", "Choose plan, ask, edit or bypass.", "/mode");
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
