package com.gaterook.core.teams.internal;

import com.gaterook.connector.api.ActionPreview;
import com.gaterook.connector.api.Classification;
import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.Connector;
import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.connector.api.ExecContext;
import com.gaterook.connector.api.HealthResult;
import com.gaterook.connector.api.PolicyView;
import com.gaterook.connector.api.SecretResolver;
import com.gaterook.connector.api.TestResult;
import com.gaterook.connector.api.ToolCall;
import com.gaterook.connector.api.ToolDefinition;
import com.gaterook.connector.api.ToolDefinition.Annotations;
import com.gaterook.connector.api.ToolDefinition.Egress;
import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.connector.api.ToolDefinition.Nature;
import com.gaterook.connector.api.ToolDefinition.ResultShape;
import com.gaterook.connector.api.ToolDefinition.Risk;
import com.gaterook.connector.api.ToolResult;
import com.gaterook.core.connectors.PeerEndpoints;
import com.gaterook.core.platform.CoreBuild;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.function.Function;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * The connector of one peer endpoint connection (docs/teams.md §7): the tools of a teammate's share as the host's
 * signed catalog lists them, each call forwarded to the host over the grant's peer session. It holds no secret and
 * classifies nothing by itself: a tool is a read when the host's catalog marks it read-only, and everything else
 * counts as a change, which the host's rules decide unless the host left that tool's approval to this computer.
 *
 * <p>A host's tool takes the host's connection in {@code connection}; here that argument is called
 * {@code host_connection}, since an endpoint's own {@code connection} names one of this computer's.
 */
final class PeerEndpointConnector implements Connector, PeerEndpoints.SessionSetup {

  /** The argument under which a host tool's {@code connection} is published here. */
  static final String HOST_CONNECTION = "host_connection";
  private static final int MAX_TITLE = 120;
  private static final int MAX_DESCRIPTION = 8_000;
  /** How long a call waits for the host to open access of an "ask before each use" share. */
  /**
   * How long a call waits for the host to open access: less than the call's own time, so that the agent is told it
   * waits for the host, not that nobody answered.
   */
  private static final Duration WINDOW_WAIT = Duration.ofSeconds(20);
  /** What a call keeps of its own time for saying why it stopped waiting. */
  private static final Duration WINDOW_MARGIN = Duration.ofSeconds(5);
  private static final Duration WINDOW_POLL = Duration.ofSeconds(2);

  /** One published tool: its name here, and the catalog's tool behind it. */
  private record Entry(String exposed, PeerCatalogs.Tool tool, boolean takesConnection) {}

  private final RemoteSessions sessions;
  private final String grantId;
  private final boolean assigned;
  private final String host;
  private final String title;
  private final String prefix;
  private final String approvals;
  /** The catalog this connector was made from: a call is sent only while this home still holds it. */
  private final String catalogHash;
  private final ConnectorManifest manifest;
  private final Map<String, Entry> byExposed = new LinkedHashMap<>();
  private final List<String> rejected = new ArrayList<>();

