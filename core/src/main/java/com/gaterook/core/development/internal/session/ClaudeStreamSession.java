package com.gaterook.core.development.internal.session;

import com.gaterook.connectors.support.LocalPrograms;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.PipedProcess;
import com.gaterook.core.development.internal.session.AgentSession.Attachment;
import com.gaterook.core.development.internal.session.SessionSink.PermissionAsk;
import com.gaterook.core.development.internal.session.SessionSink.PermissionDecision;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption;
import com.gaterook.core.development.internal.session.SessionSink.Question;
import com.gaterook.core.development.internal.session.SessionSink.TurnEnd;
import java.io.BufferedReader;
import java.io.IOException;
import java.nio.file.Path;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;
import java.util.function.Predicate;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * A conversation with Claude Code over its stream-json protocol (the Agent SDK's): one JSON object per line on
 * standard input and output. GateRook initializes the program, sends each turn as a {@code user} line, answers its
 * {@code can_use_tool} requests through the sink (on a virtual thread of their own, so the reader keeps reading), and
 * stops a turn with an {@code interrupt} request. A turn Claude takes by itself, when something it left running in the
 * background ends, is the run's turn as well, and a turn that ends while Claude's session runs on for work it waits for
 * in the background goes on until Claude is idle. Answers allow or refuse once: {@code permission_suggestions} (new
 * rules, more folders) are never applied. {@code AskUserQuestion} reaches the person as questions and returns their
 * answers. Model changes and explicit Ultracode and Fast mode choices use control requests. Changes to the permission
 * mode or effort, or restoring an inherited setting, reopen the same conversation with the new launch settings.
 */
public final class ClaudeStreamSession implements AgentSession {

  public static final String PROTOCOL = "claude-stream";

  static final Duration START = Duration.ofSeconds(60);
  static final Duration CONTROL = Duration.ofSeconds(15);
  static final int MAX_LINE = 32 << 20;
  static final Pattern SESSION_ID = Pattern.compile(
      "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}");
  private static final List<PermissionOption> OPTIONS = List.of(
      new PermissionOption("allow", "Allow", PermissionOption.Kind.ALLOW_ONCE),
      new PermissionOption("deny", "Deny", PermissionOption.Kind.REJECT_ONCE));
  /** Makes Claude Code sessions; {@code sandbox} says whether Claude's sandbox works on this computer. */
  public static final class Factory implements AgentSession.Factory {

    private final AgentProcessLauncher launcher;
    private final boolean sandbox;

    public Factory(AgentProcessLauncher launcher, boolean sandbox) {
      this.launcher = launcher;
      this.sandbox = sandbox;
    }

    public static Factory forThisComputer(AgentProcessLauncher launcher) {
      return new Factory(launcher, ClaudeLaunch.sandboxAvailable(System.getProperty("os.name"),
          name -> LocalPrograms.find(name, List.of())));
    }

    @Override
    public String protocol() {
      return PROTOCOL;
    }

    @Override
    public AgentSession create(Spec spec, SessionSink sink) {
      return new ClaudeStreamSession(spec, sink, launcher, sandbox);
    }
  }

  /** One start of the program; a relaunch replaces it, and the replaced one's end is not the session's. */
  private static final class Program {

    final PipedProcess process;
    volatile Thread reader;
    volatile boolean started;
    volatile boolean replaced;
    /** At most one current reply of each kind. A newer request supersedes a late reply. */
    volatile String contextRequest;
    volatile String planRequest;
    volatile long planRequestedAt;

    Program(PipedProcess process) {
      this.process = process;
    }
  }

  private final Spec spec;
  private final SessionSink sink;
  private volatile List<WorktreeGit> worktreeGit = List.of();
  private final AgentProcessLauncher launcher;
  private final boolean sandbox;
  /** Pictures Claude takes inline, up to its size for one image; the rest are named as files. */
  static final Set<String> IMAGE_TYPES = Set.of("image/png", "image/jpeg", "image/gif", "image/webp");
  static final long MAX_IMAGE = 5L * 1024 * 1024;

  private final JsonMapper json = ClaudeLaunch.json();
  private final ClaudeFrames frames;
  private final Object writing = new Object();
  private final Object launching = new Object();
  private final AtomicLong requests = new AtomicLong();
  private final Map<String, CompletableFuture<JsonNode>> controls = new ConcurrentHashMap<>();
  private final Map<String, Thread> asks = new ConcurrentHashMap<>();
  private final Set<String> withdrawn = ConcurrentHashMap.newKeySet();
  private final Object turns = new Object();
  /** Claude may fold these prompts into the current response or consume them in a following turn. */
  private final Map<String, CompletableFuture<Boolean>> followups = new HashMap<>();
  private String firstUuid;
  private volatile boolean steering;
  private TurnEnd deferredEnd;
  /**
   * Claude's session state as it said it last ({@code running}, {@code requires_action} or {@code idle}), which
   * {@code CLAUDE_CODE_SDK_READS_SESSION_STATE} asks it for; {@code null} before it says one, or from a Claude Code that
   * doesn't. Under {@link #turns}.
   */
  private String sessionState;
  /** Whether Claude's latest list of its work in the background holds work it waits for. Under {@link #turns}. */
  private boolean backgroundWork;
  /**
   * The {@link #deferredEnd} of a turn that ended while Claude's session ran on for work it waits for in the background:
   * only Claude being idle, Claude responding again or an interrupt it answered releases it. Under {@link #turns}.
   */
  private boolean awaitingIdle;

  private volatile Program program;
  private volatile boolean turn;
  private volatile boolean interrupted;
  private volatile boolean reviewedBranchTurn;
  private volatile boolean closing;
  private volatile Settings next;
  /** What Claude runs with now; read by the threads that answer its requests. */
  private volatile Settings current;
  private String sessionId;
  private boolean spoken;

  ClaudeStreamSession(Spec spec, SessionSink sink, AgentProcessLauncher launcher, boolean sandbox) {
    this.spec = spec;
    this.sink = sink;
    this.launcher = launcher;
    this.sandbox = sandbox;
    this.frames = new ClaudeFrames(sink, json, spec.endpoints());
  }

  @Override
  public synchronized String open() throws SessionException {
    if (spec.resumeId() != null && !SESSION_ID.matcher(spec.resumeId()).matches()) {
      throw new SessionException("This run's Claude Code conversation id isn't one Claude Code made.");
    }
    sessionId = spec.resumeId() != null ? spec.resumeId() : UUID.randomUUID().toString();
    spoken = spec.resumeId() != null;
    current = spec.settings();
    next = current;
    launch(current);
    return sessionId;
  }

  @Override
  public synchronized void prompt(Prompt prompt) throws SessionException {
    if (turn) {
      throw new SessionException("Claude Code is still working on the last message.");
    }
    Settings selected = next;
    reviewedBranchTurn = prompt.reviewedBranchAction();
    // A reviewed publication can need a different checkout and the network. The CLI asks before each command in
    // manual mode. Keep the selected settings in next so the next ordinary turn resumes the normal sandbox.
    apply(reviewedBranchTurn
        ? new Settings(Mode.ASK, selected.model(), selected.effort(), selected.ultraMode(), selected.fastMode()) : selected);
    ObjectNode frame = userFrame(prompt);
    synchronized (turns) {
      firstUuid = frame.path("uuid").asString();
      steering = false;
      interrupted = false;
      // A turn of the run's begins with nothing of an earlier one pending.
      deferredEnd = null;
      awaitingIdle = false;
      turn = true;
    }
    try {
      send(frame);
    } catch (SessionException e) {
      turn = false;
      throw e;
    }
    spoken = true;
  }

  private ObjectNode userFrame(Prompt prompt) throws SessionException {
    ObjectNode message = object().put("role", "user");
    message.set("content", content(prompt));
    ObjectNode frame = object().put("type", "user").put("uuid", UUID.randomUUID().toString());
    frame.set("message", message);
    frame.putNull("parent_tool_use_id");
    frame.put("session_id", sessionId);
    return frame;
  }

  @Override
  public boolean supportsSteering() {
    return steering && !reviewedBranchTurn && turn && !interrupted && !closing && Settings.takesFollowUp(current, next);
  }

  @Override
  public boolean modePending() {
    Settings now = current;
    Settings chosen = next;
    return turn && !closing && now != null && chosen != null && !reviewedBranchTurn && now.mode() != chosen.mode();
  }

  @Override
  public boolean steer(Prompt prompt) throws SessionException {
    if (prompt.reviewedBranchAction() || !supportsSteering()) return false;
    ObjectNode frame = userFrame(prompt).put("priority", "next");
    frame.putObject("origin").put("kind", "human");
    String uuid = frame.path("uuid").asString();
    CompletableFuture<Boolean> accepted = new CompletableFuture<>();
    synchronized (turns) {
      if (!supportsSteering()) return false;
      followups.put(uuid, accepted);
    }
    try {
      send(frame);
      return accepted.get(CONTROL.toMillis(), TimeUnit.MILLISECONDS);
    } catch (ExecutionException | TimeoutException e) {
      throw new SessionException("Claude Code did not confirm receipt of the message.", e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new SessionException("Interrupted while waiting for Claude Code to receive the message.", e);
    } finally {
      if (!accepted.isDone()) {
        synchronized (turns) {
          followups.remove(uuid);
        }
        finishDeferred();
      }
    }
  }

  /**
   * The message's content: its text, with a line naming each attached file or folder, then each attached picture of
   * a kind Claude takes as an image block; a larger one is named like a file.
   */
  private static tools.jackson.databind.node.ArrayNode content(Prompt prompt) throws SessionException {
    StringBuilder text = new StringBuilder(prompt.text());
    List<ObjectNode> images = new ArrayList<>();
    for (Attachment a : prompt.attachments()) {
      try {
        if (a.kind() == Attachment.Kind.IMAGE && a.mimeType() != null && IMAGE_TYPES.contains(a.mimeType())
            && java.nio.file.Files.size(a.path()) <= MAX_IMAGE) {
          ObjectNode image = JsonNodeFactory.instance.objectNode().put("type", "image");
          image.putObject("source").put("type", "base64").put("media_type", a.mimeType()).put("data",
              java.util.Base64.getEncoder().encodeToString(java.nio.file.Files.readAllBytes(a.path())));
          images.add(image);
          continue;
        }
      } catch (IOException e) {
        throw new SessionException("The attachment " + a.name() + " can't be read: " + e.getMessage(), e);
      }
      text.append(text.isEmpty() ? "" : "\n\n").append(a.kind() == Attachment.Kind.FOLDER
          ? "Attached folder (read only): " : "Attached file: ").append(a.path());
    }
    tools.jackson.databind.node.ArrayNode content = JsonNodeFactory.instance.arrayNode();
    content.addObject().put("type", "text").put("text", text.toString());
    images.forEach(content::add);
    return content;
  }

  @Override
  public void cancel() {
    if (!turn || closing) {
      return;
    }
    synchronized (turns) {
      interrupted = true;
      // Claude's turn had ended, and the run's waited for Claude to be idle: the interrupt stops Claude's work in the
      // background, and the turn ends as interrupted once Claude has answered.
      if (awaitingIdle && deferredEnd != null) {
        deferredEnd = new TurnEnd("cancelled", null, deferredEnd.usage());
        awaitingIdle = false;
      }
    }
    // The turn ends with Claude's result frame; a program that doesn't answer ends it when it is closed.
    Thread.ofVirtual().name("claude-interrupt-" + spec.runId()).start(() -> {
      try {
        control(object().put("subtype", "interrupt"), CONTROL);
      } catch (SessionException e) {
        // The run shows the turn as working until Claude ends it or the run stops.
      }
      // A turn whose end waited only for Claude to be idle ends now.
      finishDeferred();
    });
  }

  @Override
  public boolean stopsSubagents() {
    return true;
  }

  @Override
  public void stopSubagent(Predicate<String> matchesItem) throws SessionException {
    String task = frames.task(matchesItem);
    if (task == null || closing) {
      throw new SessionException("Claude Code didn't say which of its tasks this subagent is, or it has ended. "
          + "Interrupt stops the whole turn.");
    }
    control(object().put("subtype", "stop_task").put("task_id", task), CONTROL);
  }

  @Override
  public boolean configure(Settings settings) {
    if (closing || settings == null || settings.mode() == null) {
      return false;
    }
    next = settings;
    if (supportsSteering()) sink.steerable();
    return true;
  }

  @Override
  public boolean alive() {
    Program p = program;
    return !closing && p != null && p.process.alive();
  }

  @Override
  public void close() {
    Program p;
    synchronized (launching) {
      closing = true;
      p = program;
    }
    if (p == null) {
      return;
    }
    p.process.stop();
    Thread reader = p.reader;
    if (reader != null && reader != Thread.currentThread()) {
      try {
        reader.join(Duration.ofSeconds(5));
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
    }
  }

  // ── Launch and settings ──────────────────────────────────────────────────────────────────────────────────────

  private void launch(Settings settings) throws SessionException {
    if (closing) {
      throw new SessionException("The run was stopped.");
    }
    String spelled;
    try {
      spelled = null;
      for (Path root : spec.projectRoots()) {
        spelled = ClaudeLaunch.otherSpelling(root);
        if (spelled != null) break;
      }
    } catch (IOException e) {
      throw new SessionException("GateRook can't check the worktree's .claude folder: " + e.getMessage(), e);
    }
    if (spelled != null) {
      throw new SessionException("The worktree holds " + spelled + ", which Claude Code reads as its .claude folder "
          + "of settings and hooks, while its sandbox guards only the name .claude. Check what it holds, remove it or "
          + "rename it .claude, then continue the run.");
    }
    Spec launch = new Spec(spec.runId(), spec.agent(), spec.program(), spec.worktree(), spec.runDir(),
        spec.accountEnv(), settings, spec.endpoints(), spec.readOnly(), spoken ? sessionId : null, spec.worktrees(),
        spec.scratch());
    List<String> args;
    try {
      worktreeGit = sandbox && settings.mode() == Mode.EDIT ? sink.worktreeGit() : List.of();
      args = ClaudeLaunch.prepare(launch, sessionId, sandbox, worktreeGit);
    } catch (IOException e) {
      throw new SessionException("GateRook could not write the run's settings: " + e.getMessage(), e);
    }
    Program p;
    synchronized (launching) {
      if (closing) throw new SessionException("The run was stopped.");
      try {
        p = new Program(launcher.startPiped(spec.program(), args, spec.worktree(), spec.launchEnvironment()));
      } catch (IOException e) {
        throw new SessionException("Claude Code could not start: " + e.getMessage(), e);
      }
      frames.opened(sessionId, spoken);
      steering = false;
      program = p;
      synchronized (turns) {
        // The new program says its own state and its own work in the background; what the old one said is gone.
        sessionState = null;
        backgroundWork = false;
        awaitingIdle = false;
      }
      p.reader = Thread.ofVirtual().name("claude-" + spec.runId()).start(() -> read(p));
    }
    try {
      control(object().put("subtype", "initialize"), START);
    } catch (SessionException e) {
      p.replaced = true;
      p.process.stop();
      List<String> lines = p.process.lastErrorLines();
      throw new SessionException("Claude Code did not start" + (lines.isEmpty() ? ": " + e.getMessage()
          : ": " + lines.getLast()), e);
    }
    p.started = true;
    if (!p.process.alive()) {
      throw new SessionException("Claude Code ended as it started.");
    }
    refreshMeters(p, true);
  }

  /** Brings the program to {@code target}: control requests where Claude takes them, else a relaunch. */
  private void apply(Settings target) throws SessionException {
    if (target.equals(current)) {
      return;
    }
    boolean inheritUltracode = target.ultraMode() == null && current.ultraMode() != null;
    boolean inheritFast = target.fastMode() == null && current.fastMode() != null;
    if (inheritUltracode || inheritFast || !Objects.equals(target.effort(), current.effort()) || target.mode() != current.mode()) {
      Program old = program;
      old.replaced = true;
      old.process.stop();
      Thread reader = old.reader;
      if (reader != null) {
        try {
          reader.join(Duration.ofSeconds(5));
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          throw new SessionException("Interrupted while Claude Code restarted.", e);
        }
      }
      launch(target);
      current = target;
      return;
    }
    if (!Objects.equals(target.model(), current.model())) {
      control(object().put("subtype", "set_model").put("model", target.model()), CONTROL);
      current = new Settings(current.mode(), target.model(), current.effort(), current.ultraMode(), current.fastMode());
    }
    ObjectNode flags = object();
    if (!Objects.equals(target.ultraMode(), current.ultraMode())) flags.put("ultracode", target.ultraMode());
    if (!Objects.equals(target.fastMode(), current.fastMode())) flags.put("fastMode", target.fastMode());
    if (!flags.isEmpty()) {
      ObjectNode request = object().put("subtype", "apply_flag_settings");
      request.set("settings", flags);
      control(request, CONTROL);
    }
    current = target;
  }

  // ── Reading ──────────────────────────────────────────────────────────────────────────────────────────────────

  private void read(Program p) {
    try (Reader in = new BufferedReader(new InputStreamReader(p.process.stdout(), StandardCharsets.UTF_8), 1 << 16)) {
      StringBuilder line = new StringBuilder();
      String text;
      while ((text = line(in, line)) != null) {
        JsonNode frame;
        try {
          frame = json.readTree(text);
        } catch (JacksonException e) {
          continue;
        }
        if (frame != null && frame.isObject()) {
          dispatch(p, frame);
        }
      }
    } catch (IOException e) {
      // The program ended or closed its output.
    } catch (RuntimeException e) {
      // A sink that failed: the program is stopped below, so the run sees it end.
      p.process.stop();
    }
    ended(p);
  }

  private void dispatch(Program p, JsonNode f) {
    switch (Objects.requireNonNullElse(ClaudeTools.text(f, "type"), "")) {
      case "control_response" -> {
        JsonNode r = f.get("response");
        String id = ClaudeTools.text(r, "request_id");
        if (id != null && (id.equals(p.contextRequest) || id.equals(p.planRequest))) {
          boolean context = id.equals(p.contextRequest);
          if (context) p.contextRequest = null;
          else p.planRequest = null;
          if (p == program && !p.replaced && !closing && "success".equals(ClaudeTools.text(r, "subtype"))
              && r.path("response").isObject()) {
            if (context) frames.contextUsage(r.get("response"));
            else frames.planUsage(r.get("response"));
          }
          return;
        }
        CompletableFuture<JsonNode> reply = id == null ? null : controls.get(id);
        if (reply != null) {
          if ("error".equals(ClaudeTools.text(r, "subtype"))) {
            String error = ClaudeTools.text(r, "error");
            reply.completeExceptionally(new SessionException(error == null ? "Claude Code refused." : error));
          } else {
            JsonNode body = r.get("response");
            reply.complete(body == null ? object() : body);
          }
        }
      }
      case "control_request" -> request(ClaudeTools.text(f, "request_id"), f.get("request"));
      case "control_cancel_request" -> withdraw(ClaudeTools.text(f, "request_id"));
      case "command_lifecycle" -> lifecycle(f);
      case "result" -> {
        result(f);
        refreshMeters(p, true);
      }
      case "rate_limit_event" -> {
        frames.frame(f);
        refreshMeters(p, false);
      }
      case "system" -> {
        switch (Objects.requireNonNullElse(ClaudeTools.text(f, "subtype"), "")) {
          case "session_state_changed" -> sessionState(p, ClaudeTools.text(f, "state"));
          case "background_tasks_changed" -> backgroundTasks(p, f.get("tasks"));
          default -> frames.frame(f);
        }
      }
      default -> {
        if (ClaudeFrames.response(f)) {
          respondsAgain(p);
          ownTurn(p);
        }
        frames.frame(f);
      }
    }
  }

  /**
   * Claude responds again while the run's turn waits for it to be idle: it went on by itself or with a message, and the
   * result of that turn of Claude's ends the run's turn instead.
   */
  private void respondsAgain(Program p) {
    synchronized (turns) {
      if (awaitingIdle && !p.replaced && p == program) {
        deferredEnd = null;
        awaitingIdle = false;
      }
    }
  }

  /**
   * Claude Code takes a turn by itself, with no message of the run's, when a command, a subagent or a monitor it left
   * running in the background ends after its turn, or a wake-up it scheduled comes: its session's state turning
   * {@code running}, or a new response of the main conversation, while no turn is open begins that turn, if the run
   * takes it, and Claude's result ends it like any other. While a message of the run's own is on its way, the run
   * declines it: that message opens the turn. Such a turn is no part of a reviewed branch action that came before it:
   * the run's mode decides its requests.
   */
  private void ownTurn(Program p) {
    if (turn || closing || p.replaced || p != program || !sink.turnStarted()) {
      return;
    }
    synchronized (turns) {
      firstUuid = null;
      interrupted = false;
      reviewedBranchTurn = false;
      deferredEnd = null;
      awaitingIdle = false;
      turn = true;
    }
  }

  /**
   * Claude's session state: {@code running} from the start of each turn, its own included, and {@code idle} once its
   * turn is over and nothing it waits for goes on in the background. A shell command in the background doesn't keep it
   * from being idle: Claude doesn't wait for one, a build or a server, though it goes on when one ends.
   */
  private void sessionState(Program p, String state) {
    if (state == null) {
      return;
    }
    synchronized (turns) {
      if (p.replaced || p != program) return;
      sessionState = state;
      if ("idle".equals(state)) awaitingIdle = false;
    }
    if ("running".equals(state)) {
      ownTurn(p);
    } else if ("idle".equals(state)) {
      finishDeferred();
    }
  }

  /**
   * Claude lists its work in the background whenever the list changes: what it waits for is anything but a shell
   * command. The list changing ends no turn: once its work ends, Claude goes on in a turn of its own or is idle.
   */
  private void backgroundTasks(Program p, JsonNode tasks) {
    boolean waits = false;
    if (tasks != null && tasks.isArray()) {
      for (JsonNode task : tasks) {
        waits |= !"local_bash".equals(ClaudeTools.text(task, "task_type"));
      }
    }
    synchronized (turns) {
      if (p.replaced || p != program) return;
      backgroundWork = waits;
    }
  }

  private void lifecycle(JsonNode frame) {
    String id = ClaudeTools.text(frame, "command_uuid");
    String state = frame.path("state").asString("");
    boolean ready;
    boolean lost = false;
    synchronized (turns) {
      // Older CLIs have no lifecycle receipts. Only advertise steering once this program acknowledges our prompt.
      ready = turn && id != null && id.equals(firstUuid) && "started".equals(state);
      if (ready) steering = true;
      CompletableFuture<Boolean> receipt = followups.get(id);
      if (receipt != null) {
        switch (state) {
          case "queued" -> receipt.complete(true);
          case "started" -> {
            receipt.complete(true);
            // A prompt that started after a previous result has a new response to wait for.
            deferredEnd = null;
            awaitingIdle = false;
          }
          case "completed", "refused", "discarded" -> {
            boolean completed = "completed".equals(state);
            lost = !receipt.complete(completed) && !completed;
            followups.remove(id);
          }
          case "cancelled" -> {
            lost = !receipt.completeExceptionally(new SessionException("Claude Code cancelled the message."));
            followups.remove(id);
          }
        }
      }
    }
    if (lost) sink.item(new RunItem.Notice("delivery-" + id, RunItem.Notice.Level.WARNING,
        "Claude Code " + state + " a follow-up message after accepting it. Check its response before sending it again."));
    if (ready) sink.steerable();
    finishDeferred();
  }

  private void result(JsonNode frame) {
    if (turn) frames.meter(frame, firstUuid);
    TurnEnd end = frames.result(frame, interrupted);
    synchronized (turns) {
      JsonNode answered = frame.path("user_message_uuids");
      for (JsonNode id : answered) acknowledgeResult(id.asString(""));
      acknowledgeResult(ClaudeTools.text(frame, "user_message_uuid"));
      deferredEnd = end;
      awaitingIdle = turn && worksInBackground(end);
    }
    finishDeferred();
  }

  private void acknowledgeResult(String id) {
    CompletableFuture<Boolean> receipt = followups.remove(id);
    if (receipt != null) receipt.complete(true);
  }

  private void finishDeferred() {
    TurnEnd end;
    synchronized (turns) {
      if (deferredEnd == null || !followups.isEmpty() || awaitingIdle) return;
      end = deferredEnd;
      deferredEnd = null;
      turn = false;
      interrupted = false;
    }
    sink.turnEnded(end);
  }

  /**
   * Whether Claude's turn ended on its own while its session runs on for work it waits for in the background, such as a
   * subagent: Claude goes on by itself when that work ends, so the run's turn goes on until Claude is idle, or until a
   * turn of Claude's ends with nothing left in the background. A reviewed branch action ends at its result: the turns
   * Claude takes after it are no part of it. Under {@link #turns}.
   */
  private boolean worksInBackground(TurnEnd end) {
    return "end_turn".equals(end.stopReason()) && !reviewedBranchTurn && backgroundWork && sessionState != null
        && !"idle".equals(sessionState);
  }

  private void ended(Program p) {
    Integer code = null;
    try {
      code = p.process.exited().get(5, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      p.process.stop();
    } catch (ExecutionException | TimeoutException e) {
      // Its output closed and it runs on: it is stopped before the run hears that it ended.
      p.process.stop();
    }
    if (p.replaced || program != p) {
      return;
    }
    controls.values().forEach(c -> c.completeExceptionally(new SessionException("Claude Code ended.")));
    List<String> unconfirmed = new ArrayList<>();
    synchronized (turns) {
      followups.forEach((id, receipt) -> {
        if (!receipt.completeExceptionally(new SessionException("Claude Code ended."))) unconfirmed.add(id);
      });
      followups.clear();
      deferredEnd = null;
      awaitingIdle = false;
    }
    for (String id : unconfirmed) {
      sink.item(new RunItem.Notice("delivery-" + id, RunItem.Notice.Level.WARNING,
          "Claude Code ended after accepting a follow-up message. Check its response before sending it again."));
    }
    asks.forEach((id, thread) -> {
      withdrawn.add(id);
      thread.interrupt();
    });
    if (!p.started) {
      return;
    }
    frames.closeOpen();
    if (turn) {
      turn = false;
      sink.turnEnded(closing ? new TurnEnd("cancelled", null, null) : new TurnEnd("error", "Claude Code ended "
          + "during the turn" + (code == null ? "." : " with exit code " + code + "."), null));
    }
    sink.exited(closing ? null : code, p.process.lastErrorLines());
  }

  /** The next line without its end, {@code null} at the end; a line over {@link #MAX_LINE} is left out. */
  private String line(Reader in, StringBuilder line) throws IOException {
    while (true) {
      line.setLength(0);
      boolean cut = false;
      int c;
      while ((c = in.read()) >= 0 && c != '\n') {
        if (line.length() < MAX_LINE) {
          line.append((char) c);
        } else {
          cut = true;
        }
      }
      if (!cut) {
        return c < 0 && line.isEmpty() ? null : line.toString();
      }
      sink.item(new RunItem.Notice("too-long-" + System.nanoTime(), RunItem.Notice.Level.WARNING,
          "Claude Code sent a message too large to show; GateRook left it out."));
      if (c < 0) {
        return null;
      }
    }
  }

  // ── Requests from Claude ─────────────────────────────────────────────────────────────────────────────────────

  private void request(String id, JsonNode request) {
    if (id == null) {
      return;
    }
    String subtype = ClaudeTools.text(request, "subtype");
    if (!"can_use_tool".equals(subtype)) {
      respond(id, null, "GateRook does not take " + subtype + " requests.");
      return;
    }
    Thread ask = Thread.ofVirtual().name("claude-ask-" + id).unstarted(() -> decide(id, request));
    asks.put(id, ask);
    ask.start();
  }

  /** Decides one {@code can_use_tool}; a request Claude withdrew meanwhile gets no answer. */
  private void decide(String id, JsonNode request) {
    JsonNode answer;
    try {
      String tool = ClaudeTools.text(request, "tool_name");
      JsonNode input = request.get("input") == null || !request.get("input").isObject() ? object()
          : request.get("input");
      String toolUse = ClaudeTools.text(request, "tool_use_id");
      String itemId = toolUse != null ? toolUse : "ask-" + id;
      answer = ClaudeTools.QUESTION.equals(tool) ? questions(itemId, input) : permission(itemId, tool, input,
          request);
    } catch (RuntimeException e) {
      answer = deny("GateRook could not decide this request.");
    } finally {
      asks.remove(id);
    }
    if (!withdrawn.remove(id)) {
      respond(id, answer, null);
    }
  }

  private JsonNode permission(String itemId, String tool, JsonNode input, JsonNode request) {
    List<String> paths = new ArrayList<>(ClaudeTools.paths(tool, input));
    String blocked = ClaudeTools.text(request, "blocked_path");
    if (blocked != null && !paths.contains(blocked)) {
      paths.add(blocked);
    }
    String title = ClaudeTools.text(request, "title");
    if (title == null) {
      title = ClaudeTools.text(request, "description");
    }
    String command = ClaudeTools.command(tool, input);
    if (reviewedBranchTurn && (!turn || interrupted || closing
        || "Monitor".equals(tool) || ClaudeTools.kind(tool) == RunItem.ToolKind.AGENT
        || input.path("run_in_background").asBoolean(false))) {
      return deny("Run the reviewed branch action in the foreground of the current turn.");
    }
    if ("Bash".equals(tool) || "PowerShell".equals(tool) || "Monitor".equals(tool) && input.has("command")) {
      if (command == null || command.isBlank()) return deny("The shell command was missing.");
      for (WorktreeGit git : worktreeGit) {
        if (command.equals(git.command())) {
          if (!"Bash".equals(tool) || input.path("run_in_background").asBoolean(false)) {
            return deny("Run the Git command in the foreground with Bash.");
          }
          PermissionAsk ask = new PermissionAsk(itemId, RunItem.ToolKind.EXECUTE, "Run Git in the task worktree",
              command, List.of(git.tree().toString()), OPTIONS);
          PermissionDecision decision = sink.gitPermission(git, ask);
          return decision != null && decision.allowed() ? allow(input)
              : deny(decision == null || decision.message() == null ? "Git permission was declined." : decision.message());
        }
      }
      if (worktreeGit.stream().anyMatch(git -> command.contains(git.command()))) {
        return deny("Run each Git command on its own.");
      }
    }
    PermissionAsk ask = new PermissionAsk(itemId, ClaudeTools.kind(tool),
        title == null ? ClaudeTools.title(tool, input) : title, command, paths,
        OPTIONS,
        paths.isEmpty() && ClaudeTools.wholeWorktree(tool, input), ClaudeTools.change(tool, input));
    PermissionDecision d = reviewedBranchTurn && ask.kind() == RunItem.ToolKind.EXECUTE ? sink.reviewedCommand(ask)
        : sink.permission(ask);
    return d != null && d.allowed() ? allow(input) : deny(d == null || d.message() == null
        ? "The person refused this." : d.message());
  }

  /** The person's answers to Claude's questions, keyed by question as {@code AskUserQuestion} takes them. */
  private JsonNode questions(String itemId, JsonNode input) {
    JsonNode questions = input.get("questions");
    if (questions == null || !questions.isArray() || questions.isEmpty()) {
      return deny("There was no question to ask.");
    }
    ObjectNode answers = object();
    int n = 0;
    for (JsonNode q : questions) {
      String text = ClaudeTools.text(q, "question");
      if (text == null) {
        return deny("A question had no text.");
      }
      List<String> choices = new ArrayList<>();
      List<String> descriptions = new ArrayList<>();
      JsonNode options = q.get("options");
      if (options != null && options.isArray()) {
        for (JsonNode o : options) {
          String label = ClaudeTools.text(o, "label");
          if (label != null) {
            choices.add(label);
            descriptions.add(Objects.requireNonNullElse(ClaudeTools.text(o, "description"), ""));
          }
        }
      }
      boolean multiple = q.get("multiSelect") != null && q.get("multiSelect").asBoolean(false);
      String answer = sink.question(new Question(itemId + ":q" + n, text, choices, multiple,
          ClaudeTools.text(q, "header"), descriptions, n + 1, questions.size()));
      n++;
      if (answer == null) {
        return deny("The person did not answer.");
      }
      // The page names the picks one per line; Claude Desktop sends them to Claude comma-separated.
      answers.put(text, multiple ? String.join(", ", answer.lines().map(String::strip).filter(s -> !s.isEmpty())
          .toList()) : answer);
    }
    ObjectNode updated = ((ObjectNode) input).deepCopy();
    updated.set("answers", answers);
    return allow(updated);
  }

  private void withdraw(String id) {
    if (id == null) {
      return;
    }
    Thread ask = asks.get(id);
    if (ask != null) {
      withdrawn.add(id);
      ask.interrupt();
    }
  }

  private static JsonNode allow(JsonNode input) {
    ObjectNode a = object().put("behavior", "allow");
    a.set("updatedInput", input);
    return a;
  }

  private static JsonNode deny(String message) {
    return object().put("behavior", "deny").put("message", message);
  }

  // ── Writing ──────────────────────────────────────────────────────────────────────────────────────────────────

  /** Read only the current session's summary, without counting individual tools through the API or
   * scanning other transcripts. A plan read can go to the provider, so throttle it even on long turns.
   * Unlike the required controls, neither request waits for a response on the reader thread. */
  private void refreshMeters(Program p, boolean context) {
    if (p != program || p.replaced || closing) return;
    try {
      if (context) {
        p.contextRequest = "gaterook-" + requests.incrementAndGet();
        send(p, controlFrame(p.contextRequest, object().put("subtype", "get_context_usage").put("detail", "summary")));
      }
      long now = System.nanoTime();
      if (p.planRequestedAt == 0 || now - p.planRequestedAt >= TimeUnit.MINUTES.toNanos(1)) {
        p.planRequestedAt = now;
        frames.requestingPlan();
        p.planRequest = "gaterook-" + requests.incrementAndGet();
        send(p, controlFrame(p.planRequest, object().put("subtype", "get_usage").put("skip_behaviors", true)));
      }
    } catch (SessionException ignored) {
      // A process may end after its result. Its ordinary stream readings still apply.
    }
  }

  private static ObjectNode controlFrame(String id, ObjectNode request) {
    ObjectNode frame = object().put("type", "control_request").put("request_id", id);
    frame.set("request", request);
    return frame;
  }

  /** Sends a control request and waits for Claude's answer. */
  private JsonNode control(ObjectNode request, Duration timeout) throws SessionException {
    String id = "gaterook-" + requests.incrementAndGet();
    CompletableFuture<JsonNode> reply = new CompletableFuture<>();
    controls.put(id, reply);
    try {
      send(controlFrame(id, request));
      return reply.get(timeout.toMillis(), TimeUnit.MILLISECONDS);
    } catch (TimeoutException e) {
      throw new SessionException("Claude Code did not answer in time.");
    } catch (ExecutionException e) {
      throw e.getCause() instanceof SessionException s ? s : new SessionException("Claude Code refused.", e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new SessionException("Interrupted.", e);
    } finally {
      controls.remove(id);
    }
  }

  private void respond(String id, JsonNode answer, String error) {
    ObjectNode response = object().put("subtype", error == null ? "success" : "error").put("request_id", id);
    if (error == null) {
      response.set("response", answer);
    } else {
      response.put("error", error);
    }
    ObjectNode frame = object().put("type", "control_response");
    frame.set("response", response);
    try {
      send(frame);
    } catch (SessionException e) {
      // The program is gone: nothing waits for the answer.
    }
  }

  private void send(JsonNode frame) throws SessionException {
    send(program, frame);
  }

  private void send(Program p, JsonNode frame) throws SessionException {
    if (p == null || !p.process.alive()) {
      throw new SessionException("Claude Code is not running.");
    }
    byte[] line = (json.writeValueAsString(frame) + "\n").getBytes(StandardCharsets.UTF_8);
    synchronized (writing) {
      try {
        OutputStream out = p.process.stdin();
        out.write(line);
        out.flush();
      } catch (IOException e) {
        throw new SessionException("Claude Code stopped reading: " + e.getMessage(), e);
      }
    }
  }

  private static ObjectNode object() {
    return JsonNodeFactory.instance.objectNode();
  }
}
