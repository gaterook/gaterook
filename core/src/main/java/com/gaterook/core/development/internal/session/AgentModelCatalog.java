package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.DevelopmentAgents.ModelList;
import com.gaterook.core.development.DevelopmentAgents.ModelOption;
import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.agents.AgentSpec;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.PipedProcess;
import com.gaterook.core.platform.Masker;
import com.gaterook.plugin.protocol.FrameReader;
import com.gaterook.plugin.protocol.GppJson;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.BooleanSupplier;
import java.util.function.UnaryOperator;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.util.FileSystemUtils;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** Reads model metadata from the account's CLI in a fresh working directory. No issue, prompt, tool, or run grant. */
public final class AgentModelCatalog {
  public static final Duration TIMEOUT = Duration.ofSeconds(12);
  private static final int MAX_MODELS = 512;
  private static final int MAX_BYTES = 1 << 20;
  private static final List<String> CLAUDE_ARGS = List.of("-p", "--safe-mode", "--setting-sources", "user",
      "--strict-mcp-config", "--tools", "", "--no-session-persistence", "--input-format", "stream-json",
      "--output-format", "stream-json", "--verbose");
  /** A model id, optionally followed by the parameters Cursor's ACP session puts in its values. */
  private static final Pattern MODEL = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._:/\\[\\]-]{0,127}"
      + "(?:\\[(?:[A-Za-z0-9_.-]{1,32}=[A-Za-z0-9_.-]{1,32}(?:,[A-Za-z0-9_.-]{1,32}=[A-Za-z0-9_.-]{1,32}){0,15})?\\])?");
  /** Cursor's ACP values name a model and its variant: {@code grok-4.7[context=256k,reasoning_effort=high,fast=true]}. */
  private static final Pattern ACP_VARIANT = Pattern.compile("([^\\[]+)\\[([^\\]]*=[^\\]]*)\\]");
  /** Cursor asks to take up its stored sign-in with this ACP error. */
  private static final int NOT_SIGNED_IN = -32000;
  private static final String CURSOR_LOGIN = "cursor_login";

  private static final Pattern CLAUDE_FAMILY_LABEL = Pattern.compile("(Fable|Opus|Sonnet|Haiku)(?: \\(1M context\\))?");
  private static final Pattern CLAUDE_RELEASE_ID = Pattern.compile(
      "claude-([a-z]+)-([0-9]{1,2}(?:[-.][0-9]{1,2}){0,2})(?:-[0-9]{8})?(?:\\[1m\\])?\\z");
  private static final Pattern CLAUDE_DESCRIPTION_RELEASE = Pattern.compile(
      "([A-Za-z]+) ([0-9]{1,2}(?:\\.[0-9]{1,2}){0,2})(?= |\\z)");

  private final AgentProcessLauncher launcher;
  private final Path tmp;
  private final Masker masker;
  private final Duration timeout;
  private final Semaphore slots = new Semaphore(3);

  public AgentModelCatalog(AgentProcessLauncher launcher, Path tmp, Masker masker, Duration timeout) {
    this.launcher = launcher;
    this.tmp = tmp;
    this.masker = masker;
    this.timeout = timeout;
  }

  public static boolean validModel(String id) {
    return id != null && MODEL.matcher(id).matches();
  }

  /**
   * Lists the models the account can choose. Cursor's are those its ACP session offers, as for every ACP agent: a run
   * can set only an offered value, and {@code cursor-agent models} lists names the session doesn't accept.
   * {@code signedIn} is asked only when Cursor answers that it hasn't taken up its stored sign-in.
   */
  public ModelList list(AgentSpec agent, Launch launch, BooleanSupplier signedIn, UnaryOperator<ModelList> preferences) {
    if (!slots.tryAcquire()) {
      return new ModelList(List.of(), "Other model lists are loading. Try again in a moment.");
    }
    Path cwd = null;
    try {
      cwd = Files.createTempDirectory(tmp, "agent-models-");
      List<String> argv = "claude-code".equals(agent.id()) ? CLAUDE_ARGS : launch.args();
      PipedProcess process = launcher.startPiped(launch.program(), argv, cwd, launch.env());
      Path folder = cwd;
      BooleanSupplier login = "cursor".equals(agent.id()) ? signedIn : null;
      FutureTask<List<ModelOption>> query = new FutureTask<>(() ->
          read(agent.protocol(), folder, process.stdout(), process.stdin(), masker, login));
      List<ModelOption> models;
      try {
        Thread.ofVirtual().name("agent-models").start(query);
        models = query.get(timeout.toMillis(), TimeUnit.MILLISECONDS);
      } finally {
        process.stop();
        query.cancel(true);
      }
      return models.isEmpty() ? new ModelList(models, agent.name() + " did not list any models for this account.")
          : preferences.apply(new ModelList(models, null));
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return unavailable(agent);
    } catch (IOException | ExecutionException | TimeoutException e) {
      return unavailable(agent);
    } finally {
      try {
        if (cwd != null) FileSystemUtils.deleteRecursively(cwd);
      } catch (IOException ignored) {
        // A temporary working directory; cleanup must not change the discovered list.
      }
      slots.release();
    }
  }

  private static ModelList unavailable(AgentSpec agent) {
    return new ModelList(List.of(), agent.name() + " could not list models. Check its sign-in or use its default.");
  }

  static List<ModelOption> read(String protocol, Path cwd, InputStream in, OutputStream out, Masker masker)
      throws IOException {
    return read(protocol, cwd, in, out, masker, null);
  }

  /** {@code signedIn}, when given, lets an ACP agent that answers -32000 take up its stored sign-in once. */
  static List<ModelOption> read(String protocol, Path cwd, InputStream in, OutputStream out, Masker masker,
      BooleanSupplier signedIn) throws IOException {
    Exchange exchange = new Exchange(in, out);
    var models = new LinkedHashMap<String, ModelOption>();
    switch (protocol) {
      case "claude-stream" -> {
        ObjectNode init = GppJson.object().put("type", "control_request").put("request_id", "models");
        init.putObject("request").put("subtype", "initialize");
        exchange.send(init);
        JsonNode frame = exchange.response("models", true);
        for (JsonNode model : frame.path("models")) {
          String value = model.path("value").asString("");
          if (!"default".equals(value)) {
            // The CLI exposes the current model families as aliases alongside individual model versions.
            boolean alias = List.of("opus", "sonnet", "haiku").contains(value);
            add(models, value, claudeLabel(model, value), alias, masker);
          }
        }
      }
      case "codex-app-server" -> {
        ObjectNode init = GppJson.object();
        init.putObject("clientInfo").put("name", "gaterook").put("version", "1");
        exchange.call(1, "initialize", init);
        exchange.send(GppJson.object().put("jsonrpc", "2.0").put("method", "initialized"));
        String cursor = null;
        for (int id = 2; id <= 9; id++) {
          ObjectNode params = GppJson.object().put("limit", 100).put("includeHidden", false);
          if (cursor != null) params.put("cursor", cursor);
          JsonNode page = exchange.call(id, "model/list", params);
          for (JsonNode model : page.path("data")) {
            if (!model.path("hidden").asBoolean(false)) {
              add(models, model.path("model").asString(""), model.path("displayName").asString(""),
                  model.path("isDefault").asBoolean(false), masker);
            }
          }
          cursor = page.path("nextCursor").asString(null);
          if (cursor == null || cursor.isBlank() || models.size() >= MAX_MODELS) break;
          if (cursor.length() > 4096 || id == 9) throw new IOException("Model catalog exceeds the listing limit");
        }
      }
      case "acp" -> {
        ObjectNode init = GppJson.object().put("protocolVersion", 1);
        ObjectNode capabilities = init.putObject("clientCapabilities").put("terminal", false);
        capabilities.putObject("fs").put("readTextFile", false).put("writeTextFile", false);
        JsonNode initialized = exchange.call(1, "initialize", init);
        if (initialized.path("protocolVersion").asInt(0) != 1) {
          throw new IOException("Unsupported ACP version");
        }
        ObjectNode create = GppJson.object().put("cwd", cwd.toString());
        create.putArray("mcpServers");
        JsonNode session;
        try {
          session = exchange.call(2, "session/new", create);
        } catch (RefusedException e) {
          // Cursor's stored sign-in: asked for only when its status says the account is signed in. Otherwise the
          // request opens a sign-in page and is never answered.
          boolean offered = initialized.path("authMethods").valueStream()
              .anyMatch(m -> CURSOR_LOGIN.equals(m.path("id").asString("")));
          if (e.code != NOT_SIGNED_IN || !offered || signedIn == null || !signedIn.getAsBoolean()) throw e;
          exchange.call(3, "authenticate", GppJson.object().put("methodId", CURSOR_LOGIN));
          session = exchange.call(4, "session/new", create);
        }
        AcpChoices choices = AcpChoices.read(session);
        if (choices.model() != null) {
          choices.model().options().forEach((value, label) ->
              add(models, value, acpLabel(value, label), value.equals(choices.model().current()), masker));
        }
        for (JsonNode model : session.at("/models/availableModels")) {
          String value = model.path("modelId").asString("");
          add(models, value, acpLabel(value, model.path("name").asString("")),
              value.equals(session.at("/models/currentModelId").asString("")), masker);
        }
      }
      default -> throw new IOException("Unsupported protocol");
    }
    return options(models);
  }

  /**
   * Cursor's ACP session names each variant only by its model ({@code grok-4.7}); its value says which variant it is.
   * The label adds what the parameters say: {@code grok-4.7 (256k, high, fast)}.
   */
  static String acpLabel(String value, String label) {
    Matcher variant = ACP_VARIANT.matcher(value);
    if (!variant.matches() || !label.equals(variant.group(1))) return label;
    List<String> details = new ArrayList<>();
    for (String parameter : variant.group(2).split(",")) {
      int equals = parameter.indexOf('=');
      String key = parameter.substring(0, equals);
      String setting = parameter.substring(equals + 1);
      if ("true".equals(setting)) details.add(key);
      else if (!"false".equals(setting) && !setting.isEmpty()) details.add(setting);
    }
    return details.isEmpty() ? label : label + " (" + String.join(", ", details) + ")";
  }

  private static String claudeLabel(JsonNode model, String value) {
    String label = model.path("displayName").asString("");
    Matcher familyLabel = CLAUDE_FAMILY_LABEL.matcher(label);
    if (!familyLabel.matches()) return label;

    String family = familyLabel.group(1);
    String resolved = model.path("resolvedModel").asString("");
    Matcher release;
    if (resolved.isEmpty() && (value.equalsIgnoreCase(family) || value.equalsIgnoreCase(family + "[1m]"))) {
      // Older CLIs put the release at the start of the description. Keep the remaining provider text private.
      release = CLAUDE_DESCRIPTION_RELEASE.matcher(model.path("description").asString(""));
    } else {
      release = CLAUDE_RELEASE_ID.matcher(resolved.isEmpty() ? value : resolved);
    }
    if (!release.lookingAt() || !family.equalsIgnoreCase(release.group(1))) return label;
    return family + " " + release.group(2).replace('-', '.') + label.substring(family.length());
  }

  /** A model available for isolated inference on a standard Codex account. */
  public record ClassificationModel(String id, Path accountHome, boolean acceptsImages) {}

  public static ClassificationModel classificationModel(InputStream in, OutputStream out) throws IOException {
    return textModel(in, out, null, true);
  }

  /** Resolves only the specified model, or the account's configured default when the run uses Default. */
  public static ClassificationModel compressionModel(InputStream in, OutputStream out, String selected) throws IOException {
    return textModel(in, out, selected, false);
  }

  private static ClassificationModel textModel(InputStream in, OutputStream out, String selected, boolean lightweight)
      throws IOException {
    Exchange exchange = new Exchange(in, out);
    ObjectNode init = GppJson.object();
    init.putObject("clientInfo").put("name", "gaterook").put("version", "1");
    init.putObject("capabilities").put("experimentalApi", true);
    JsonNode ready = exchange.call(1, "initialize", init);
    String home = ready.path("codexHome").asString("");
    if (home.isEmpty() || !Path.of(home).isAbsolute()) return null;
    exchange.send(GppJson.object().put("jsonrpc", "2.0").put("method", "initialized"));
    JsonNode providers = exchange.call(2, "modelProvider/list", GppJson.object());
    if (!"openai".equals(providers.path("defaultProviderId").asString(""))) return null;
    boolean standard = false;
    for (JsonNode provider : providers.path("data")) {
      if ("openai".equals(provider.path("id").asString(""))
          && "openai".equals(provider.at("/settings/type").asString("")) && provider.path("baseUrl").isNull()) {
        standard = true;
      }
    }
    if (!standard) return null;
    // Ignoring custom login settings could select a different account, organization or ChatGPT service. Only the
    // origin map and the configured default model are used. No credentials or file contents reach the caller.
    JsonNode settings = exchange.call(3, "config/read", GppJson.object().put("includeLayers", false));
    JsonNode origins = settings.path("origins");
    if (!origins.isObject() || List.of("chatgpt_base_url", "cli_auth_credentials_store", "forced_login_method",
        "forced_chatgpt_workspace_id").stream().anyMatch(origins::has)) return null;
    JsonNode models = exchange.call(4, "model/list", GppJson.object().put("limit", 100).put("includeHidden", false));
    String requested = selected == null ? settings.at("/config/model").asString(null) : selected;
    for (JsonNode entry : models.path("data")) {
      String model = entry.path("model").asString("");
      if (entry.path("hidden").asBoolean(false) || !validModel(model)) continue;
      boolean matches = lightweight ? model.matches("gpt-[A-Za-z0-9.-]+-(luna|mini|nano|spark)(-[0-9-]+)?")
          : requested == null ? entry.path("isDefault").asBoolean(false) : model.equals(requested);
      if (matches) {
        // Codex model/list defaults omitted inputModalities to text and image.
        JsonNode modalities = entry.path("inputModalities");
        boolean images = modalities.isMissingNode() || modalities.isArray()
            && modalities.valueStream().anyMatch(m -> "image".equals(m.asString("")));
        return new ClassificationModel(model, Path.of(home), images);
      }
    }
    return null;
  }

  private static List<ModelOption> options(LinkedHashMap<String, ModelOption> models) {
    if (models.values().stream().anyMatch(model -> Boolean.TRUE.equals(model.favorite()))) {
      return List.copyOf(models.values());
    }
    return models.values().stream().map(model -> new ModelOption(model.id(), model.label(), null)).toList();
  }

  private static void add(LinkedHashMap<String, ModelOption> models, String value, String label, boolean primary,
      Masker masker) {
    if (!validModel(value) || masker.looksLikeSecret(value).isPresent()) return;
    ModelOption previous = models.get(value);
    if (previous == null && models.size() >= MAX_MODELS) return;
    String name = label.isBlank() || label.length() > 128 || label.codePoints().anyMatch(c ->
        Character.isISOControl(c) || Character.getType(c) == Character.FORMAT) || !masker.log(label).equals(label)
        ? value : label;
    if (name.equals(value) && previous != null) name = previous.label();
    boolean favorite = primary || previous != null && Boolean.TRUE.equals(previous.favorite());
    models.put(value, new ModelOption(value, name, favorite));
  }

  /** The agent answered a request with an error; only its code is kept, never its message. */
  private static final class RefusedException extends IOException {
    private final int code;

    RefusedException(int code) {
      super("The agent refused the model catalog request (" + code + ")");
      this.code = code;
    }
  }

  /** Only replies to our known metadata requests count. A request for a client action aborts the probe. */
  private static final class Exchange {
    private final FrameReader reader;
    private final OutputStream out;
    private int count;
    private int bytes;

    Exchange(InputStream in, OutputStream out) {
      this.reader = new FrameReader(in, MAX_BYTES);
      this.out = out;
    }

    void send(ObjectNode frame) throws IOException {
      out.write(GppJson.MAPPER.writeValueAsBytes(frame));
      out.write('\n');
      out.flush();
    }

    JsonNode call(int id, String method, ObjectNode params) throws IOException {
      ObjectNode frame = GppJson.object().put("jsonrpc", "2.0").put("id", id).put("method", method);
      frame.set("params", params);
      send(frame);
      return response(Integer.toString(id), false);
    }

    JsonNode response(String id, boolean claude) throws IOException {
      while (++count <= 64) {
        int length = reader.next();
        if (length < 0 || (bytes += length) > MAX_BYTES) break;
        JsonNode frame;
        try {
          frame = GppJson.MAPPER.readTree(reader.buffer(), 0, length);
        } finally {
          reader.wipe(length);
        }
        if (claude) {
          if ("control_request".equals(frame.path("type").asString(""))) break;
          JsonNode reply = frame.path("response");
          if ("control_response".equals(frame.path("type").asString(""))
              && id.equals(reply.path("request_id").asString(""))) {
            if (!"success".equals(reply.path("subtype").asString(""))) break;
            return reply.path("response");
          }
        } else if (frame.has("id")) {
          if (frame.has("method") || !id.equals(frame.path("id").asString(""))) break;
          if (frame.path("error").isObject()) throw new RefusedException(frame.at("/error/code").asInt(0));
          if (!frame.has("result")) break;
          return frame.path("result");
        }
      }
      throw new IOException("No matching model catalog response");
    }
  }
}