  PeerEndpointConnector(ConnectorManifest type, ConnectionConfig cfg, TeamGrantEntity grant,
      PeerCatalogs.Catalog catalog, RemoteSessions sessions, Function<String, Optional<String>> reserved) {
    this.sessions = sessions;
    this.grantId = grant.id();
    this.assigned = ShareAssignments.grant(grant) != null;
    this.host = clean(RemoteSessions.who(grant), 254, false);
    this.title = clean(grant.title(), 80, false);
    this.prefix = cfg.string("/toolPrefix");
    this.approvals = catalog.approvals();
    this.catalogHash = catalog.hash();
    List<ToolDefinition> tools = new ArrayList<>();
    Set<String> taken = new HashSet<>();
    for (PeerCatalogs.Tool t : catalog.tools()) {
      PeerToolNames.Name name = PeerToolNames.map(prefix, t.name(), taken, reserved);
      if (name.problem() != null) {
        rejected.add(t.name() + ": " + name.problem());
        continue;
      }
      ObjectNode input = (ObjectNode) t.definition().get("inputSchema").deepCopy();
      String unusable = schemaProblem(input, "inputSchema");
      if (unusable == null && t.definition().get("outputSchema") instanceof ObjectNode output) {
        unusable = schemaProblem(output, "outputSchema");
      }
      if (unusable != null) {
        rejected.add(t.name() + ": " + unusable);
        continue;
      }
      boolean takesConnection = renameConnection(input);
      if (takesConnection && collides(t.definition().get("inputSchema"))) {
        rejected.add(t.name() + ": it has an argument named " + HOST_CONNECTION);
        continue;
      }
      taken.add(name.exposed());
      Entry entry = new Entry(name.exposed(), t, takesConnection);
      byExposed.put(name.exposed(), entry);
      tools.add(definition(entry, input));
    }
    this.manifest = ConnectorManifest.builder(type.id(), "catalog " + catalog.version(), type.kind())
        .name(type.name())
        .icon(type.icon())
        .group(type.group())
        .description(type.description())
        .configSchema(type.configSchema())
        .tools(tools)
        .dynamicTools(true)
        .build();
  }

  /** The host's tools this connection couldn't publish, each with why. */
  List<String> rejected() {
    return List.copyOf(rejected);
  }

  @Override
  public ConnectorManifest manifest() {
    return manifest;
  }

  @Override
  public int maxConcurrency() {
    // What a host lets one grant run at once.
    return PeerIngress.CONCURRENT_CALLS;
  }

  @Override
  public Classification classify(ToolCall call, ConnectionConfig cfg, PolicyView policy) {
    Entry e = byExposed.get(call.tool());
    if (e == null) {
      return Classification.deny(policy.rule("unknown-tool"), call.tool() + " isn't among the tools " + host
          + " shares in “" + title + "”.", "Open Endpoint sharing › Shared with you to see what the share lists now.");
    }
    if (e.tool().read()) {
      return Classification.read();
    }
    ObjectNode facts = JsonNodeFactory.instance.objectNode();
    facts.put("host", host);
    facts.put("tool", e.tool().name());
    facts.put("approves", e.tool().recipientApproves() ? "recipient" : "host");
    return Classification.mutation(e.tool().recipientApproves()
        ? host + " left the approval of " + e.tool().name() + " to you: nobody approves it on their side."
        : host + "'s GateRook doesn't mark " + e.tool().name() + " read-only, so it may change data there.", facts);
  }

  @Override
  public ActionPreview describeAction(ToolCall call, ConnectionConfig cfg) {
    Entry e = byExposed.get(call.tool());
    if (e == null) {
      throw new IllegalArgumentException(call.tool() + " isn't a tool of " + cfg.name());
    }
    ObjectNode request = JsonNodeFactory.instance.objectNode();
    request.put("tool", e.tool().name());
    request.set("arguments", forHost(e, call.arguments()));
    String text = request.toPrettyString();
    ObjectNode payload = JsonNodeFactory.instance.objectNode();
    payload.put("grant", grantId);
    payload.put("tool", call.tool());
    payload.put("original", e.tool().name());
    payload.set("arguments", call.arguments() == null ? JsonNodeFactory.instance.objectNode()
        : call.arguments().deepCopy());
    payload.put("definitionHash", e.tool().definitionHash());
    payload.put("approves", e.tool().recipientApproves() ? "recipient" : "host");
    List<ActionPreview.Field> fields = List.of(new ActionPreview.Field("Shared by", host),
        new ActionPreview.Field("Share", title), new ActionPreview.Field("Tool", e.tool().name()));
    List<String> warnings = new ArrayList<>();
    warnings.add("It runs on " + host + "'s computer, with their access. " + host + " sees the call and its result.");
    warnings.add(e.tool().recipientApproves()
        ? host + " left the approval of this tool to you: nobody approves it on their side."
        : host + "'s GateRook applies its own rules to it, and may ask " + host + " to approve it as well.");
    return ActionPreview.of(ActionPreview.Kind.JSON, "json", text, cfg.name() + " · " + host,
        clip(call.tool() + " through " + host + "'s GateRook", 120)).withFields(fields).withWarnings(warnings)
        .withPayload(payload);
  }

