package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.session.RunItem.Notice;
import com.gaterook.core.development.internal.session.RunItem.ToolKind;
import com.gaterook.core.development.internal.session.RunItem.ToolStatus;
import com.gaterook.core.development.internal.session.SessionSink.PermissionDecision;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption;
import com.gaterook.plugin.protocol.Gpp;
import com.gaterook.plugin.protocol.GppJson;
import com.gaterook.plugin.protocol.JsonRpcPeer.Incoming;
import com.gaterook.plugin.protocol.JsonRpcPeer.PeerClosedException;
import com.gaterook.plugin.protocol.RpcException;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeoutException;
import java.util.function.Predicate;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * A conversation with {@code codex app-server} (protocol v2, openai/codex {@code codex-rs/app-server-protocol}):
 * {@code initialize} and {@code initialized}, a thread ({@code thread/start} or {@code thread/resume}) in the
 * worktree, a {@code turn/start} per turn, {@code turn/steer} for follow-ups within it and {@code turn/interrupt} to stop one.
 *
 * <p>Approvals of commands, file changes and MCP tool calls come to GateRook ({@code approvalsReviewer: user}, never
 * Codex's automatic reviewer) and go to the sink; a request to widen the sandbox gets nothing. The run's mode sets
 * Codex's sandbox and approval policy on every turn: Ask uses untrusted command approval
 * and edits, Edit writes in the worktree alone and asks for the rest, and Bypass, given only to a run in Bypass, has
 * full access and never asks.
 *
 * <p>GateRook's endpoints go in the thread's {@code config} as streamable HTTP MCP servers with their
 * {@code Authorization} header: request overrides that Codex keeps in memory, never in its rollouts or
 * {@code config.toml}. The worktree and its repository are marked untrusted for the thread: Codex then loads no
 * project settings from them (they can start programs outside the sandbox), and, finding a trust level, saves none.
 *
 * <p>Another Codex app (Codex in an editor such as Cursor, or Codex's own app) can continue the run's thread. A resume
 * brings in the finished turns of which the run holds no item, after a notice; each turn GateRook starts carries its
 * message's item id ({@code clientUserMessageId}), so its own turns are never brought in. Codex lets one program at
 * a time write a thread: while another app has it open, the resume is refused, and the run shows what was said there
 * ({@code thread/read}) and stops with that reason rather than leave the conversation for a new one. A stopped run
 * reads them the same way ({@link #catchUp}): {@code thread/read} takes no writer's place.
 *
 * <p>A subagent works in a thread of its own. The parent's {@code subAgentActivity} items or collaboration calls
 * identify it in the conversation. Its own tool calls appear underneath, while its text and plan stay out.
 * GateRook handles approvals and interrupts for direct children identified by a live thread start or spawn.
 */
final class CodexAppServerSession extends JsonRpcAgentSession {

  private static final Logger log = LoggerFactory.getLogger(CodexAppServerSession.class);
  /** How Codex refuses to resume a thread that another program has open. */
  private static final String HELD = "already has an active writer";
  private static final int MAX_ASYNC_QUESTIONS = 8;
  private static final int MAX_ASYNC_OPTIONS = 16;
  private static final int MAX_ASYNC_QUESTION_TEXT = 10_000;

  private record CodexTurn(Turn turn, String id, Settings settings) {}
  private record InputRequest(Object rpcId, String thread, String turnId, Turn owner) {}
  private record InputQuestion(String id, SessionSink.Question question) {}

  private volatile String threadId;
  private volatile String threadModel;
  private volatile String turnModel;
  /** Restoring Default after an Ultra override requires an explicit effort on a sticky Codex thread. */
  private final Map<String, String> regularDefaultEfforts = new LinkedHashMap<>();
  private volatile CodexTurn codexTurn;
  private Turn interrupted;
  private volatile boolean steeringSupported = true;
  private volatile Settings settings;
  /** The files of each file change, for its approval. */
  private final Map<String, List<String>> changes = new ConcurrentHashMap<>();
  /** Items whose text came as deltas: their completion only closes them. */
  private final Set<String> streamed = ConcurrentHashMap.newKeySet();
  /** Only live protocol notifications can establish ownership for approvals and interrupts. */
  private final Set<String> ownedChildren = ConcurrentHashMap.newKeySet();
  /** A subagent has one run item, even when Codex sends both collaboration calls and activity items. */
  private final Map<String, String> children = new ConcurrentHashMap<>();
  /** The turn each subagent's thread is working on. */
  private final Map<String, String> childTurns = new ConcurrentHashMap<>();
  private final Map<String, String> childModels = new ConcurrentHashMap<>();
  /** How each subagent's thread ended, for a spawn whose completion comes after. */
  private final Map<String, ToolStatus> childEnds = new ConcurrentHashMap<>();
  private final Set<InputRequest> inputRequests = ConcurrentHashMap.newKeySet();
  private volatile Long inputTokens;
  private volatile Long outputTokens;
  private volatile RunItem.Usage accountUsage;

  CodexAppServerSession(Spec spec, SessionSink sink, AgentProcessLauncher launcher) {
    super(spec, sink, launcher);
    this.settings = spec.settings();
  }

  // ── Opening ─────────────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public String open() throws SessionException {
    try {
      handshake();
      if (spec.resumeId() != null) {
        ObjectNode resume = threadParams().put("threadId", spec.resumeId());
        try {
          JsonNode answer = call("thread/resume", resume, SETUP);
          threadId = id(answer, spec.resumeId());
          threadModel = text(answer.get("model"));
          bringIn(answer.at("/thread/turns"));
        } catch (SessionException e) {
          if (!alive()) {
            throw e;
          }
          if (String.valueOf(e.getMessage()).contains(HELD)) {
            // A new conversation would leave what was said there behind: the person closes it there first.
            bringIn(history(spec.resumeId()));
            flushEvents();
            throw new SessionException("Codex has this run's conversation open in another app, such as Cursor or "
                + "VS Code. Close the conversation or the app there, then continue the run.");
          }
          log.info("Run {}: Codex couldn't resume its thread: {}", spec.runId(), e.getMessage());
          notice(Notice.Level.WARNING, "Codex can't reopen its earlier conversation: this run starts a new "
              + "conversation in the same worktree.");
        }
      }
      if (threadId == null) {
        JsonNode answer = call("thread/start", threadParams(), SETUP);
        threadId = id(answer, null);
        threadModel = answer == null ? null : text(answer.get("model"));
      }
      if (threadId == null) {
        throw new SessionException("Codex opened no thread (its answer had no thread id).");
      }
      readQuota("account/rateLimits/read", GppJson.object().put("excludeResetCreditDetails", true), answer -> {
        if (accountUsage != null) return; // A live notification already arrived.
        RunItem.Usage reading = accountUsage(answer.path("rateLimits"), settings.model());
        if (reading != null) emit(RunItem.Usage.snapshot(reading.quota()));
      });
      return threadId;
    } catch (SessionException e) {
      close();
      throw e;
    }
  }

  @Override
  public void catchUp() throws SessionException {
    if (spec.resumeId() == null) {
      return;
    }
    try {
      handshake();
      bringIn(call("thread/read", GppJson.object().put("threadId", spec.resumeId()).put("includeTurns", true), SHORT)
          .at("/thread/turns"));
      flushEvents();
    } finally {
      close();
    }
  }

  /** Starts {@code codex app-server} and greets it. */
  private void handshake() throws SessionException {
    startProgram();
    ObjectNode init = GppJson.object();
    init.putObject("clientInfo").put("name", "gaterook").put("title", "GateRook").put("version", version());
    call("initialize", init, HANDSHAKE);
    notifyAgent("initialized", null);
  }

  private static String id(JsonNode answer, String otherwise) {
    String id = answer == null ? null : text(answer.at("/thread/id"));
    return id != null ? id : otherwise;
  }

  /** The thread's turns as Codex keeps them, read without opening it; none when Codex can't read them. */
  private JsonNode history(String thread) {
    try {
      return call("thread/read", GppJson.object().put("threadId", thread).put("includeTurns", true), SETUP)
          .at("/thread/turns");
    } catch (SessionException e) {
      log.info("Run {}: Codex couldn't read its thread: {}", spec.runId(), e.getMessage());
      return GppJson.object();
    }
  }

  /**
   * Brings the turns taken in another app into the run, after a notice: the finished ones of which the run holds no
   * item. A turn still running there comes in with a later resume.
   */
  private void bringIn(JsonNode turns) {
    try {
      Map<String, JsonNode> activities = standaloneActivities(turns, spec.resumeId());
      boolean first = true;
      for (JsonNode turn : turns) {
        if ("inProgress".equals(turn.path("status").asString("")) || known(turn)) {
          continue;
        }
        if (first) {
          notice(Notice.Level.INFO, "This conversation went on in another app, such as Codex in Cursor or VS Code. "
              + "What was said there follows.");
          first = false;
        }
        for (JsonNode item : turn.path("items")) {
          if ("subAgentActivity".equals(text(item.get("type")))) {
            String child = text(item.get("agentThreadId"));
            if (child == null || child.equals(spec.resumeId()) || activities.containsKey(child)) continue;
          }
          if (!"userMessage".equals(item.path("type").asString(""))) {
            item(item, true, null);
            continue;
          }
          String id = text(item.get("id"));
          String said = said(item);
          if (id != null && said != null) {
            emit(new RunItem.UserText(id, said));
          }
        }
      }
      // Older runs can already hold the parent's turn while missing every child. Restore only confirmed outcomes.
      activities.forEach((thread, activity) -> {
        if (activity == null) return;
        ToolStatus status = activityStatus(activity);
        String id = activityItemId(thread);
        if (status == ToolStatus.COMPLETED || status == ToolStatus.STOPPED) {
          var outcome = new RunItem.ToolCall(id, ToolKind.AGENT, clean(activityTitle(activity)), status,
              null, null, null);
          later(() -> sink.restoreSubagentOutcome(outcome));
        }
      });
    } catch (RuntimeException e) {
      // The conversation goes on without them.
      log.warn("Run {}: GateRook couldn't bring in the turns taken in another app: {}", spec.runId(), clean(
          String.valueOf(e)));
    }
  }

  /** The latest lifecycle report for each child that Codex identifies exclusively through activity items. */
  private static Map<String, JsonNode> standaloneActivities(JsonNode turns, String parent) {
    Map<String, JsonNode> latest = new LinkedHashMap<>();
    Set<String> spawned = new LinkedHashSet<>();
    for (JsonNode turn : turns) {
      boolean open = "inProgress".equals(text(turn.get("status")));
      for (JsonNode item : turn.path("items")) {
        String type = text(item.get("type"));
        if ("collabAgentToolCall".equals(type) && "spawnAgent".equals(text(item.get("tool")))) {
          item.path("receiverThreadIds").forEach(t -> spawned.add(text(t)));
        } else if ("subAgentActivity".equals(type)) {
          String child = text(item.get("agentThreadId"));
          if (child != null && !child.equals(parent) && text(item.get("id")) != null
              && (open || activityStatus(item) != null || !latest.containsKey(child))) {
            latest.put(child, open ? null : item);
          }
        }
      }
    }
    latest.keySet().removeAll(spawned);
    return latest;
  }

  /** Whether the run holds an item of {@code turn}: its own turn (its message's client id), or one brought in. */
  private boolean known(JsonNode turn) {
    for (JsonNode item : turn.path("items")) {
      if (sink.known(text(item.get("id"))) || sink.known(text(item.get("clientId")))) {
        return true;
      }
    }
    return false;
  }

  /** The text the person wrote in a {@code userMessage}, or {@code null} when it has none. */
  private static String said(JsonNode userMessage) {
    List<String> parts = new ArrayList<>();
    for (JsonNode input : userMessage.path("content")) {
      String t = "text".equals(input.path("type").asString("")) ? text(input.get("text")) : null;
      if (t != null) {
        parts.add(t.strip());
      }
    }
    return parts.isEmpty() ? null : String.join("\n\n", parts);
  }

  /** What {@code thread/start} and {@code thread/resume} share: folder, model, policies and the request config. */
  private ObjectNode threadParams() {
    Settings s = settings;
    Mode mode = mode(s);
    ObjectNode p = GppJson.object().put("cwd", spec.worktree().toString());
    if (s.model() != null) {
      p.put("model", s.model());
    }
    p.put("approvalPolicy", approvalPolicy(mode)).put("approvalsReviewer", "user").put("sandbox", sandbox(mode));
    ObjectNode config = p.putObject("config");
    config.put("model_auto_compact_token_limit", AUTO_COMPACT_TOKENS);
    config.put("model_auto_compact_token_limit_scope", "total");
    config.put("features.default_mode_request_user_input", true);
    config.put("tools.experimental_request_user_input.enabled", true);
    for (Endpoint e : spec.endpoints()) {
      ObjectNode server = config.putObject("mcp_servers." + e.name().replaceAll("[^A-Za-z0-9_-]", "-"));
      server.put("url", e.url()).putObject("http_headers").put("Authorization", "Bearer " + e.token());
      if (Endpoint.TICKET_SERVER.equals(e.name())) {
        // Task skills are discovered through list_skills and loaded through get_skill. Skip Codex's eager host
        // catalog in this thread. Codex still resolves explicit $skill mentions and provides configured tools.
        config.put("skills.include_instructions", false);
        ObjectNode tools = server.putObject("tools");
        e.ticketTools().forEach(name -> tools.putObject(name).put("approval_mode", "approve"));
      } else if (Endpoint.BROWSER_SERVER.equals(e.name())) {
        // The server asks the person itself and waits up to five minutes; Codex's own limit is 60 seconds.
        server.put("tool_timeout_sec", 360);
        ObjectNode tools = server.putObject("tools");
        Endpoint.BROWSER_TOOLS.forEach(name -> tools.putObject(name).put("approval_mode", "approve"));
      }
    }
    // Keys with dots are split into tables: the folders go in the value.
    ObjectNode projects = config.putObject("projects");
    for (Path root : spec.projectRoots()) {
      for (String folder : untrustedFolders(root)) {
        projects.putObject(folder).put("trust_level", "untrusted");
      }
    }
    config.putArray("project_root_markers");
    return p;
  }

  /** The worktree and its repository, as typed and resolved: the keys Codex may look its trust up under. */
  static List<String> untrustedFolders(Path worktree) {
    Set<String> folders = new LinkedHashSet<>();
    folders.add(worktree.toString());
    try {
      folders.add(worktree.toRealPath().toString());
      Path dotGit = worktree.resolve(".git");
      if (Files.isRegularFile(dotGit)) {
        String line = Files.readString(dotGit, StandardCharsets.UTF_8).strip();
        if (line.startsWith("gitdir:")) {
          // <repository>/.git/worktrees/<name>
          Path gitDir = worktree.resolve(line.substring("gitdir:".length()).strip()).normalize();
          Path repository = gitDir.getParent() == null || gitDir.getParent().getParent() == null ? null
              : gitDir.getParent().getParent().getParent();
          if (repository != null && Files.isDirectory(repository)) {
            folders.add(repository.toString());
            folders.add(repository.toRealPath().toString());
          }
        }
      }
    } catch (IOException | RuntimeException e) {
      // The folder as typed is still there.
    }
    return List.copyOf(folders);
  }

  private static Mode mode(Settings s) {
    return s == null || s.mode() == null ? Mode.ASK : s.mode();
  }

  static String approvalPolicy(Mode mode) {
    return switch (mode) {
      case BYPASS -> "never";
      case ASK -> "untrusted";
      case EDIT -> "on-request";
    };
  }

  static String sandbox(Mode mode) {
    return switch (mode) {
      case ASK, EDIT -> "workspace-write";
      case BYPASS -> "danger-full-access";
    };
  }

  /**
   * The turn's sandbox: writes in the worktrees and the run's scratchpad alone (no other temporary folder), no network
   * without asking.
   */
  private ObjectNode sandboxPolicy(Mode mode) {
    ObjectNode policy = GppJson.object();
    switch (mode) {
      case ASK, EDIT -> {
        policy.put("type", "workspaceWrite");
        var writable = policy.putArray("writableRoots");
        spec.worktrees().forEach(root -> writable.add(root.toString()));
        if (spec.scratch() != null) {
          writable.add(spec.scratch().toString());
        }
        policy.put("networkAccess", false).put("excludeTmpdirEnvVar", true).put("excludeSlashTmp", true);
      }
      case BYPASS -> policy.put("type", "dangerFullAccess");
    }
    return policy;
  }

  @Override
  public boolean configure(Settings settings) {
    if (!alive() || settings == null) {
      return false;
    }
    // Codex takes them with the next turn/start, which keeps them for the turns after it.
    this.settings = settings;
    return true;
  }

  // ── Turns ───────────────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public void prompt(Prompt prompt) throws SessionException {
    Settings s = settings;
    Mode mode = prompt.reviewedBranchAction() ? Mode.ASK : mode(s);
    ObjectNode params = promptParams(prompt);
    params.put("approvalPolicy", approvalPolicy(mode)).put("approvalsReviewer", "user");
    params.set("sandboxPolicy", sandboxPolicy(mode));
    if (s.model() != null) {
      params.put("model", s.model());
    }
    String effort = turnEffort(s);
    if (effort != null) params.put("effort", effort);
    if (s.fastMode() != null) params.put("serviceTier", s.fastMode() ? "priority" : "default");
    Turn turn = beginCodexTurn(s, prompt.reviewedBranchAction());
    inputTokens = null;
    outputTokens = null;
    try {
      String id = text(call("turn/start", params, SETUP).at("/turn/id"));
      identifyTurn(turn, id);
    } catch (SessionException e) {
      dropTurn(turn);
      throw e;
    }
  }

  private ObjectNode promptParams(Prompt prompt) {
    ObjectNode params = GppJson.object().put("threadId", threadId);
    if (prompt.itemId() != null) {
      params.put("clientUserMessageId", prompt.itemId());
    }
    ArrayNode input = params.putArray("input");
    StringBuilder text = new StringBuilder(prompt.text());
    List<Path> images = new ArrayList<>();
    for (Attachment a : prompt.attachments()) {
      if (a.kind() == Attachment.Kind.IMAGE) {
        images.add(a.path());
      } else {
        text.append(text.isEmpty() ? "" : "\n\n").append(a.kind() == Attachment.Kind.FOLDER
            ? "Attached folder (read only): " : "Attached file: ").append(a.path());
      }
    }
    input.addObject().put("type", "text").put("text", text.toString());
    images.forEach(i -> input.addObject().put("type", "localImage").put("path", i.toString()));
    return params;
  }

  private String turnEffort(Settings selection) throws SessionException {
    if (Boolean.TRUE.equals(selection.ultraMode())) return "ultra";
    if (selection.effort() != null || selection.ultraMode() == null) return selection.effort();

    String model = selection.model() == null ? threadModel : selection.model();
    String cached = regularDefaultEfforts.get(model);
    if (cached != null) return cached;
    JsonNode config = call("config/read", GppJson.object().put("includeLayers", false), SETUP).path("config");
    String effort = text(config.get("model_reasoning_effort"));
    if (effort == null || "ultra".equals(effort)) {
      String selected = model == null ? text(config.get("model")) : model;
      effort = modelDefaultEffort(selected);
    }
    if (effort == null) throw new SessionException("Codex did not report a default effort. Choose an effort to turn Ultra off.");
    regularDefaultEfforts.put(model, effort);
    return effort;
  }

  private String modelDefaultEffort(String selected) throws SessionException {
    String cursor = null;
    for (int page = 0; page < 8; page++) {
      ObjectNode params = GppJson.object().put("limit", 100).put("includeHidden", true);
      if (cursor != null) params.put("cursor", cursor);
      JsonNode response = call("model/list", params, SETUP);
      for (JsonNode model : response.path("data")) {
        if (selected != null ? !selected.equals(text(model.get("model"))) : !model.path("isDefault").asBoolean(false)) continue;
        String effort = text(model.get("defaultReasoningEffort"));
        if (!"ultra".equals(effort)) return effort;
        // If a future model itself defaults to Ultra, use the highest regular effort it offers.
        return model.path("supportedReasoningEfforts").valueStream().map(level -> text(level.get("reasoningEffort")))
            .filter(level -> level != null && !"ultra".equals(level)).reduce((lower, higher) -> higher).orElse(null);
      }
      cursor = text(response.get("nextCursor"));
      if (cursor == null || cursor.length() > 4096) break;
    }
    return null;
  }

  private synchronized Turn beginCodexTurn(Settings settings, boolean reviewedBranchAction) throws SessionException {
    Turn turn = beginTurn(reviewedBranchAction);
    if (settings.model() != null) threadModel = settings.model();
    turnModel = threadModel;
    codexTurn = new CodexTurn(turn, null, settings);
    return turn;
  }

  /** The start reply and notification can race each other and turn completion. Keep the id with its local turn. */
  private void identifyTurn(Turn turn, String id) {
    synchronized (this) {
      CodexTurn active = codexTurn;
      if (id == null || active == null || active.turn() != turn || currentTurn() != turn || active.id() != null) {
        return;
      }
      codexTurn = new CodexTurn(turn, id, active.settings());
    }
    if (turn.cancelled) {
      interrupt(turn);
    } else {
      sink.steerable();
    }
  }

  @Override
  public boolean supportsSteering() {
    Turn owner = currentTurn();
    return steeringSupported && (owner == null || !owner.reviewedBranchAction);
  }

  @Override
  public boolean modePending() {
    CodexTurn active = codexTurn;
    return active != null && currentTurn() == active.turn() && mode(active.settings()) != mode(settings);
  }

  @Override
  public boolean steer(Prompt prompt) throws SessionException {
    CodexTurn active = codexTurn;
    if (prompt.reviewedBranchAction() || !supportsSteering() || active == null || active.id() == null || currentTurn() != active.turn()
        || active.turn().cancelled || !Settings.takesFollowUp(active.settings(), settings)) {
      return false;
    }
    ObjectNode params = promptParams(prompt).put("expectedTurnId", active.id());
    try {
      JsonNode answer = send("turn/steer", params).get(SHORT);
      if (answer == null || !active.id().equals(text(answer.get("turnId")))) {
        throw new SessionException("Codex did not confirm delivery to the expected turn.");
      }
      return true;
    } catch (RpcException e) {
      if (e.code() == Gpp.METHOD_NOT_FOUND) {
        steeringSupported = false;
        return false;
      }
      if (e.code() == Gpp.INVALID_REQUEST || e.code() == Gpp.INVALID_PARAMS
          || (e.data() != null && e.data().at("/codexErrorInfo/activeTurnNotSteerable").isObject())) {
        return false;
      }
      throw new SessionException(refusal("turn/steer", e));
    } catch (TimeoutException | PeerClosedException e) {
      throw new SessionException("Codex did not confirm delivery before the request timed out or the connection closed.");
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new SessionException("GateRook stopped waiting for Codex to confirm delivery.");
    }
  }

  @Override
  public void cancel() {
    Turn turn = currentTurn();
    if (turn == null) {
      return;
    }
    turn.cancelled = true;
    withdrawAsks(key -> true);
    interrupt(turn);
  }

  /** If cancellation raced turn/start, the matching start reply or notification sends it once the id is known. */
  private void interrupt(Turn turn) {
    String id;
    synchronized (this) {
      CodexTurn active = codexTurn;
      if (active == null || active.turn() != turn || currentTurn() != turn || active.id() == null || interrupted == turn) {
        return;
      }
      interrupted = turn;
      id = active.id();
    }
    try {
      send("turn/interrupt", GppJson.object().put("threadId", threadId).put("turnId", id)).future()
          .whenComplete((answer, error) -> {
            if (error != null) {
              log.info("Run {}: Codex didn't interrupt its turn: {}", spec.runId(), clean(error.getMessage()));
            }
          });
    } catch (SessionException e) {
      // The program is gone: its end ends the turn.
    }
  }

  @Override
  public boolean stopsSubagents() {
    return true;
  }

  @Override
  public void stopSubagent(Predicate<String> matchesItem) throws SessionException {
    for (Map.Entry<String, String> c : children.entrySet()) {
      String turn = childTurns.get(c.getKey());
      if (turn != null && matchesItem.test(c.getValue())) {
        call("turn/interrupt", GppJson.object().put("threadId", c.getKey()).put("turnId", turn), SETUP);
        return;
      }
    }
    throw new SessionException("This subagent isn't working on anything Codex can interrupt now.");
  }

  // ── What Codex sends ────────────────────────────────────────────────────────────────────────────────────────

  /**
   * A subagent's thread is known as soon as its start or its spawn is read: its approval requests come on threads of
   * their own and may be handled before the notifications that came first.
   */
  @Override
  protected void received(String method, JsonNode params) {
    JsonNode p = params == null ? GppJson.object() : params;
    if ("thread/started".equals(method)) {
      JsonNode t = p.path("thread");
      String parent = text(t.get("parentThreadId")) != null ? text(t.get("parentThreadId"))
          : text(t.at("/source/subAgent/thread_spawn/parent_thread_id"));
      String child = text(t.get("id"));
      if (parent != null && parent.equals(threadId) && child != null && !child.equals(parent)) {
        ownedChildren.add(child);
      }
    } else if (("item/started".equals(method) || "item/completed".equals(method)) && threadId != null
        && threadId.equals(text(p.get("threadId"))) && threadId.equals(text(p.at("/item/senderThreadId")))
        && "collabAgentToolCall".equals(p.at("/item/type").asString(""))
        && "spawnAgent".equals(p.at("/item/tool").asString(""))) {
      p.at("/item/receiverThreadIds").forEach(t -> {
        String child = text(t);
        if (child != null && !child.equals(threadId)) {
          ownedChildren.add(child);
        }
      });
    }
  }

  @Override
  protected void onNotification(String method, JsonNode params) {
    JsonNode p = params == null ? GppJson.object() : params;
    if ("thread/started".equals(method)) {
      String child = text(p.at("/thread/id"));
      if (child != null && ownedChildren.contains(child)) {
        String model = SessionUsage.model(text(p.at("/thread/model")), spec.endpoints());
        if (model != null) childModels.put(child, model);
      }
      return;
    }
    String thread = text(p.get("threadId"));
    if (thread != null && !thread.equals(threadId)) {
      if (ownedChildren.contains(thread)) {
        child(thread, method, p);
      }
      return;
    }
    Turn turn = currentTurn();
    int number = turn == null ? 0 : turn.number;
    switch (method) {
      case "turn/started" -> {
        if (threadId != null && threadId.equals(thread)) {
          identifyTurn(turn, text(p.at("/turn/id")));
        }
      }
      case "turn/completed" -> {
        CodexTurn active = codexTurn;
        String completed = text(p.at("/turn/id"));
        if (turn != null && (active == null || active.turn() != turn || active.id() == null
            || completed == null || active.id().equals(completed))) {
          endTurn(turn, end(number, p.path("turn")));
        }
      }
      case "item/started", "item/completed" -> {
        if (thread == null || !thread.equals(threadId)) return;
        boolean completed = "item/completed".equals(method);
        CodexTurn active = codexTurn;
        boolean current = active != null && active.turn() == turn && active.id() != null
            && active.id().equals(text(p.get("turnId")));
        JsonNode reported = p.path("item");
        if (!current && "async".equals(text(reported.get("delivery"))) && reported.path("questions").isArray()) return;
        item(reported, completed, null);
        if (completed && current && !"userMessage".equals(text(reported.get("type")))) {
          sink.steerable();
        }
      }
      case "item/agentMessage/delta", "item/plan/delta" -> delta(p, false);
      case "item/reasoning/summaryTextDelta", "item/reasoning/textDelta" -> delta(p, true);
      case "turn/plan/updated" -> {
        List<RunItem.Plan.Step> steps = new ArrayList<>();
        for (JsonNode s : p.path("plan")) {
          String step = text(s.get("step"));
          if (step != null) {
            steps.add(new RunItem.Plan.Step(step, AcpUpdates.status(s.path("status").asString(""))));
          }
        }
        emit(new RunItem.Plan("t" + number + "-plan", steps));
      }
      case "thread/tokenUsage/updated" -> {
        if (!activeUsage(thread, turn, p)) return;
        JsonNode last = p.at("/tokenUsage/last");
        if (last.isObject()) {
          inputTokens = SessionUsage.count(last, "inputTokens");
          outputTokens = SessionUsage.count(last, "outputTokens");
          emit(new RunItem.Context(SessionUsage.count(last, "totalTokens"),
              SessionUsage.count(p.get("tokenUsage"), "modelContextWindow")));
        }
        var total = codexUsage(p.at("/tokenUsage/total"), turnModel);
        if (total != null) sink.cumulativeUsage(SessionUsage.key("codex-thread", thread), total,
            thread.equals(spec.resumeId()));
      }
      case "model/rerouted" -> {
        if (activeUsage(thread, turn, p)) turnModel = text(p.get("toModel"));
      }
      case "account/rateLimits/updated" -> {
        RunItem.Usage update = accountUsage(p.path("rateLimits"), settings.model());
        if (update != null) {
          accountUsage = update;
          emit(update);
        }
      }
      case "error" -> {
        String message = text(p.at("/error/message"));
        if (message != null) {
          notice(p.path("willRetry").asBoolean(false) ? Notice.Level.WARNING : Notice.Level.ERROR, message);
        }
      }
      case "warning", "configWarning" -> {
        String message = text(p.get("message")) != null ? text(p.get("message")) : text(p.get("summary"));
        if (message != null) {
          notice(Notice.Level.WARNING, message);
        }
      }
      case "serverRequest/resolved" -> {
        // Codex settled a request itself (its turn ended): a permission still waiting for it is withdrawn.
        resolvedRequest(thread, p.path("requestId").asString(""));
      }
      default -> {
        // Other notifications (thread status, MCP startup, diffs) aren't part of the conversation.
      }
    }
  }

  private boolean activeUsage(String thread, Turn turn, JsonNode params) {
    CodexTurn active = codexTurn;
    String turnId = text(params.get("turnId"));
    return thread != null && thread.equals(threadId) && turnId != null && active != null && active.turn() == turn
        && (active.id() == null || active.id().equals(turnId));
  }

  private RunItem.ModelUsage codexUsage(JsonNode values, String model) {
    return SessionUsage.counts(SessionUsage.model(model, spec.endpoints()), SessionUsage.count(values, "inputTokens"),
        SessionUsage.count(values, "cachedInputTokens"), SessionUsage.count(values, "cacheWriteInputTokens"),
        SessionUsage.count(values, "outputTokens"), null, false);
  }

  private SessionSink.TurnEnd end(int number, JsonNode turn) {
    RunItem.Usage account = accountUsage;
    RunItem.Usage usage = inputTokens == null && account == null ? null
        : new RunItem.Usage("t" + number + "-usage", inputTokens, outputTokens, null,
            account == null ? null : account.limit(), account == null ? null : account.status());
    return switch (turn.path("status").asString("")) {
      case "interrupted" -> new SessionSink.TurnEnd("cancelled", null, usage);
      case "failed" -> {
        String reason = switch (turn.at("/error/codexErrorInfo").asString("")) {
          case "contextWindowExceeded", "sessionBudgetExceeded" -> "max_tokens";
          case "usageLimitExceeded", "rateLimitExceeded" -> "usage_limit";
          default -> "error";
        };
        String message = text(turn.at("/error/message"));
        yield new SessionSink.TurnEnd(reason, message == null ? "Codex failed the turn." : message, usage);
      }
      default -> new SessionSink.TurnEnd("end_turn", null, usage);
    };
  }

  private void delta(JsonNode p, boolean thinking) {
    String id = text(p.get("itemId"));
    String delta = p.path("delta").asString("");
    if (id == null || delta.isEmpty()) {
      return;
    }
    streamed.add(id);
    emit(thinking ? new RunItem.Thinking(id, delta, false) : new RunItem.AgentText(id, delta, false));
  }

  /** What a subagent's thread sent: its turns, and its tool calls under its spawn. */
  private void child(String thread, String method, JsonNode p) {
    String agent = children.get(thread);
    switch (method) {
      case "model/rerouted" -> {
        String turn = text(p.get("turnId"));
        if (turn == null || !turn.equals(childTurns.get(thread))) return;
        String model = SessionUsage.model(text(p.get("toModel")), spec.endpoints());
        if (model != null) childModels.put(thread, model);
      }
      case "thread/tokenUsage/updated" -> {
        String turnId = text(p.get("turnId"));
        if (turnId == null || !turnId.equals(childTurns.get(thread))) return;
        // A fork can inherit history. Its last request belongs to this child; the cumulative total distinguishes
        // new requests from repeated notifications about the same request.
        Long watermark = SessionUsage.count(p.at("/tokenUsage/total"), "totalTokens");
        var last = codexUsage(p.at("/tokenUsage/last"), childModels.get(thread));
        if (watermark != null && last != null) sink.usage(SessionUsage.key("codex-child", thread, watermark.toString()),
            last);
      }
      case "turn/started" -> {
        String id = text(p.at("/turn/id"));
        if (id != null) {
          childTurns.put(thread, id);
        }
        childEnds.remove(thread);
        agentState(thread, ToolStatus.IN_PROGRESS, null);
      }
      case "turn/completed" -> {
        String ended = text(p.at("/turn/id"));
        inputRequests.removeIf(q -> q.thread().equals(thread) && q.turnId().equals(ended));
        withdrawAsks(key -> key instanceof InputRequest q && q.thread().equals(thread) && q.turnId().equals(ended));
        childTurns.remove(thread);
        agentState(thread, switch (p.at("/turn/status").asString("")) {
          case "interrupted" -> ToolStatus.STOPPED;
          case "failed" -> ToolStatus.FAILED;
          default -> ToolStatus.COMPLETED;
        }, text(p.at("/turn/error/message")));
      }
      case "item/started", "item/completed" -> {
        if (agent != null) {
          item(p.path("item"), "item/completed".equals(method), agent);
        }
      }
      case "serverRequest/resolved" -> {
        resolvedRequest(thread, p.path("requestId").asString(""));
      }
      default -> {
        // Its text and plan are the subagent's own.
      }
    }
  }

  /** A subagent's thread changed state: its spawn's item shows it once the spawn is known. */
  private void agentState(String thread, ToolStatus status, String output) {
    if (status != ToolStatus.IN_PROGRESS) {
      childEnds.put(thread, status);
    }
    String agent = children.get(thread);
    if (agent != null) {
      emit(new RunItem.ToolCall(agent, null, null, status, null, null, trim(output)));
    }
  }

  /** {@code collabAgentToolCall}: a spawn is the subagent's call; the other tools are steps that report its state. */
  private void collab(String id, JsonNode item, boolean completed) {
    String tool = item.path("tool").asString("");
    if ("spawnAgent".equals(tool)) {
      // A spawn starts without a receiver. Its activity can arrive before the spawn completes, so only create a
      // row once it identifies the child or the attempt itself ends.
      Set<String> receivers = new LinkedHashSet<>();
      item.path("receiverThreadIds").forEach(t -> {
        String thread = text(t);
        if (thread != null && !thread.equals(threadId)) receivers.add(thread);
      });
      ToolStatus callStatus = status(item);
      String title = agentTitle(text(item.get("prompt")));
      if (receivers.isEmpty() && completed) {
        emit(new RunItem.ToolCall(id, ToolKind.AGENT, title, callStatus, null, null, null));
      }
      for (String thread : receivers) {
        String model = SessionUsage.model(text(item.get("model")), spec.endpoints());
        if (model != null) childModels.putIfAbsent(thread, model);
        String fallback = receivers.size() == 1 ? id : activityItemId(thread);
        String agent = children.computeIfAbsent(thread, ignored -> fallback);
        ToolStatus status = callStatus == ToolStatus.FAILED || callStatus == ToolStatus.STOPPED ? callStatus
            : childEnds.getOrDefault(thread, ToolStatus.IN_PROGRESS);
        emit(new RunItem.ToolCall(agent, ToolKind.AGENT, agent.equals(fallback) ? title : null, status,
            null, null, null));
      }
    } else {
      emit(new RunItem.ToolCall(id, ToolKind.OTHER, switch (tool) {
        case "wait" -> "Wait for subagents";
        case "sendInput", "sendMessage", "followupTask" -> "Message a subagent";
        case "resumeAgent" -> "Resume a subagent";
        case "interruptAgent" -> "Interrupt a subagent";
        case "closeAgent" -> "Close a subagent";
        case "listAgents" -> "List subagents";
        default -> "Work with subagents";
      }, status(item), null, null, null));
    }
    if (completed) {
      item.path("agentsStates").properties().forEach(s -> {
        ToolStatus status = switch (s.getValue().path("status").asString("")) {
          case "completed" -> ToolStatus.COMPLETED;
          case "errored" -> ToolStatus.FAILED;
          case "interrupted", "shutdown" -> ToolStatus.STOPPED;
          default -> null;
        };
        if (status != null && children.containsKey(s.getKey()) && !childTurns.containsKey(s.getKey())) {
          agentState(s.getKey(), status, text(s.getValue().get("message")));
        }
      });
    }
  }

  /** Activity events have separate item ids for starting and finishing the same child. */
  static String activityItemId(String thread) {
    return "subagent-" + thread;
  }

  static String activityTitle(JsonNode activity) {
    return agentTitle(text(activity.get("agentPath")));
  }

  private static String agentTitle(String label) {
    String title = label == null ? "A task" : label.strip().lines().findFirst().orElse("A task");
    return title.length() > 120 ? title.substring(0, 120) + "…" : title;
  }

  static ToolStatus activityStatus(JsonNode activity) {
    return switch (activity.path("kind").asString("")) {
      case "started" -> ToolStatus.IN_PROGRESS;
      case "completed" -> ToolStatus.COMPLETED;
      case "interrupted" -> ToolStatus.STOPPED;
      default -> null; // An interaction can be a message to a running or idle agent.
    };
  }

  private void activity(JsonNode item) {
    String thread = text(item.get("agentThreadId"));
    ToolStatus reported = activityStatus(item);
    if (thread == null || thread.equals(threadId) || reported == null) {
      return;
    }
    String agent = children.computeIfAbsent(thread, CodexAppServerSession::activityItemId);
    // A child turn can finish before its parent's start report, and supplies a more precise outcome on failure.
    if (reported != ToolStatus.IN_PROGRESS && !childTurns.containsKey(thread)) {
      childEnds.putIfAbsent(thread, reported);
    }
    emit(new RunItem.ToolCall(agent, ToolKind.AGENT, agent.equals(activityItemId(thread)) ? activityTitle(item) : null,
        childEnds.getOrDefault(thread, ToolStatus.IN_PROGRESS), null, null, null));
  }

  /**
   * A run item for a thread item. {@code parent} is the spawn of the subagent whose thread it is: only its tool calls
   * show, under it.
   */
  private void item(JsonNode item, boolean completed, String parent) {
    String id = text(item.get("id"));
    if (id == null) {
      return;
    }
    String type = item.path("type").asString("");
    if (parent != null && Set.of("agentMessage", "plan", "reasoning", "contextCompaction", "collabAgentToolCall",
        "subAgentActivity").contains(type)) {
      return;
    }
    switch (type) {
      case "agentMessage", "plan" -> {
        if (completed) {
          String delta = streamed.remove(id) ? "" : item.path("text").asString("");
          emit(new RunItem.AgentText(id, delta, true,
              "agentMessage".equals(type) ? asyncQuestions(item) : List.of()));
        }
      }
      case "reasoning" -> {
        if (completed) {
          List<String> parts = new ArrayList<>();
          item.path("summary").forEach(s -> parts.add(s.asString("")));
          item.path("content").forEach(s -> parts.add(s.asString("")));
          emit(new RunItem.Thinking(id, streamed.remove(id) ? "" : String.join("\n", parts), true));
        }
      }
      case "commandExecution" -> emitUnder(parent, new RunItem.ToolCall(id, ToolKind.EXECUTE, text(item.get("command")),
          status(item), text(item.get("command")), null, completed ? trim(text(item.get("aggregatedOutput"))) : null));
      case "fileChange" -> {
        List<String> paths = new ArrayList<>();
        boolean deletes = item.path("changes").size() > 0;
        for (JsonNode c : item.path("changes")) {
          String path = text(c.get("path"));
          if (path != null) {
            paths.add(path);
          }
          deletes &= "delete".equals(c.at("/kind/type").asString(""));
        }
        changes.put(id, List.copyOf(paths));
        emitUnder(parent, new RunItem.ToolCall(id, deletes ? ToolKind.DELETE : ToolKind.EDIT,
            "Change " + paths.size() + (paths.size() == 1 ? " file" : " files"), status(item), null, paths, null));
        if (completed) {
          changes.remove(id);
        }
      }
      case "mcpToolCall" -> emitUnder(parent, new RunItem.ToolCall(id, ToolKind.MCP,
          item.path("server").asString("") + ": " + item.path("tool").asString(""), status(item), null, null,
          completed ? trim(mcpOutput(item)) : null));
      case "dynamicToolCall" -> emitUnder(parent, new RunItem.ToolCall(id, ToolKind.OTHER, text(item.get("tool")), status(item),
          null, null, null));
      case "webSearch" -> emitUnder(parent, new RunItem.ToolCall(id, ToolKind.FETCH, "Search: " + item.path("query").asString(""),
          completed ? ToolStatus.COMPLETED : ToolStatus.IN_PROGRESS, null, null, null));
      case "imageView" -> emitUnder(parent, new RunItem.ToolCall(id, ToolKind.READ, "View an image",
          completed ? ToolStatus.COMPLETED : ToolStatus.IN_PROGRESS, null,
          text(item.get("path")) == null ? null : List.of(text(item.get("path"))), null));
      case "contextCompaction" -> {
        if (completed) {
          notice(Notice.Level.INFO, "Codex compacted the conversation to stay within its context.");
        }
      }
      case "collabAgentToolCall" -> collab(id, item, completed);
      case "subAgentActivity" -> activity(item);
      default -> {
        // The person's own message and items the run doesn't show.
      }
    }
  }

  private void emitUnder(String parent, RunItem.ToolCall call) {
    emit(call.under(parent));
  }

  /** Codex also sends the formatted text of an asynchronous question. Keep both on the same conversation item. */
  private static List<RunItem.AsyncQuestion> asyncQuestions(JsonNode item) {
    JsonNode questions = item.path("questions");
    if (!"async".equals(text(item.get("delivery"))) || !questions.isArray()
        || questions.size() > MAX_ASYNC_QUESTIONS) return List.of();
    List<RunItem.AsyncQuestion> result = new ArrayList<>();
    int remaining = MAX_ASYNC_QUESTION_TEXT;
    for (JsonNode question : questions) {
      String title = text(question.get("title"));
      JsonNode options = question.get("options");
      if (title == null || title.length() > remaining) return List.of();
      remaining -= title.length();
      Set<String> labels = new LinkedHashSet<>();
      if (options != null && !options.isNull()) {
        if (!options.isArray() || options.size() > MAX_ASYNC_OPTIONS) return List.of();
        for (JsonNode option : options) {
          String label = text(option);
          if (label == null || label.length() > remaining || !labels.add(label)) return List.of();
          remaining -= label.length();
        }
      }
      result.add(new RunItem.AsyncQuestion(title, List.copyOf(labels)));
    }
    return result;
  }

  private static ToolStatus status(JsonNode item) {
    return switch (item.path("status").asString("")) {
      case "completed" -> ToolStatus.COMPLETED;
      case "failed", "declined" -> ToolStatus.FAILED;
      case "interrupted" -> ToolStatus.STOPPED;
      case "inProgress" -> ToolStatus.IN_PROGRESS;
      default -> ToolStatus.PENDING;
    };
  }

  private static String mcpOutput(JsonNode item) {
    String error = text(item.at("/error/message"));
    if (error != null) {
      return error;
    }
    for (JsonNode c : item.at("/result/content")) {
      String t = "text".equals(c.path("type").asString("")) ? text(c.get("text")) : null;
      if (t != null) {
        return t;
      }
    }
    return null;
  }

  /** Only the default quota and a quota explicitly associated with this model apply to this run. */
  static RunItem.Usage accountUsage(JsonNode rateLimits, String model) {
    String bucket = text(rateLimits.get("limitId"));
    if (bucket != null && !"codex".equals(bucket) && !bucket.equals(model)
        && (model == null || !model.equals(text(rateLimits.get("normalModelSlug"))))) {
      return null;
    }
    List<String> parts = new ArrayList<>();
    List<RunItem.Window> windows = new ArrayList<>();
    boolean reached = switch (rateLimits.path("rateLimitReachedType").asString("")) {
      case "rate_limit_reached", "workspace_owner_credits_depleted", "workspace_member_credits_depleted",
          "workspace_owner_usage_limit_reached", "workspace_member_usage_limit_reached" -> true;
      default -> false;
    };
    boolean unknownReset = false;
    long resetsAt = 0;
    for (String window : List.of("primary", "secondary")) {
      JsonNode w = rateLimits.path(window);
      JsonNode percent = w.path("usedPercent");
      if (percent.isNumber() && Double.isFinite(percent.asDouble()) && percent.asDouble() >= 0) {
        Long duration = SessionUsage.count(w, "windowDurationMins");
        long minutes = duration == null ? 0 : duration;
        Long reset = SessionUsage.count(w, "resetsAt");
        if (reset != null && reset == 0) reset = null;
        String label = minutes == 10080 ? "Weekly limit" : minutes == 1440 ? "Daily limit"
            : minutes == 0 ? ("primary".equals(window) ? "Primary limit" : "Secondary limit")
            : minutes % 60 == 0 ? minutes / 60 + "-hour limit" : minutes + "-minute limit";
        windows.add(new RunItem.Window(label, Math.min(100, percent.asDouble()), reset));
        String span = minutes == 0 ? "" : minutes % 60 == 0 ? " " + minutes / 60 + " h" : " " + minutes + " min";
        parts.add(Math.round(percent.asDouble()) + "% of the" + span + " limit used");
        if (percent.asDouble() >= 100) {
          reached = true;
          if (reset == null) unknownReset = true;
          else resetsAt = Math.max(resetsAt, reset);
        }
      }
    }
    if (parts.isEmpty() && !reached) {
      return null;
    }
    RunItem.Limit status = new RunItem.Limit(reached, resetsAt > 0 && !unknownReset ? resetsAt : null);
    String description = parts.isEmpty() ? "Usage limit reached" : String.join("; ", parts);
    String plan = switch (rateLimits.path("planType").asString("")) {
      case "free" -> "Free";
      case "go" -> "Go";
      case "plus" -> "Plus";
      case "pro" -> "Pro";
      case "prolite" -> "Pro Lite";
      case "promax" -> "Pro Max";
      case "team" -> "Team";
      case "business" -> "Business";
      case "enterprise" -> "Enterprise";
      case "edu" -> "Edu";
      default -> null;
    };
    return new RunItem.Usage("rate-limit", null, null, null, description, status, new RunItem.Quota(plan, windows));
  }

  @Override
  protected Object onRequest(String method, JsonNode params, Incoming call) throws RpcException {
    JsonNode p = params == null ? GppJson.object() : params;
    return switch (method) {
      case "item/commandExecution/requestApproval" -> approval(call.id(), p, ToolKind.EXECUTE);
      case "item/fileChange/requestApproval" -> approval(call.id(), p, ToolKind.EDIT);
      case "item/tool/requestUserInput" -> userInput(call.id(), p);
      case "item/permissions/requestApproval" -> {
        notice(Notice.Level.WARNING, "Codex asked for more permissions than the run's sandbox gives; GateRook "
            + "granted none. Choose another mode for the run if it needs them.");
        ObjectNode none = GppJson.object();
        none.putObject("permissions");
        yield none.put("scope", "turn");
      }
      case "mcpServer/elicitation/request" -> elicitation(call.id(), p);
      default -> throw unknown(method);
    };
  }

  private boolean currentInput(InputRequest request) {
    Turn owner = request.owner();
    if (owner == null || currentTurn() != owner || owner.cancelled || owner.done.get()) return false;
    if (request.thread().equals(threadId)) {
      CodexTurn active = codexTurn;
      return active != null && active.turn() == owner && request.turnId().equals(active.id());
    }
    return ownedChildren.contains(request.thread()) && request.turnId().equals(childTurns.get(request.thread()));
  }

  private void resolvedRequest(String thread, String id) {
    inputRequests.removeIf(q -> q.thread().equals(thread) && String.valueOf(q.rpcId()).equals(id));
    withdrawAsks(key -> key instanceof InputRequest q ? q.thread().equals(thread) && String.valueOf(q.rpcId()).equals(id)
        : String.valueOf(key).equals(id));
  }

  @Override protected void beforeTurnEnd(Turn turn) {
    inputRequests.removeIf(q -> q.owner() == turn);
    withdrawAsks(key -> key instanceof InputRequest q && q.owner() == turn);
  }

  /** Native Codex questions use provider IDs for the response and the run's existing interactive question cards. */
  private JsonNode userInput(Object rpcId, JsonNode params) throws RpcException {
    String thread = text(params.get("threadId"));
    String turnId = text(params.get("turnId"));
    String item = text(params.get("itemId"));
    if (thread == null || turnId == null || item == null) throw invalidQuestion();
    InputRequest request = new InputRequest(rpcId, thread, turnId, currentTurn());
    inputRequests.add(request);
    try {
      flushEvents();
      if (!currentInput(request)) throw new RpcException(Gpp.INVALID_PARAMS, "Unknown or inactive question turn");
      List<InputQuestion> questions = inputQuestions(params.get("questions"), thread + "/" + turnId + "/" + item);
      ObjectNode result = GppJson.object();
      ObjectNode answers = result.putObject("answers");
      for (InputQuestion question : questions) {
        String answer = askQuestion(request, question.question(), () -> inputRequests.contains(request) && currentInput(request));
        if (answer == null || !inputRequests.contains(request) || !currentInput(request)) {
          answers.removeAll();
          break;
        }
        answers.putObject(question.id()).putArray("answers").add(answer);
      }
      return result;
    } finally {
      inputRequests.remove(request);
    }
  }

  private static List<InputQuestion> inputQuestions(JsonNode questions, String item) throws RpcException {
    if (questions == null || !questions.isArray() || questions.isEmpty()) throw invalidQuestion();
    Set<String> ids = new LinkedHashSet<>();
    List<InputQuestion> result = new ArrayList<>();
    for (JsonNode raw : questions) {
      String id = text(raw.get("id"));
      String prompt = text(raw.get("question"));
      if (id == null || !ids.add(id) || prompt == null) throw invalidQuestion();
      if (raw.has("isSecret") && !raw.get("isSecret").isBoolean()
          || raw.has("isOther") && !raw.get("isOther").isBoolean()) throw invalidQuestion();
      if (raw.path("isSecret").asBoolean(false)) {
        throw new RpcException(Gpp.INVALID_PARAMS, "Secret answers cannot be collected in the task conversation");
      }
      JsonNode options = raw.get("options");
      if (options != null && !options.isArray() && !options.isNull()) throw invalidQuestion();
      List<String> choices = new ArrayList<>();
      List<String> descriptions = new ArrayList<>();
      if (options != null && options.isArray()) {
        for (JsonNode option : options) {
          String label = text(option.get("label"));
          if (label == null || choices.contains(label)) throw invalidQuestion();
          choices.add(label);
          descriptions.add(option.path("description").asString(""));
        }
      }
      int position = result.size() + 1;
      var question = new SessionSink.Question(item + "/" + position, prompt, choices, false, text(raw.get("header")),
          descriptions, position, questions.size(), choices.isEmpty() ? null : raw.path("isOther").asBoolean(false));
      result.add(new InputQuestion(id, question));
    }
    return result;
  }

  private static RpcException invalidQuestion() {
    return new RpcException(Gpp.INVALID_PARAMS, "Invalid Codex question");
  }

  private static final List<PermissionOption> MCP_OPTIONS = List.of(
      new PermissionOption("accept", "Allow once", PermissionOption.Kind.ALLOW_ONCE),
      new PermissionOption("acceptForSession", "Allow for this conversation", PermissionOption.Kind.ALLOW_ALWAYS),
      new PermissionOption("cancel", "Deny", PermissionOption.Kind.REJECT_ONCE));

  private static final List<PermissionOption> OPTIONS = List.of(
      new PermissionOption("accept", "Allow once", PermissionOption.Kind.ALLOW_ONCE),
      new PermissionOption("acceptForSession", "Allow for this conversation", PermissionOption.Kind.ALLOW_ALWAYS),
      new PermissionOption("decline", "Deny", PermissionOption.Kind.REJECT_ONCE),
      new PermissionOption("cancel", "Deny and stop the turn", PermissionOption.Kind.REJECT_ONCE));

  private JsonNode approval(Object requestId, JsonNode p, ToolKind kind) throws RpcException {
    if (!ours(p.path("threadId").asString(""))) {
      throw new RpcException(-32602, "Unknown thread");
    }
    Turn owner = currentTurn();
    if (owner == null || owner.cancelled || owner.done.get()) return GppJson.object().put("decision", "decline");
    if (owner.reviewedBranchAction) {
      CodexTurn active = codexTurn;
      String reportedTurn = text(p.get("turnId"));
      if (!threadId.equals(text(p.get("threadId"))) || reportedTurn == null || active == null || active.turn() != owner
          || active.id() != null && !active.id().equals(reportedTurn)) {
        return GppJson.object().put("decision", "decline");
      }
    }
    flushEvents();
    String itemId = text(p.get("itemId")) != null ? text(p.get("itemId")) : "ask-" + requestId;
    List<String> paths = new ArrayList<>();
    String command = null;
    String title = text(p.get("reason"));
    if (kind == ToolKind.EXECUTE) {
      command = text(p.get("command"));
      if (command == null || command.isBlank() || text(p.get("cwd")) == null || text(p.get("cwd")).isBlank()) {
        return GppJson.object().put("decision", "decline");
      }
      paths.add(text(p.get("cwd")));
      title = title != null ? title : "Run a command";
    } else {
      paths.addAll(changes.getOrDefault(itemId, List.of()));
      if (text(p.get("grantRoot")) != null) {
        paths.add(text(p.get("grantRoot")));
      }
      title = title != null ? title : "Change files";
    }
    SessionSink.PermissionAsk ask = new SessionSink.PermissionAsk(itemId, kind, title, command, paths, OPTIONS);
    PermissionDecision d = askPermission(requestId, ask);
    return GppJson.object().put("decision", decision(d));
  }

  /** The run's thread, or the thread of a subagent it started. */
  private boolean ours(String thread) {
    return thread != null && (thread.equals(threadId) || ownedChildren.contains(thread));
  }

  /** {@code cancel} when the turn stopped first; an option Codex didn't offer, or a mismatched one, declines. */
  static String decision(PermissionDecision d) {
    return decision(d, OPTIONS, "decline");
  }

  private static String decision(PermissionDecision d, List<PermissionOption> options, String otherwise) {
    if (d == null) {
      return "cancel";
    }
    for (PermissionOption o : options) {
      boolean allows = o.kind() == PermissionOption.Kind.ALLOW_ONCE || o.kind() == PermissionOption.Kind.ALLOW_ALWAYS;
      if (o.id().equals(d.optionId()) && allows == d.allowed()) {
        return o.id();
      }
    }
    return otherwise;
  }

  /**
   * An MCP server's request through Codex. Codex's approval of an MCP tool call (a form without fields, marked
   * {@code mcp_tool_call}) goes to the sink and is answered as Codex's own client answers it; any other form asks the
   * person for input GateRook doesn't collect, and is declined.
   */
  private JsonNode elicitation(Object requestId, JsonNode p) {
    JsonNode schema = p.get("requestedSchema");
    boolean approval = ours(p.path("threadId").asString(""))
        && "mcp_tool_call".equals(p.at("/_meta/codex_approval_kind").asString(""))
        && "form".equals(p.path("mode").asString("form"))
        && (schema == null || schema.isNull() || schema.path("properties").isObject()
            && schema.path("properties").isEmpty());
    if (!approval) {
      notice(Notice.Level.WARNING, "An MCP server asked Codex for input; GateRook declined it.");
      return GppJson.object().put("action", "decline");
    }
    flushEvents();
    JsonNode persist = p.at("/_meta/persist");
    boolean forSession = persist.isArray() ? persist.valueStream().anyMatch(v -> "session".equals(v.asString("")))
        : "session".equals(persist.asString(""));
    List<PermissionOption> options = forSession ? MCP_OPTIONS
        : List.of(MCP_OPTIONS.getFirst(), MCP_OPTIONS.getLast());
    String message = text(p.get("message"));
    SessionSink.PermissionAsk ask = new SessionSink.PermissionAsk("ask-" + requestId, ToolKind.MCP,
        message != null ? message : "Run an MCP tool", null, List.of(), options);
    String decision = decision(askPermission(requestId, ask), options, "cancel");
    ObjectNode answer = GppJson.object().put("action", decision.equals("cancel") ? "cancel" : "accept");
    answer.putNull("content");
    if (decision.equals("acceptForSession")) {
      answer.putObject("_meta").put("persist", "session");
    } else if (decision.equals("cancel")) {
      answer.putObject("_meta").put("codex_approval_cancellation_reason", "user");
    } else {
      answer.putNull("_meta");
    }
    return answer;
  }

  private static String version() {
    String v = CodexAppServerSession.class.getPackage().getImplementationVersion();
    return v == null ? "dev" : v;
  }
}
