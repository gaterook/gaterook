package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.session.RunItem.Notice;
import com.gaterook.core.development.internal.session.SessionSink.PermissionDecision;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption;
import com.gaterook.plugin.protocol.GppJson;
import com.gaterook.plugin.protocol.JsonRpcPeer.Call;
import com.gaterook.plugin.protocol.JsonRpcPeer.Incoming;
import com.gaterook.plugin.protocol.JsonRpcPeer.PeerClosedException;
import com.gaterook.plugin.protocol.RpcException;
import java.io.IOException;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletionException;
import java.util.function.BooleanSupplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * A conversation over the Agent Client Protocol, version 1, with Cursor ({@code cursor-agent --disable-auto-update
 * acp}), GitHub Copilot ({@code copilot --acp}) or Antigravity ({@code agy acp --process-per-session}).
 *
 * <ul>
 *   <li>The client offers no file or terminal access: the agent uses its own tools, and asks
 *       ({@code session/request_permission}) where it would act; every {@code fs/*} or {@code terminal/*} request is
 *       refused.</li>
 *   <li>GateRook's endpoints go to the agent as HTTP MCP servers with the run's bearer token, when the agent takes
 *       them; it never starts a sign-in: an agent that isn't signed in is an error for the person to fix. Cursor, which
 *       takes up the sign-in of {@code cursor-agent login} only when asked ({@code authenticate} with
 *       {@code cursor_login}), is asked once after it answers -32000, as Orca does, and only when its own status
 *       command says the run's account is signed in: on an account without a sign-in, that request opens Cursor's
 *       sign-in page in the browser and is never answered.</li>
 *   <li>A resume uses {@code session/load} (whose replay of the conversation is dropped: the run holds it) or, for
 *       Antigravity, {@code session/resume}; an agent that can do neither starts a new conversation.</li>
 *   <li>Modes are chosen in {@link AcpChoices}; Cursor's extensions (questions, plans, to-dos, subagent tasks) become
 *       questions, items and notices.</li>
 * </ul>
 */
final class AcpSession extends JsonRpcAgentSession {

  static final int PROTOCOL_VERSION = 1;
  /** An image is sent inline up to this size: its base64 stays under the 20 MiB ACP agents take. */
  static final long MAX_INLINE_IMAGE = 15L * 1024 * 1024;
  /**
   * Slash commands never passed on: Copilot's make it approve actions itself, behind GateRook's broker (its ACP
   * server runs only the commands it lists, which leave them out today: this holds if that changes); Antigravity's
   * logout would sign out the account other runs share.
   */
  private static final Map<String, Set<String>> WITHHELD = Map.of(
      "copilot", Set.of("/allow-all", "/yolo", "/permissions", "/autopilot", "/goal"),
      "antigravity", Set.of("/logout"));
  /** Cursor's option that marks a permission request as a question in disguise. */
  private static final String QUESTION_SKIP = "__ask_question_skip__";
  /** How Antigravity's tool call ids start when its permission request is a question. */
  private static final String ANTIGRAVITY_QUESTION = "interaction_";
  /** The most of an agent's warning on a risky option that the person reads. */
  private static final int MAX_WARNING = 512;
  private static final int NOT_SIGNED_IN = -32000;
  /** Cursor's sign-in method: it takes up what {@code cursor-agent login} stored, or else starts a browser sign-in. */
  private static final String CURSOR_LOGIN = "cursor_login";

  private static final Logger log = LoggerFactory.getLogger(AcpSession.class);

  /** The tool calls that are subagents ({@code cursor/task}): their updates keep the subagent's kind and title. */
  private final Set<String> subagents = java.util.concurrent.ConcurrentHashMap.newKeySet();
  private final AcpUpdates updates = new AcpUpdates(item -> emit(
      item instanceof RunItem.ToolCall t && subagents.contains(t.itemId())
          ? new RunItem.ToolCall(t.itemId(), null, null, t.status(), t.command(), t.paths(), t.output(), t.parent())
          : item));
  private final Map<String, RunItem.Plan.Step> todos = new LinkedHashMap<>();
  private JsonNode capabilities = GppJson.object();
  private JsonNode authMethods = GppJson.MAPPER.createArrayNode();
  /** The last refused call was refused as not signed in. */
  private volatile boolean refusedSignIn;
  private volatile String sessionId;
  private volatile String effectiveModel;
  /** The configOptions for Cursor's currently selected model, refreshed after each native parameter change. */
  private volatile JsonNode cursorModelState = GppJson.object();
  private CursorModelVariant lastCursorVariant;
  private String explicitCursorEffort;
  private String initialCursorModel;
  private boolean cursorModelOverride;
  private volatile String effectiveEffort;
  private volatile AcpChoices choices = AcpChoices.read(null);
  private final Object settingsLock = new Object();
  private Settings pendingSettings;
  private boolean sessionOpened;
  private String configuredModel;
  private String configuredEffort;
  /** Drops the conversation an agent replays while {@code session/load} runs. */
  private volatile boolean loading;
  private volatile Double costUsd;
  private boolean quotaUpdated;
  /** Whether the agent's status command says the run's account is signed in; asked only before {@code authenticate}. */
  private final BooleanSupplier signedIn;

  AcpSession(Spec spec, SessionSink sink, AgentProcessLauncher launcher, BooleanSupplier signedIn) {
    super(spec, sink, launcher);
    this.signedIn = signedIn;
    this.pendingSettings = spec.settings();
  }

  // ── Opening ─────────────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public String open() throws SessionException {
    try {
      startProgram();
      ObjectNode init = GppJson.object().put("protocolVersion", PROTOCOL_VERSION);
      ObjectNode client = init.putObject("clientCapabilities");
      client.putObject("fs").put("readTextFile", false).put("writeTextFile", false);
      client.put("terminal", false);
      if ("cursor".equals(spec.agent().id())) client.putObject("_meta").put("parameterizedModelPicker", true);
      init.putObject("clientInfo").put("name", "gaterook").put("title", "GateRook").put("version", version());
      JsonNode answer = call("initialize", init, HANDSHAKE);
      int version = answer == null ? -1 : answer.path("protocolVersion").asInt(-1);
      if (version != PROTOCOL_VERSION) {
        throw new SessionException(name() + " speaks ACP version " + version + "; GateRook speaks version "
            + PROTOCOL_VERSION + ". Update " + name() + ", then start the run again.");
      }
      capabilities = answer.path("agentCapabilities").isObject() ? answer.get("agentCapabilities") : GppJson.object();
      authMethods = answer.path("authMethods");
      JsonNode opened = openConversation(mcpServers());
      choices = AcpChoices.read(opened);
      if (opened != null && "cursor".equals(spec.agent().id())) {
        cursorModelState = opened;
        initialCursorModel = currentCursorModel(opened);
      }
      effectiveModel = choices.model() != null ? choices.model().current()
          : opened == null ? null : text(opened.at("/models/currentModelId"));
      effectiveEffort = choices.effort() != null ? choices.effort().current() : null;
      log.info("Run {}: {} offers modes {} (now {}), model choice {}, thinking levels {}", spec.runId(), name(),
          choices.modes(), choices.mode(), choices.model() != null || !choices.models().isEmpty(),
          choices.effort() != null);
      if (choices.hasModes() && choices.asking() == null) {
        throw new SessionException(name() + " starts in mode “" + choices.mode() + "”, which acts without asking, "
            + "and offers no mode that asks. Change its default mode, then start the run again.");
      }
      synchronized (settingsLock) {
        Settings first = pendingSettings != null ? pendingSettings : spec.settings();
        configuredModel = first.model();
        configuredEffort = first.effort();
        setMode(first.mode());
        if (!setModel(first.model())) {
          notice(Notice.Level.WARNING, name() + " doesn't offer the model “" + first.model() + "”; it uses its own.");
        }
        if (!setEffort(first.effort())) {
          notice(Notice.Level.WARNING, name() + " doesn't offer the effort “" + first.effort()
              + "”; it uses its own.");
        }
        sessionOpened = true;
      }
      if (capabilities.path("quota").isObject()) {
        readQuota("quota/status", GppJson.object(), snapshot -> {
          if (!quotaUpdated) updates.quota(snapshot);
        });
      }
      return sessionId;
    } catch (SessionException e) {
      close();
      throw e;
    }
  }

  /** {@code session/new}, or the resume the agent supports for {@link Spec#resumeId}. */
  private JsonNode openConversation(ArrayNode servers) throws SessionException {
    String resume = spec.resumeId();
    ObjectNode params = GppJson.object().put("cwd", spec.worktree().toString());
    params.set("mcpServers", servers);
    if (resume != null) {
      boolean load = capabilities.path("loadSession").asBoolean(false);
      JsonNode resumeCapability = capabilities.at("/sessionCapabilities/resume");
      boolean canResume = !resumeCapability.isMissingNode() && !resumeCapability.isNull();
      // Antigravity replays the whole conversation on a load: it is resumed instead.
      boolean prefersResume = "antigravity".equals(spec.agent().id());
      params.put("sessionId", resume);
      if (load && !(prefersResume && canResume)) {
        loading = true;
        try {
          JsonNode loaded = signedInCall("session/load", params);
          sessionId = resume;
          return loaded;
        } finally {
          // After the replay already queued: it is dropped, what follows isn't.
          later(() -> loading = false);
        }
      }
      if (canResume) {
        JsonNode resumed = signedInCall("session/resume", params);
        sessionId = resume;
        return resumed;
      }
      params.remove("sessionId");
      notice(Notice.Level.WARNING, name() + " can't reopen its earlier conversation: this run starts a new "
          + "conversation in the same worktree.");
    }
    JsonNode created = signedInCall("session/new", params);
    String id = created == null ? null : text(created.get("sessionId"));
    if (id == null) {
      throw new SessionException(name() + " opened no conversation (its answer had no session id).");
    }
    sessionId = id;
    return created;
  }

  /**
   * Opens or reopens the conversation. Cursor answers -32000 until it is asked to take up its stored sign-in: when the
   * account's status command says it is signed in, it is asked once ({@code authenticate}) and the call is made again.
   * Any other agent, an account not known to be signed in, or a second refusal is the actionable error of
   * {@link #refusal}.
   */
  private JsonNode signedInCall(String method, ObjectNode params) throws SessionException {
    refusedSignIn = false;
    try {
      return call(method, params, SETUP);
    } catch (SessionException notSignedIn) {
      boolean offered = false;
      for (JsonNode m : authMethods) {
        offered |= CURSOR_LOGIN.equals(m.path("id").asString(""));
      }
      if (!refusedSignIn || !offered || !signedIn.getAsBoolean()) {
        throw notSignedIn;
      }
      try {
        call("authenticate", GppJson.object().put("methodId", CURSOR_LOGIN), SETUP);
      } catch (SessionException failed) {
        throw notSignedIn;
      }
      return call(method, params, SETUP);
    }
  }

  @Override
  public boolean supportsHttpMcp() {
    return capabilities.at("/mcpCapabilities/http").asBoolean(false);
  }

  /** Negotiate HTTP MCP before handing any of the run's bearer tokens to the agent. */
  private ArrayNode mcpServers() throws SessionException {
    ArrayNode servers = GppJson.MAPPER.createArrayNode();
    if (spec.endpoints().isEmpty()) {
      return servers;
    }
    if (!supportsHttpMcp()) {
      if ("antigravity".equals(spec.agent().id())) {
        throw new SessionException("Antigravity cannot connect to this run's MCP tools. Update Antigravity CLI "
            + "on the AI apps page, then reopen the run.");
      }
      // shortcut: no stdio bridge here (GateRook's own needs a client grant, not a run token); add one if an agent
      // without HTTP MCP becomes common.
      notice(Notice.Level.WARNING, name() + " can't reach MCP servers over HTTP, so this run has no GateRook "
          + "endpoints: " + String.join(", ", spec.endpoints().stream().map(Endpoint::name).toList()) + ".");
      return servers;
    }
    for (Endpoint e : spec.endpoints()) {
      ObjectNode s = servers.addObject().put("type", "http").put("name", e.name()).put("url", e.url());
      s.putArray("headers").addObject().put("name", "Authorization").put("value", "Bearer " + e.token());
    }
    return servers;
  }

  @Override
  protected String refusal(String method, RpcException e) {
    if (e.code() == NOT_SIGNED_IN) {
      refusedSignIn = true;
      return name() + " isn't signed in to this account. Sign in on the Agents page (" + spec.agent().loginCommand()
          + "), then start the run again.";
    }
    return super.refusal(method, e);
  }

  // ── Settings ────────────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public boolean configure(Settings settings) {
    if (settings == null || settings.mode() == null || isClosing()) {
      return false;
    }
    synchronized (settingsLock) {
      if (!sessionOpened) {
        pendingSettings = settings;
        return true;
      }
      if (!alive() || sessionId == null) {
        return false;
      }
      try {
        boolean ok = setMode(settings.mode());
        boolean effortChanging = !Objects.equals(settings.effort(), configuredEffort);
        if (!Objects.equals(settings.model(), configuredModel)) {
          boolean modelOk = setModel(settings.model(), !effortChanging);
          if (modelOk) configuredModel = settings.model();
          ok &= modelOk;
        }
        if (effortChanging) {
          boolean effortOk = setEffort(settings.effort());
          if (effortOk) configuredEffort = settings.effort();
          ok &= effortOk;
        }
        return ok;
      } catch (SessionException e) {
        log.info("Run {}: {} didn't take the new settings: {}", spec.runId(), name(), e.getMessage());
        return false;
      }
    }
  }

  /** Puts the agent in its mode for {@code runMode}; an agent without modes has nothing to set. */
  private boolean setMode(Mode runMode) throws SessionException {
    if (runMode == null) {
      return true;
    }
    String target = choices.asking();
    if (target == null || target.equals(choices.mode())) {
      return true;
    }
    selectMode(target);
    return true;
  }

  private void selectMode(String target) throws SessionException {
    if (choices.modeConfig() != null) {
      setOption(choices.modeConfig(), target);
    } else {
      call("session/set_mode", GppJson.object().put("sessionId", sessionId).put("modeId", target), SHORT);
    }
    choices.mode(target);
  }

  private static String currentCursorModel(JsonNode opened) {
    var choice = AcpChoices.read(opened).model();
    if (choice == null) return text(opened.at("/models/currentModelId"));
    if (choice.current() == null || CursorModelVariant.parse(choice.current()) != null) return choice.current();
    var values = new LinkedHashMap<String, String>();
    CursorModelVariant.options(opened).forEach((id, option) -> {
      if (option.current() != null && option.options().containsKey(option.current())) values.put(id, option.current());
    });
    return values.isEmpty() ? choice.current() : new CursorModelVariant(choice.current(), values).id();
  }

  private boolean setModel(String model) throws SessionException {
    return setModel(model, false);
  }

  private boolean setModel(String model, boolean keepExplicitEffort) throws SessionException {
    if (!"cursor".equals(spec.agent().id())) return selectModel(model, false);
    if (model == null && !cursorModelOverride) return true;
    if (!selectModel(model == null ? initialCursorModel : model, keepExplicitEffort)) return false;
    cursorModelOverride = model != null;
    if (!cursorModelOverride) lastCursorVariant = null;
    return true;
  }

  private boolean selectModel(String model, boolean keepExplicitEffort) throws SessionException {
    if (model == null) {
      return true;
    }
    AcpChoices.Select option = choices.model();
    if (option != null) {
      String value = option.offered(model);
      if (value == null) {
        CursorModelVariant variant = "cursor".equals(spec.agent().id()) ? CursorModelVariant.parse(model) : null;
        return variant != null && option.options().containsKey(variant.family())
            && setCursorVariant(variant, keepExplicitEffort);
      }
      if (!value.equals(effectiveModel)) {
        setOption(option.configId(), value);
      }
      effectiveModel = value;
      return true;
    }
    if (choices.models().contains(model)) {
      if (!model.equals(effectiveModel)) {
        call("session/set_model", GppJson.object().put("sessionId", sessionId).put("modelId", model), SHORT);
      }
      effectiveModel = model;
      return true;
    }
    return false;
  }

  private CursorModelVariant cursorSelectionFor(CursorModelVariant requested) {
    CursorModelVariant selected = CursorCliSelection.selected(spec.accountEnv());
    if (selected != null && requested.family().equals(selected.family())) return selected;
    return CursorCliSelection.probe(spec.accountEnv(), requested.id()).savedRequested();
  }

  private boolean setCursorVariant(CursorModelVariant requested, boolean keepExplicitEffort) throws SessionException {
    JsonNode state = cursorModelState;
    AcpChoices.Select current = AcpChoices.read(state).model();
    if (current == null) return false;
    boolean switchingModel = !requested.family().equals(current.current());
    JsonNode optionsForModel = state;
    if (switchingModel) {
      // Validate the entire saved variant before changing the account's selected model.
      JsonNode catalog = call(CursorModelVariant.LIST_MODELS, GppJson.object(), SHORT);
      optionsForModel = catalog.path("models").valueStream()
          .filter(entry -> requested.family().equals(text(entry.get("value")))).findFirst().orElse(null);
      if (optionsForModel == null) return false;
    }
    CursorModelVariant variant = requested.validated(CursorModelVariant.options(optionsForModel),
        () -> switchingModel ? requested : cursorSelectionFor(requested));
    if (variant == null) return false;

    var restore = new LinkedHashMap<String, String>();
    try {
      if (switchingModel) {
        state = setOption(current.configId(), variant.family());
        restore.put(current.configId(), current.current());
        current = AcpChoices.read(state).model();
        if (current == null || !variant.family().equals(current.current())) throw new SessionException("Cursor did not select the model.");
        variant = requested.validated(CursorModelVariant.options(state), () -> cursorSelectionFor(requested));
        if (variant == null) throw new SessionException("Cursor does not offer the requested model configuration.");
      }
      // A Fast toggle changes just that parameter. Keep any effort chosen independently after the original model.
      Map<String, String> previous = !switchingModel && lastCursorVariant != null
          && variant.family().equals(lastCursorVariant.family()) ? lastCursorVariant.parameters() : Map.of();
      AcpChoices.Select effortOption = keepExplicitEffort && explicitCursorEffort != null
          ? AcpChoices.read(state).effort() : null;
      String explicitEffortId = effortOption != null && effortOption.offered(explicitCursorEffort) != null
          ? effortOption.configId() : null;
      for (var parameter : variant.parameters().entrySet()) {
        String id = parameter.getKey();
        String value = parameter.getValue();
        if (id.equals(explicitEffortId)) continue;
        if (value.equals(previous.get(id))) continue;
        var option = CursorModelVariant.options(state).get(id);
        if (option == null || !option.options().containsKey(value)) throw new SessionException("Cursor no longer offers this model setting.");
        if (value.equals(option.current())) continue;
        state = setOption(id, value);
        restore.put(id, option.current());
        var applied = CursorModelVariant.options(state).get(id);
        if (applied == null || !value.equals(applied.current())) throw new SessionException("Cursor did not apply the model setting.");
      }
      if (switchingModel && explicitEffortId != null) {
        var currentEffort = AcpChoices.read(state).effort();
        String offeredEffort = currentEffort != null && explicitEffortId.equals(currentEffort.configId())
            ? currentEffort.offered(explicitCursorEffort) : null;
        if (offeredEffort != null && !offeredEffort.equals(currentEffort.current())) {
          state = setOption(explicitEffortId, offeredEffort);
          restore.put(explicitEffortId, currentEffort.current());
          var applied = CursorModelVariant.options(state).get(explicitEffortId);
          if (applied == null || !offeredEffort.equals(applied.current())) {
            throw new SessionException("Cursor did not apply the model setting.");
          }
        }
      }
    } catch (SessionException failed) {
      // Cursor persists each successful set immediately. Restore those changes if a later parameter is refused.
      for (var change : restore.reversed().entrySet()) {
        if (change.getValue() == null) continue;
        try {
          setOption(change.getKey(), change.getValue());
        } catch (SessionException couldNotRestore) {
          notice(Notice.Level.WARNING, "Cursor could not restore its previous model settings. Check the account's model selection.");
          break;
        }
      }
      throw failed;
    }
    lastCursorVariant = variant;
    effectiveModel = variant.family();
    return true;
  }

  private boolean setEffort(String effort) throws SessionException {
    boolean cursor = "cursor".equals(spec.agent().id());
    AcpChoices.Select option = cursor ? AcpChoices.read(cursorModelState).effort() : choices.effort();
    String target = effort;
    if (target == null && cursor && explicitCursorEffort != null && option != null) {
      CursorModelVariant baseline = lastCursorVariant != null ? lastCursorVariant : CursorModelVariant.parse(initialCursorModel);
      if (baseline != null) target = baseline.parameters().get(option.configId());
    }
    if (target == null) {
      explicitCursorEffort = null;
      return true;
    }
    String value = option == null ? null : option.offered(target);
    if (value == null) {
      return false;
    }
    if (!value.equals(cursor ? option.current() : effectiveEffort)) {
      setOption(option.configId(), value);
    }
    if (cursor) explicitCursorEffort = effort;
    effectiveEffort = value;
    return true;
  }

  private JsonNode setOption(String configId, String value) throws SessionException {
    JsonNode answer = call("session/set_config_option", GppJson.object().put("sessionId", sessionId).put("configId", configId)
        .put("value", value), SHORT);
    if ("cursor".equals(spec.agent().id()) && answer != null && answer.path("configOptions").isArray()) {
      cursorModelState = answer;
      AcpChoices now = AcpChoices.read(answer);
      effectiveEffort = now.effort() != null ? now.effort().current() : null;
      return answer;
    }
    return cursorModelState;
  }

  /** The agent says it entered {@code modeId}; one that acts without asking is left at once. */
  private void modeChanged(String modeId) {
    choices.mode(modeId);
    if (!AcpChoices.approving(modeId)) {
      notice(Notice.Level.INFO, name() + " switched to its mode “" + modeId + "”.");
      return;
    }
    String back = choices.asking();
    notice(Notice.Level.WARNING, name() + " switched to its mode “" + modeId + "”, which acts without asking. "
        + "GateRook switches it back" + (back == null ? "" : " to “" + back + "”")
        + ": permissions stay with GateRook (choose Bypass permissions for a run that shouldn't ask).");
    if (back != null) {
      Thread.ofVirtual().name("agent-mode-" + spec.runId()).start(() -> {
        try {
          selectMode(back);
        } catch (SessionException e) {
          log.warn("Run {}: {} kept an approving mode: {}", spec.runId(), name(), e.getMessage());
          notice(Notice.Level.ERROR, name() + " stays in a mode that acts without asking: stop the run.");
        }
      });
    }
  }

  // ── Turns ───────────────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public void prompt(Prompt prompt) throws SessionException {
    String first = prompt.text().strip().split("\\s+", 2)[0].toLowerCase(Locale.ROOT);
    if (WITHHELD.getOrDefault(spec.agent().id(), Set.of()).contains(first)) {
      throw new SessionException("GateRook doesn't pass " + first + " to " + name() + ": " + ("/logout".equals(first)
          ? "it would sign out the account other runs share." : "it would act without asking. Choose Bypass "
          + "permissions for the run instead."));
    }
    ObjectNode params = GppJson.object().put("sessionId", sessionId);
    params.set("prompt", blocks(prompt));
    Turn turn = beginTurn(prompt.reviewedBranchAction());
    Call<JsonNode> call;
    try {
      call = send("session/prompt", params);
    } catch (SessionException e) {
      dropTurn(turn);
      throw e;
    }
    if (call.future().isCompletedExceptionally()) {
      dropTurn(turn);
      throw new SessionException(call.future().exceptionNow() instanceof RpcException
          ? "The message and its attachments are larger than " + (MAX_FRAME_BYTES >> 20) + " MiB: attach fewer or "
              + "smaller files."
          : name() + " isn't running.");
    }
    String sampleId = UUID.randomUUID().toString();
    call.future().whenComplete((answer, error) -> answered(turn, sampleId, answer, error));
  }

  private ArrayNode blocks(Prompt prompt) throws SessionException {
    ArrayNode blocks = GppJson.MAPPER.createArrayNode();
    blocks.addObject().put("type", "text").put("text", prompt.text());
    boolean images = capabilities.at("/promptCapabilities/image").asBoolean(false);
    for (Attachment a : prompt.attachments()) {
      try {
        if (a.kind() == Attachment.Kind.IMAGE && images && a.mimeType() != null
            && Files.size(a.path()) <= MAX_INLINE_IMAGE) {
          blocks.addObject().put("type", "image").put("mimeType", a.mimeType())
              .put("data", Base64.getEncoder().encodeToString(Files.readAllBytes(a.path())));
          continue;
        }
      } catch (IOException e) {
        throw new SessionException("The attachment " + a.name() + " can't be read: " + e.getMessage(), e);
      }
      ObjectNode link = blocks.addObject().put("type", "resource_link").put("uri", a.path().toUri().toString())
          .put("name", a.name());
      if (a.mimeType() != null) {
        link.put("mimeType", a.mimeType());
      }
    }
    return blocks;
  }

  /** The answer to {@code session/prompt}: the turn's end. A program that went away ends it as it ends. */
  private void answered(Turn turn, String sampleId, JsonNode answer, Throwable error) {
    Throwable e = error instanceof CompletionException c && c.getCause() != null ? c.getCause() : error;
    if (e instanceof PeerClosedException) {
      return;
    }
    if (e instanceof CancellationException) {
      endTurn(turn, new SessionSink.TurnEnd("cancelled", null, null));
    } else if (e instanceof RpcException r) {
      endTurn(turn, new SessionSink.TurnEnd("error", refusal("the turn", r), null));
    } else if (e != null) {
      endTurn(turn, new SessionSink.TurnEnd("error", name() + " failed: " + e.getMessage(), null));
    } else {
      String reason = answer == null ? "" : answer.path("stopReason").asString("");
      JsonNode u = answer == null ? null : answer.get("usage");
      RunItem.Usage usage = u == null || !u.isObject() ? null : new RunItem.Usage("t" + turn.number + "-usage",
          SessionUsage.count(u, "inputTokens"), SessionUsage.count(u, "outputTokens"), costUsd, null);
      // Process preceding model/cost notifications first, and queue the normal turn completion independently.
      if (u != null && u.isObject()) later(() -> recordUsage(u, sampleId));
      endTurn(turn, switch (reason) {
        case "cancelled" -> new SessionSink.TurnEnd("cancelled", null, usage);
        case "max_tokens" -> new SessionSink.TurnEnd("max_tokens", null, usage);
        case "refusal" -> new SessionSink.TurnEnd("refusal", null, usage);
        case "max_turn_requests" -> new SessionSink.TurnEnd("error", name() + " stopped: it made the most "
            + "requests one turn may have.", usage);
        default -> new SessionSink.TurnEnd("end_turn", null, usage);
      });
    }
  }

  private void recordUsage(JsonNode u, String sampleId) {
    // Copilot v1 returns inclusive, session-cumulative counts. Antigravity reports per-turn uncached input.
    boolean copilot = "copilot".equals(spec.agent().id());
    var usage = SessionUsage.counts(SessionUsage.model(effectiveModel, spec.endpoints()),
        SessionUsage.count(u, "inputTokens"), SessionUsage.count(u, "cachedReadTokens"),
        SessionUsage.count(u, "cachedWriteTokens"), SessionUsage.count(u, "outputTokens"), null,
        "antigravity".equals(spec.agent().id()));
    if (usage == null) return;
    if (copilot) sink.cumulativeUsage(SessionUsage.key("acp-tokens", sessionId), usage,
        sessionId.equals(spec.resumeId()));
    else sink.usage(sampleId, usage);
  }

  @Override
  protected void beforeTurnEnd(Turn turn) {
    updates.closeText();
  }

  @Override
  public void cancel() {
    Turn turn = currentTurn();
    if (turn == null) {
      return;
    }
    turn.cancelled = true;
    withdrawAsks(key -> true);
    notifyAgent("session/cancel", GppJson.object().put("sessionId", sessionId));
  }

  // ── What the agent sends ────────────────────────────────────────────────────────────────────────────────────

  @Override
  protected void onNotification(String method, JsonNode params) {
    if ("quota/status_update".equals(method) && params != null) {
      if (updates.quota(params)) quotaUpdated = true;
      return;
    }
    if ("cursor/task".equals(method) && params != null) {
      // Cursor tells of a subagent without waiting for an answer.
      task(params);
      return;
    }
    if ("$/cancel_request".equals(method) && params != null) {
      // The agent withdrew a request: a permission or question waiting for it is answered as cancelled.
      String id = params.path("requestId").asString("");
      withdrawAsks(key -> String.valueOf(key).equals(id));
      return;
    }
    if (!"session/update".equals(method) || params == null) return;
    JsonNode update = params.path("update");
    String source = text(params.get("sessionId"));
    // The replay itself stays hidden, but it can carry the only context reading for the restored session.
    if (loading) {
      if (source != null && source.equals(spec.resumeId()) && "usage_update".equals(text(update.get("sessionUpdate")))) {
        context(update);
      }
      return;
    }
    if (sessionId == null || !sessionId.equals(source)) return;
    Turn turn = currentTurn();
    int number = turn == null ? 0 : turn.number;
    switch (update.path("sessionUpdate").asString("")) {
      case "current_mode_update" -> {
        String id = text(update.get("currentModeId"));
        if (id != null && !id.equals(choices.mode())) {
          modeChanged(id);
        }
      }
      case "config_option_update" -> {
        if ("cursor".equals(spec.agent().id())) cursorModelState = update;
        AcpChoices now = AcpChoices.read(update);
        if (now.model() != null) effectiveModel = now.model().current();
        if (now.effort() != null) effectiveEffort = now.effort().current();
        if (now.mode() != null && !now.mode().equals(choices.mode()) && choices.modeConfig() != null) {
          modeChanged(now.mode());
        }
      }
      case "usage_update" -> {
        context(update);
        JsonNode cost = update.get("cost");
        if (cost != null && "USD".equalsIgnoreCase(cost.path("currency").asString(""))) {
          costUsd = SessionUsage.amount(cost, "amount");
          if (costUsd != null) sink.cumulativeUsage(SessionUsage.key("acp-cost", sessionId),
              new RunItem.ModelUsage(SessionUsage.model(effectiveModel, spec.endpoints()), null, null, null, null,
                  costUsd), sessionId.equals(spec.resumeId()));
        }
      }
      default -> {
        if (!updates.apply(number, update)) {
          log.debug("Run {}: {} sent an update GateRook doesn't show: {}", spec.runId(), name(),
              update.path("sessionUpdate").asString(""));
        }
      }
    }
  }

  private void context(JsonNode update) {
    if (update.has("used") || update.has("size")) {
      emit(new RunItem.Context(SessionUsage.count(update, "used"), SessionUsage.count(update, "size")));
    }
  }

  @Override
  protected Object onRequest(String method, JsonNode params, Incoming call) throws RpcException {
    if (method.startsWith("fs/") || method.startsWith("terminal/")) {
      log.info("Run {}: refused {}'s {} request", spec.runId(), name(), method);
      throw new RpcException(-32601, "GateRook gives agents no file or terminal access over ACP: use your own tools");
    }
    JsonNode p = params == null ? GppJson.object() : params;
    return switch (method) {
      case "session/request_permission" -> permission(call.id(), p);
      case "cursor/ask_question" -> question(call.id(), p);
      case "cursor/create_plan" -> plan(p);
      case "cursor/update_todos" -> todos(p);
      case "cursor/task" -> task(p);
      case "cursor/generate_image" -> GppJson.object();
      default -> throw unknown(method);
    };
  }

  private JsonNode permission(Object requestId, JsonNode p) {
    if (!String.valueOf(sessionId).equals(p.path("sessionId").asString(""))) {
      return outcome("cancelled", null);
    }
    flushEvents();
    JsonNode toolCall = p.path("toolCall");
    List<PermissionOption> options = new ArrayList<>();
    boolean question = false;
    for (JsonNode o : p.path("options")) {
      String id = text(o.get("optionId"));
      question |= QUESTION_SKIP.equals(id);
      PermissionOption.Kind kind = switch (o.path("kind").asString("")) {
        case "allow_once" -> PermissionOption.Kind.ALLOW_ONCE;
        case "allow_always" -> PermissionOption.Kind.ALLOW_ALWAYS;
        case "reject_once" -> PermissionOption.Kind.REJECT_ONCE;
        case "reject_always" -> PermissionOption.Kind.REJECT_ALWAYS;
        default -> null;
      };
      if (id != null && kind != null) {
        options.add(new PermissionOption(id, o.path("name").asString(id) + warning(o), kind));
      }
    }
    String toolCallId = text(toolCall.get("toolCallId"));
    if (question) {
      return disguisedQuestion(requestId, toolCall, p.path("options"), QUESTION_SKIP);
    }
    if ("antigravity".equals(spec.agent().id()) && toolCallId != null
        && toolCallId.startsWith(ANTIGRAVITY_QUESTION)) {
      return disguisedQuestion(requestId, toolCall, p.path("options"), null);
    }
    if (options.isEmpty()) {
      return outcome("cancelled", null);
    }
    AcpUpdates.Tool known = updates.tool(toolCallId);
    RunItem.ToolKind kind = toolCall.has("kind") ? AcpUpdates.kind(toolCall.path("kind").asString(""))
        : known != null && known.kind() != null ? known.kind() : RunItem.ToolKind.OTHER;
    String title = text(toolCall.get("title"));
    String command = AcpUpdates.command(toolCall.get("rawInput"));
    List<String> paths = AcpUpdates.paths(toolCall);
    if (known != null) {
      title = title != null ? title : known.title();
      command = command != null ? command : known.command();
      paths = !paths.isEmpty() || known.paths() == null ? paths : known.paths();
    }
    if (kind == RunItem.ToolKind.EXECUTE && (command == null || command.isBlank())) {
      return outcome("cancelled", null);
    }
    SessionSink.PermissionAsk ask = new SessionSink.PermissionAsk(toolCallId != null ? toolCallId
        : "ask-" + requestId, kind, title, command, paths, options);
    PermissionDecision d = askPermission(requestId, ask);
    return outcome(chosen(d, options));
  }

  /** Antigravity's warning on a risky option ("Allow always"), for its label; empty without one. */
  private static String warning(JsonNode option) {
    JsonNode w = option.at("/_meta/agy.security.warning");
    String said = text(w.get("message")) != null ? text(w.get("message")) : text(w.get("title"));
    return said == null ? "" : " (" + (said.length() > MAX_WARNING ? said.substring(0, MAX_WARNING) + "…" : said)
        + ")";
  }

  /** The option to answer with, or {@code null} for "cancelled": an option the agent didn't offer is never sent. */
  static String chosen(PermissionDecision d, List<PermissionOption> options) {
    if (d == null) {
      return null;
    }
    for (PermissionOption o : options) {
      boolean allows = o.kind() == PermissionOption.Kind.ALLOW_ONCE || o.kind() == PermissionOption.Kind.ALLOW_ALWAYS;
      if (o.id().equals(d.optionId()) && allows == d.allowed()) {
        return o.id();
      }
    }
    if (!d.allowed()) {
      return options.stream().filter(o -> o.kind() == PermissionOption.Kind.REJECT_ONCE).map(PermissionOption::id)
          .findFirst().orElse(null);
    }
    return null;
  }

  private static ObjectNode outcome(String optionId) {
    return optionId == null ? outcome("cancelled", null) : outcome("selected", optionId);
  }

  private static ObjectNode outcome(String outcome, String optionId) {
    ObjectNode answer = GppJson.object();
    ObjectNode o = answer.putObject("outcome").put("outcome", outcome);
    if (optionId != null) {
      o.put("optionId", optionId);
    }
    return answer;
  }

  /** {@code cursor/ask_question}: each question to the person in turn; their choices go back by option id. */
  private JsonNode question(Object requestId, JsonNode p) throws RpcException {
    String title = text(p.get("title"));
    ArrayNode answers = GppJson.MAPPER.createArrayNode();
    for (JsonNode q : p.path("questions")) {
      String qid = text(q.get("id"));
      String prompt = text(q.get("prompt"));
      if (qid == null || prompt == null) {
        throw new RpcException(-32602, "Invalid agent question request");
      }
      Map<String, String> byLabel = new LinkedHashMap<>();
      for (JsonNode o : q.path("options")) {
        String id = text(o.get("id"));
        if (id != null) {
          byLabel.put(o.path("label").asString(id), id);
        }
      }
      boolean multiple = q.path("allowMultiple").asBoolean(false);
      SessionSink.Question asked = new SessionSink.Question("question-" + requestId + "-" + qid,
          title == null ? prompt : title + "\n" + prompt, List.copyOf(byLabel.keySet()), multiple);
      String said = askQuestion(requestId, asked);
      if (said == null) {
        return outcome("cancelled", null);
      }
      List<String> picked = new ArrayList<>();
      for (String part : multiple ? said.split("\n") : new String[] {said}) {
        String id = byLabel.get(part.strip());
        if (id != null) {
          picked.add(id);
        }
      }
      if (picked.isEmpty()) {
        ObjectNode skipped = outcome("skipped", null);
        ((ObjectNode) skipped.get("outcome")).put("reason", "The person answered in their own words: " + said);
        return skipped;
      }
      ObjectNode a = answers.addObject().put("questionId", qid);
      picked.forEach(a.putArray("selectedOptionIds")::add);
    }
    ObjectNode answered = outcome("answered", null);
    ((ObjectNode) answered.get("outcome")).set("answers", answers);
    return answered;
  }

  /**
   * A question sent as a permission request (Cursor's with a "skip" option, Antigravity's by its tool call id): the
   * person picks an option by its name; never the broker, which may allow everything. An answer in other words
   * selects {@code skip}, or cancels where there is none.
   */
  private JsonNode disguisedQuestion(Object requestId, JsonNode toolCall, JsonNode offered, String skip) {
    String text = null;
    for (JsonNode c : toolCall.path("content")) {
      if (text == null && "text".equals(c.at("/content/type").asString(""))) {
        text = text(c.at("/content/text"));
      }
    }
    Map<String, String> byName = new LinkedHashMap<>();
    for (JsonNode o : offered) {
      String id = text(o.get("optionId"));
      if (id != null) {
        byName.put(o.path("name").asString(id), id);
      }
    }
    String question = text != null ? text : text(toolCall.get("title")) != null ? text(toolCall.get("title"))
        : name() + " has a question";
    SessionSink.Question asked = new SessionSink.Question("question-" + requestId, question,
        List.copyOf(byName.keySet()), false);
    String said = askQuestion(requestId, asked);
    if (said == null) {
      return outcome("cancelled", null);
    }
    String chosen = byName.getOrDefault(said.strip(), skip);
    return chosen == null ? outcome("cancelled", null) : outcome("selected", chosen);
  }

  /** {@code cursor/create_plan}: the plan is shown as the agent's text and accepted. */
  private JsonNode plan(JsonNode p) {
    String plan = text(p.get("plan")) != null ? text(p.get("plan")) : text(p.get("overview"));
    Turn turn = currentTurn();
    emit(new RunItem.AgentText("t" + (turn == null ? 0 : turn.number) + "-plan-text-" + System.nanoTime(),
        plan != null ? plan : name() + " finished planning without writing a plan.", true));
    if (p.path("todos").isArray()) {
      todos(p);
    }
    // Accepting saves Cursor's plan and ends its turn; building waits for the person's next message.
    return outcome("accepted", null);
  }

  /** {@code cursor/update_todos}: the to-do list as the run's plan; {@code merge} updates it by id. */
  private JsonNode todos(JsonNode p) {
    List<RunItem.Plan.Step> steps;
    synchronized (todos) {
      if (!p.path("merge").asBoolean(false)) {
        todos.clear();
      }
      for (JsonNode t : p.path("todos")) {
        String content = text(t.get("content")) != null ? text(t.get("content")) : text(t.get("text"));
        String id = text(t.get("id")) != null ? text(t.get("id")) : content;
        RunItem.Plan.Step was = id == null ? null : todos.get(id);
        if (id == null || (content == null && was == null)) {
          continue;
        }
        todos.put(id, new RunItem.Plan.Step(content != null ? content : was.text(),
            t.has("status") ? AcpUpdates.status(t.path("status").asString("")) : was != null ? was.status()
                : "pending"));
      }
      steps = List.copyOf(todos.values());
    }
    Turn turn = currentTurn();
    emit(new RunItem.Plan("t" + (turn == null ? 0 : turn.number) + "-plan", steps));
    return GppJson.object();
  }

  /**
   * {@code cursor/task}: a subagent the agent started, shown as the subagent's call when Cursor names its tool call,
   * else as a notice. Its own steps don't come over ACP; with {@code durationMs} it has finished.
   */
  private JsonNode task(JsonNode p) {
    String what = text(p.get("description")) != null ? text(p.get("description"))
        : text(p.get("title")) != null ? text(p.get("title")) : text(p.get("prompt"));
    String id = text(p.get("toolCallId"));
    if (id == null) {
      notice(Notice.Level.INFO, name() + " runs a subagent" + (what == null ? "." : ": " + what));
      return GppJson.object();
    }
    subagents.add(id);
    RunItem.ToolStatus status = p.hasNonNull("durationMs") ? RunItem.ToolStatus.COMPLETED
        : updates.tool(id) != null ? null : RunItem.ToolStatus.IN_PROGRESS;
    String title = what == null ? "A task" : what.strip().lines().findFirst().orElse("A task");
    emit(new RunItem.ToolCall(id, RunItem.ToolKind.AGENT, title.length() > 120 ? title.substring(0, 120) + "…" : title,
        status, null, null, null));
    return GppJson.object();
  }

  private static String version() {
    String v = AcpSession.class.getPackage().getImplementationVersion();
    return v == null ? "dev" : v;
  }
}