  @Override
  public void connectForCall(Duration timeout) throws ConnectorException {
    try {
      sessions.connectForCall(grantId, timeout);
    } catch (PeerUnavailable e) {
      throw unavailable(e);
    }
  }

  /** A manual connection test fetches the catalog even when the session is already open. */
  @Override
  public TestResult test(ConnectionConfig cfg, SecretResolver secrets, ExecContext ctx) {
    long t0 = System.nanoTime();
    try {
      sessions.refresh(grantId, min(ctx.remaining(), Duration.ofSeconds(20)));
      return TestResult.success((System.nanoTime() - t0) / 1_000_000, null, host, null);
    } catch (PeerUnavailable e) {
      return TestResult.failure(e.code(), e.getMessage(), null);
    }
  }

  /** The periodic check never wakes a host: a session that is open is healthy, and so is one that isn't. */
  @Override
  public HealthResult health(ConnectionConfig cfg, SecretResolver secrets, ExecContext ctx) {
    return sessions.connected(grantId) ? HealthResult.healthy(0)
        : new HealthResult(HealthResult.State.HEALTHY, 0, "Waiting to connect to " + host + "'s GateRook");
  }

  @Override
  public ToolResult execute(ToolCall call, ConnectionConfig cfg, SecretResolver secrets, ExecContext ctx)
      throws ConnectorException {
    Entry e = byExposed.get(call.tool());
    if (e == null) {
      throw ConnectorException.badInput(call.tool() + " isn't among the tools " + host + " shares in “" + title
          + "”.");
    }
    PeerCatalogs.Tool tool = e.tool();
    if (!tool.read() && !ctx.approved()) {
      throw ConnectorException.denied(call.tool() + " may change data on " + host + "'s side: it doesn't run as a "
          + "read.");
    }
    if (tool.recipientApproves() && ctx.approvalId().isEmpty()) {
      // Whatever mode the pair is in: a tool whose approval the host left here runs only for a call a person
      // approved on this computer.
      throw ConnectorException.denied(host + " left the approval of " + call.tool() + " to you: it runs only after "
          + "you approved the call in GateRook.");
    }
    ObjectNode arguments = call.arguments() == null ? JsonNodeFactory.instance.objectNode() : call.arguments();
    Optional<JsonNode> approved = ctx.approvedPayload();
    if (assigned && ctx.approvalId().isPresent() && approved.isEmpty()) {
      throw ConnectorException.denied("This approval does not identify the host of this share. Ask again.");
    }
    if (approved.isPresent()) {
      JsonNode p = approved.get();
      if ((assigned || p.has("grant")) && !grantId.equals(p.path("grant").asString(""))) {
        throw ConnectorException.denied("This share now uses a different host. Ask again before running the call.");
      }
      if (!tool.definitionHash().equals(p.path("definitionHash").asString("")) || !call.tool().equals(p.path("tool")
          .asString("")) || !(tool.recipientApproves() ? "recipient" : "host").equals(p.path("approves").asString(""))) {
        throw ConnectorException.denied(host + " changed " + tool.name() + " after the call was approved, so the "
            + "approved call doesn't run. Ask again.");
      }
      arguments = p.path("arguments") instanceof ObjectNode o ? o : JsonNodeFactory.instance.objectNode();
    }
    // Whether a person approved this very call here: the host runs a tool it left to this computer's approval only
    // for a call that says so.
    ObjectNode message = TeamsJson.object().put("t", "rpc").put("approvals", approvals)
        .put("approved", ctx.approvalId().isPresent());
    if (ctx.approvalId().isPresent()) message.put("catalogHash", catalogHash);
    ObjectNode request = message.putObject("request").put("jsonrpc", "2.0").put("id", 1).put("method", "tools/call");
    ObjectNode params = request.putObject("params").put("name", tool.name());
    params.set("arguments", forHost(e, arguments));
    ObjectNode meta = params.putObject("_meta");
    meta.put("io.modelcontextprotocol/protocolVersion", "2026-07-28");
    meta.putObject("io.modelcontextprotocol/clientCapabilities");
    meta.putObject("io.modelcontextprotocol/clientInfo").put("name", "gaterook-peer").put("version",
        CoreBuild.VERSION);
    JsonNode answer = ask(message, timeLeft(ctx), tool);
    if ("error".equals(answer.path("t").asString("")) && "window-closed".equals(answer.path("code").asString(""))) {
      answer = afterWindow(message, tool, ctx);
    }
    if (!tool.read() && "result-withheld".equals(answer.path("code").asString(""))) {
      throw ConnectorException.outcomeUnknown("The host withheld the result under its hourly data allowance. "
          + "The operation may have completed. Check before repeating it.", null);
    }
    return result(answer, e);
  }

  /** One request to the host; what can't be reached, or didn't answer, in the connector's own terms. */
  private JsonNode ask(ObjectNode message, Duration budget, PeerCatalogs.Tool tool) throws ConnectorException {
    try {
      return sessions.request(grantId, message, budget, catalogHash);
    } catch (PeerUnavailable e) {
      if (e.code().equals("no-answer") && !tool.read()) {
        throw ConnectorException.outcomeUnknown(e.getMessage() + " The call left this computer, so it may have "
            + "run there: check before you repeat it.", e);
      }
      if (e.code().equals("no-answer")) {
        throw ConnectorException.timeout(e.getMessage());
      }
      throw unavailable(e);
    }
  }

  private static Duration timeLeft(ExecContext ctx) throws ConnectorException {
    if (ctx.cancelled()) throw ConnectorException.unavailable("The request was cancelled before dispatch.", null);
    return ctx.remaining();
  }

  private ConnectorException unavailable(PeerUnavailable e) {
    if (e.code().equals("confirm-identity")) {
      // Said to the agent: the person at this computer is the one who confirms.
      return ConnectorException.unavailable(host + " asks the person at this computer to confirm who they are "
          + "again: in GateRook, open Sharing and choose Confirm who I am. Calls go through once they have.", e);
    }
    return ConnectorException.unavailable(e.getMessage(), e);
  }

  /**
   * The host shares with "ask before each use" and hasn't opened access: it is asked to, and the call waits a while
   * for the person there before it gives up.
   */
  private JsonNode afterWindow(ObjectNode message, PeerCatalogs.Tool tool, ExecContext ctx)
      throws ConnectorException {
    Duration left = ctx.remaining().minus(WINDOW_MARGIN);
    Duration wait = min(left.isNegative() || left.isZero() ? Duration.ofSeconds(1) : left, WINDOW_WAIT);
    long deadline = System.nanoTime() + wait.toNanos();
    while (System.nanoTime() < deadline && !ctx.cancelled()) {
      Duration poll = min(timeLeft(ctx), min(Duration.ofNanos(deadline - System.nanoTime()), Duration.ofSeconds(10)));
      JsonNode window = ask(TeamsJson.object().put("t", "window.request"), poll, tool);
      if ("declined".equals(window.path("state").asString(""))) {
        throw ConnectorException.unavailable(host + " said not now: access through their GateRook stays closed. "
            + "Ask them before trying again.", null);
      }
      if ("open".equals(window.path("state").asString(""))) {
        JsonNode again = ask(message, timeLeft(ctx), tool);
        if (!"window-closed".equals(again.path("code").asString(""))) {
          return again;
        }
      }
      try {
        Thread.sleep(WINDOW_POLL);
      } catch (InterruptedException ex) {
        Thread.currentThread().interrupt();
        break;
      }
    }
    throw ConnectorException.unavailable("Waiting for " + host + " to allow access through their GateRook. Try "
        + "again once access is allowed.", null);
  }

  /** The host's answer as this endpoint's result. */
  private ToolResult result(JsonNode answer, Entry e) throws ConnectorException {
    String t = answer.path("t").asString("");
    if (t.equals("error")) {
      String code = answer.path("code").asString("");
      String text = clip(answer.path("message").asString(""), 500);
      switch (code) {
        case "over-limit" -> throw ConnectorException.unavailable(text.isEmpty()
            ? "The host's sharing limit was reached." : text, null);
        case "busy" -> throw ConnectorException.unavailable(host + "'s GateRook is busy with earlier calls. Try "
            + "again in a moment.", null);
        case "terms-changed" -> throw ConnectorException.denied(host + " changed how calls of “" + title + "” are "
            + "approved. Nothing ran: try again.");
        case "window-closed" -> throw ConnectorException.unavailable("Waiting for " + host + " to allow access "
            + "through their GateRook. Try again once access is allowed.", null);
        default -> throw ConnectorException.resourceError(host + "'s GateRook refused the call"
            + (text.isEmpty() ? "." : ": " + text), null);
      }
    }
    JsonNode response = answer.path("response");
    if (!t.equals("rpc") || !response.isObject()) {
      throw ConnectorException.resourceError(host + "'s GateRook sent an answer this version can't read.", null);
    }
    if (response.path("error").isObject()) {
      String text = clip(response.path("error").path("message").asString("The call was refused."), 500);
      int code = response.path("error").path("code").asInt(0);
      if (code == -32602) {
        throw ConnectorException.badInput(text);
      }
      throw ConnectorException.resourceError(host + "'s GateRook refused the call: " + text, null);
    }
    JsonNode result = response.path("result");
    List<ToolResult.Content> content = new ArrayList<>();
    for (JsonNode block : result.path("content")) {
      switch (block.path("type").asString("")) {
        case "text" -> content.add(ToolResult.Content.text(block.path("text").asString("")));
        case "image" -> content.add(ToolResult.Content.image(block.path("data").asString(""),
            block.path("mimeType").asString("application/octet-stream")));
        case "audio" -> content.add(ToolResult.Content.audio(block.path("data").asString(""),
            block.path("mimeType").asString("application/octet-stream")));
        default -> content.add(ToolResult.Content.text("(A part of the result that " + host + "'s GateRook sent "
            + "can't be shown here.)"));
      }
    }
    JsonNode structured = result.path("structuredContent").isObject() ? result.get("structuredContent") : null;
    boolean error = result.path("isError").asBoolean(false);
    String handle = structured == null ? "" : structured.path("handle").asString("");
    if (!handle.matches("[A-Za-z0-9_-]{1,64}")) {
      // Not a handle of the host's approvals: no words of the host's are passed on as one.
      handle = "";
    }
    if (structured != null && structured.has("approvalUrl")) {
      // The host's approval page opens only on the host's computer: it isn't passed on, whatever the state.
      ObjectNode own = ((ObjectNode) structured).deepCopy();
      own.remove("approvalUrl");
      structured = own;
    }
    if (structured != null && "pending".equals(structured.path("status").asString("")) && !handle.isEmpty()) {
      // The host's own words name its approval page and its tool names: here the call waits for the host's person,
      // and the status is asked through this share.
      content = List.of(ToolResult.Content.text("NOT EXECUTED YET. " + host + " must approve this exact action in "
          + "their GateRook.\nHandle: " + handle + "\nTell the user what you asked for and why, then call " + prefix
          + "approval_status with this handle. Don't repeat " + e.exposed() + "."));
      ObjectNode own = ((ObjectNode) structured).deepCopy();
      own.remove("approvalUrl");
      structured = own;
    }
    return new ToolResult(List.copyOf(content), structured, error, null, false, null, List.of(), 0, 0, null);
  }

  /** The arguments as the host's tool takes them: its connection under the host's own name for it. */
  private static ObjectNode forHost(Entry e, ObjectNode arguments) {
    ObjectNode out = arguments == null ? JsonNodeFactory.instance.objectNode() : arguments.deepCopy();
    if (e.takesConnection() && out.has(HOST_CONNECTION)) {
      out.set("connection", out.remove(HOST_CONNECTION));
    }
    return out;
  }

  /** The tool as this computer's endpoints publish it. */
  private ToolDefinition definition(Entry e, ObjectNode input) {
    PeerCatalogs.Tool t = e.tool();
    JsonNode d = t.definition();
    JsonNode a = d.path("annotations");
    String described = clean(d.path("description").asString(""), MAX_DESCRIPTION, true);
    String description = (described.isBlank() ? t.name() + " of “" + title + "”." : described)
        + "\nShared by " + host + ": runs on their GateRook, under their rules." + (t.read() ? ""
            : t.recipientApproves() ? " Each call waits for your approval here."
            : " A call that needs approval waits for " + host + "; ask its state with " + prefix + "approval_status.");
    ObjectNode declared = JsonNodeFactory.instance.objectNode();
    declared.put("definitionHash", t.definitionHash());
    declared.put(PeerEndpoints.APPROVES, t.recipientApproves() ? "recipient" : "host");
    if (t.reviewHash() != null) declared.put(PeerEndpoints.REVIEW_HASH, t.reviewHash());
    String shownTitle = clean(d.path("title").asString(""), MAX_TITLE, false);
    ToolDefinition.Builder b = ToolDefinition.builder(e.exposed())
        .title(shownTitle.isBlank() ? t.name() : shownTitle)
        .description(description)
        .inputSchema(input)
        .resultShape(ResultShape.JSON)
        .risk(new Risk(true, true, Egress.CHANNEL))
        .declared(declared);
    boolean idempotent = a.path("idempotentHint").asBoolean(false);
    boolean openWorld = a.path("openWorldHint").asBoolean(true);
    if (t.read()) {
      b.nature(Nature.READ).annotations(new Annotations(true, false, idempotent, openWorld))
          .defaultMode(Mode.READ_ONLY, Mode.READ_ONLY);
      if (d.path("outputSchema").isObject()) {
        b.outputSchema(d.get("outputSchema").deepCopy());
      }
    } else {
      b.nature(Nature.MUTATION).annotations(new Annotations(false, !a.has("destructiveHint")
          || a.path("destructiveHint").asBoolean(true), idempotent, openWorld))
          .defaultMode(Mode.APPROVAL, Mode.APPROVAL);
    }
    return b.build();
  }

  /**
   * Publishes the host's {@code connection} argument as {@link #HOST_CONNECTION}, wherever the schema speaks of the
   * tool's own arguments: its properties and required names, and the same inside the keywords that combine schemas of
   * those arguments. Schemas of the arguments' own values are left alone.
   *
   * @return whether the tool takes the host's connection
   */
  static boolean renameConnection(ObjectNode schema) {
    boolean renamed = false;
    if (schema.path("properties") instanceof ObjectNode properties && properties.has("connection")) {
      JsonNode own = properties.remove("connection");
      if (own instanceof ObjectNode o) {
        o.put("description", "A connection on the computer that shares this tool, by the name this tool's "
            + "description gives it; never a connection name of this computer.");
      }
      properties.set(HOST_CONNECTION, own);
      renamed = true;
    }
    if (schema.path("required") instanceof ArrayNode required) {
      for (int i = 0; i < required.size(); i++) {
        if ("connection".equals(required.get(i).asString(""))) {
          required.set(i, HOST_CONNECTION);
          renamed = true;
        }
      }
    }
    for (String keyword : List.of("allOf", "anyOf", "oneOf")) {
      if (schema.path(keyword) instanceof ArrayNode list) {
        for (JsonNode item : list) {
          if (item instanceof ObjectNode o) {
            renamed |= renameConnection(o);
          }
        }
      }
    }
    for (String keyword : List.of("if", "then", "else", "not")) {
      if (schema.path(keyword) instanceof ObjectNode o) {
        renamed |= renameConnection(o);
      }
    }
    return renamed;
  }

  /** Largest schema of a teammate's tool, as JSON. */
  static final int MAX_SCHEMA_BYTES = 64 * 1024;
  private static final int MAX_SCHEMA_NODES = 5_000;

  /**
   * Why a schema of a teammate's tool can't be offered to this computer's agents, or {@code null}: an object of at
   * most 64 KiB and a bounded number of parts, with no invisible or control characters anywhere (agents read schemas
   * as they read descriptions), that this computer's validator can apply.
   */
  static String schemaProblem(ObjectNode schema, String what) {
    if (TeamsJson.MAPPER.writeValueAsString(schema).getBytes(java.nio.charset.StandardCharsets.UTF_8).length
        > MAX_SCHEMA_BYTES) {
      return what + " is over 64 KiB";
    }
    int[] nodes = {0};
    String hidden = hidden(schema, 0, nodes);
    if (hidden != null) {
      return what + " " + hidden;
    }
    try {
      new com.gaterook.core.platform.SchemaValidator().validateBounded(schema, JsonNodeFactory.instance.objectNode(),
          com.gaterook.core.platform.SchemaValidator.BUDGET);
    } catch (RuntimeException e) {
      return what + " can't be applied here";
    }
    return null;
  }

  private static String hidden(JsonNode node, int depth, int[] nodes) {
    if (++nodes[0] > MAX_SCHEMA_NODES || depth > com.gaterook.core.platform.SchemaValidator.MAX_DEPTH) {
      return "is too large";
    }
    if (node.isString()) {
      return invisible(node.stringValue()) ? "has invisible characters" : null;
    }
    if (node.isObject()) {
      for (var e : node.properties()) {
        if (invisible(e.getKey())) {
          return "has invisible characters";
        }
        String inner = hidden(e.getValue(), depth + 1, nodes);
        if (inner != null) {
          return inner;
        }
      }
    } else if (node.isArray()) {
      for (JsonNode item : node) {
        String inner = hidden(item, depth + 1, nodes);
        if (inner != null) {
          return inner;
        }
      }
    }
    return null;
  }

  private static boolean invisible(String text) {
    return text.codePoints().anyMatch(c -> {
      if (c == '\n' || c == '\t' || c == '\r') {
        return false;
      }
      int type = Character.getType(c);
      return type == Character.CONTROL || type == Character.FORMAT || type == Character.PRIVATE_USE
          || type == Character.UNASSIGNED || type == Character.SURROGATE || type == Character.LINE_SEPARATOR
          || type == Character.PARAGRAPH_SEPARATOR;
    });
  }

  /** Whether the host's tool already has an argument of the name its connection is published under. */
  private static boolean collides(JsonNode schema) {
    return schema.path("properties").has(HOST_CONNECTION);
  }

  /** One line (or a few) of a host's text as an agent may read it: no control or invisible characters, bounded. */
  static String clean(String text, int max, boolean lines) {
    StringBuilder out = new StringBuilder();
    text.codePoints().forEach(c -> {
      if (c == '\n' || c == '\t') {
        out.append(lines ? (char) c : ' ');
        return;
      }
      int type = Character.getType(c);
      if (type == Character.CONTROL || type == Character.FORMAT || type == Character.SURROGATE
          || type == Character.PRIVATE_USE || type == Character.UNASSIGNED || type == Character.LINE_SEPARATOR
          || type == Character.PARAGRAPH_SEPARATOR) {
        return;
      }
      out.appendCodePoint(c);
    });
    String t = out.toString().strip();
    return t.codePointCount(0, t.length()) > max ? t.substring(0, t.offsetByCodePoints(0, max)) + "…" : t;
  }

  private static String clip(String s, int max) {
    return clean(s == null ? "" : s, max, false);
  }

  private static Duration min(Duration a, Duration b) {
    return a.compareTo(b) < 0 ? a : b;
  }
}
