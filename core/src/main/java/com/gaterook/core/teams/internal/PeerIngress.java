package com.gaterook.core.teams.internal;

import com.gaterook.core.connections.ConnectionConfigs;
import com.gaterook.core.mcp.McpGateway;
import com.gaterook.core.platform.Caller;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.Ingress;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Function;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Where a teammate's requests enter the host's core (docs/teams.md §7): never an HTTP listener, only messages of an
 * authenticated peer session bound to one grant. For every message it checks, in order and failing closed, that the
 * grant is live in this home's own table and its share active; that the session may act (an "ask me each time" share
 * needs an open access window); and the recipient's budgets. Then the request takes the ordinary MCP path under the
 * principal {@code TEAM_PEER}, on the shared endpoint restricted to the share's pairs and ceilings.
 */
@Component
public class PeerIngress {

  /**
   * The calls one teammate runs here at once at most, whatever the signed policy allows, and so what a receiving
   * connector sends at once: one fewer than the places a connection has by default ({@code Connector.maxConcurrency()},
   * shared with the host's own agents), so one of them stays free.
   */
  static final int CONCURRENT_CALLS = 3;
  /** Messages of any kind a minute per grant: listing tools and fetching the catalog cost the host work too. */
  static final int MESSAGES_PER_MINUTE = 240;

  private final ShareStore store;
  private final GrantGate gate;
  private final McpGateway gateway;
  private final Catalogs catalogs;
  private final ConnectionConfigs connections;
  private final ObjectProvider<CopyVersions> versions;
  private final TeamAccounts accounts;
  private final EventBus events;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private final PeerBudgets budgets;
  private final Map<String, Deque<Instant>> messages = new ConcurrentHashMap<>();

  private final Map<String, Instant> windowRequests = new ConcurrentHashMap<>();
  /** Grants whose request to open access the host declined, and when: they aren't listed again for a while. */
  private final Map<String, Instant> declined = new ConcurrentHashMap<>();
  /**
   * How long "Not now" holds: long enough for the calls that were waiting to ask once more and stop, short enough
   * that a later call asks the host again.
   */
  static final Duration DECLINE_HOLDS = Duration.ofSeconds(10);

  public PeerIngress(ShareStore store, GrantGate gate, McpGateway gateway, ObjectProvider<CopyVersions> versions,
      TeamAccounts accounts, EventBus events, Clock clock, PeerBudgets budgets, Catalogs catalogs, ConnectionConfigs connections) {
    this.connections = connections;
    this.catalogs = catalogs;
    this.budgets = budgets;
    this.store = store;
    this.gate = gate;
    this.gateway = gateway;
    this.versions = versions;
    this.accounts = accounts;
    this.events = events;
    this.clock = clock;
  }

  /**
   * Grants whose recipient asked the host to open an access window, with when they asked. A request of a grant that
   * can no longer act is dropped: there is nothing left to decide.
   */
  public Map<String, Instant> windowRequests() {
    // Nothing is left to decide for a grant that can't act, or one whose share no longer asks or whose access is open.
    windowRequests.keySet().removeIf(grant -> gate.refusal(grant, false).isPresent() || !stillAsks(grant));
    return Map.copyOf(windowRequests);
  }

  public boolean requiresWindow(TeamShareEntity share) {
    return gate.asks(share);
  }

  private boolean stillAsks(String grantId) {
    Optional<TeamGrantEntity> g = store.grant(grantId);
    return g.isPresent() && !gate.windowOpen(g.get()) && store.share(g.get().shareId())
        .filter(gate::asks).isPresent();
  }

  /** The host decided about a window request: it opened access. */
  public void windowDecided(String grantId) {
    windowRequests.remove(grantId);
    declined.remove(grantId);
  }

  /**
   * The host declined a request to open access: the calls that wait are told so, and the request isn't listed again
   * while they ask once more ({@link #DECLINE_HOLDS}). Closing access that was open declines nothing: a later call
   * asks again.
   */
  public void windowDeclined(String grantId) {
    windowRequests.remove(grantId);
    declined.put(grantId, clock.instant());
  }

  /** Whether the recipient of {@code grantId} asked to open access and waits for the host's answer. */
  public boolean asks(String grantId) {
    return windowRequests.containsKey(grantId);
  }

  /** The caller of a grant's requests: the grant is the principal; the label names the verified person. */
  static Caller caller(TeamGrantEntity g) {
    // The label of a teammate's calls is the address their identity provider vouched for when they were approved: a
    // display name is whatever its owner typed, and one teammate could take another's (docs/teams.md §7).
    String who = g.counterpartEmail() != null && !g.counterpartEmail().isBlank() ? g.counterpartEmail()
        : g.counterpartName();
    String label = who == null || who.isBlank() ? "teammate" : who;
    return new Caller(Caller.Kind.TEAM_PEER, g.id(), label.length() > 64 ? label.substring(0, 64) : label,
        "teammate", Ingress.TEAM_PEER, "peer");
  }

  /**
   * Answers one message of the recipient of {@code grantId}: {@code {"t":"rpc","id":n,"request":{JSON-RPC}}}. A
   * tool call also says who approves, as the recipient knows it ({@code "approvals"}: {@code host} or
   * {@code recipient}).
   *
   * @return {@code {"t":"rpc","id":n,"status":…,"response":…}}, or {@code {"t":"error","id":n,"code":…,"message":…}}
   */
  public ObjectNode handle(String grantId, JsonNode message) {
    long id = message.path("id").asLong(0);
    String type = message.path("t").asString("");
    if (!type.equals("rpc") && !type.equals("catalog.get") && !type.equals("health.get") && !type.equals("window.request")) {
      return error(id, "bad-message", "GateRook doesn't understand this message.");
    }
    if (type.equals("rpc") && !message.path("request").isObject()) {
      return error(id, "bad-message", "GateRook doesn't understand this message.");
    }
    // The limit first: a session that floods costs this home a counter, not rows read for every message.
    if (!within(messages, grantId, MESSAGES_PER_MINUTE)) {
      return error(id, "over-limit", "Too many requests. Try again in a minute.");
    }
    boolean call = type.equals("rpc") && "tools/call".equals(message.get("request").path("method").asString(""));
    // A window request is what a closed window is answered with, so it asks the gate as a listing would.
    GrantGate.Decision decision = gate.decide(grantId, call);
    if (!decision.allowed()) {
      String title = store.grant(grantId).flatMap(x -> store.share(x.shareId())).map(TeamShareEntity::title)
          .orElse("this share");
      return switch (decision.refusal()) {
        case HOST_SIGNED_OUT -> error(id, "host-signed-out", "The host isn't signed in to GateRook Teams right "
            + "now.");
        case GRANT_ENDED -> error(id, "grant-ended", "This share has ended. Ask the person who shared it.");
        case WINDOW_CLOSED -> error(id, "window-closed", "Waiting for the person who shared “" + title + "” to "
            + "allow access through their GateRook. Try again once access is allowed.");
        case SHARE_UNAVAILABLE -> error(id, "share-unavailable", "“" + title + "” isn't available right now.");
        case RECONFIRM_NEEDED -> error(id, "reconfirm-needed", "Confirm who you are again in GateRook Teams.");
        case ORG_UNVERIFIED -> error(id, "org-unverified", "The host can't verify the organization's history "
            + "right now, so it serves nothing of it. Try again later.");
      };
    }
    GrantGate.Open open = decision.open();
    TeamGrantEntity g = open.grant();
    TeamShareEntity share = open.share();
    var subject = new PeerBudgets.Subject(share.orgId(), g.counterpartAccount());
    long byteLimit = open.policy().get("remote.limits.bytesPerHour").asLong();
    if (call && message.path("approved").asBoolean(false)
        && catalogs.current(share, share.shareVersion(), open.endpoint()).filter(c -> c.hash().equals(share.catalogHash())
            && c.hash().equals(message.path("catalogHash").asString(""))).isEmpty()) {
      return error(id, "terms-changed", "The approved catalog changed. Review the tool again.");
    }
    if (type.equals("health.get")) {
      ObjectNode response = TeamsJson.object().put("t", "health").put("id", id);
      ObjectNode services = response.putObject("services");
      for (var wired : open.endpoint().connections()) {
        connections.byId(wired.config().id()).filter(ConnectionConfigs.Stored::verified)
            .filter(stored -> stored.name().equals(wired.config().name())).ifPresent(stored -> {
              var health = stored.health();
              if (health != null && health.state() != null) {
                services.put(stored.name(), health.state().name().toLowerCase(java.util.Locale.ROOT));
              }
            });
      }
      return limited(id, subject, byteLimit, response);
    }
    if (type.equals("catalog.get")) {
      return limited(id, subject, byteLimit, catalog(id, share));
    }
    if (call && RestrictedEndpoints.recipientApproves(share, open.endpoint())
        && !"recipient".equals(message.path("approvals").asString(""))) {
      // This home runs the share's calls without asking its person, because the recipient's GateRook asks its own.
      // A caller that doesn't know that (it holds an earlier catalog) would have asked nobody: nothing runs.
      return error(id, "terms-changed", "The person who shared “" + share.title() + "” left the approval of its "
          + "calls to you. Fetch what it shares again, then repeat the call.");
    }
    if (call && RestrictedEndpoints.recipientApproves(share, open.endpoint())
        && RestrictedEndpoints.recipientApproved(share, open.endpoint()).contains(message.get("request")
            .path("params").path("name").asString(""))
        && !message.path("approved").asBoolean(false)) {
      // A tool whose calls this home runs unattended, called without an approval of the recipient's person: the
      // caller decided under an earlier catalog, in which someone else approved it. Nothing runs.
      return error(id, "terms-changed", "The person who shared “" + share.title() + "” left the approval of this "
          + "tool to you. Fetch what it shares again, then repeat the call.");
    }
    if (type.equals("window.request")) {
      return window(id, g, share);
    }
    ObjectNode request = (ObjectNode) message.get("request");
    if (call && !budgets.hasOutput(subject, byteLimit)) {
      return error(id, "over-limit", "The hourly data allowance is exhausted. Nothing ran.");
    }
    int calls = open.policy().get("remote.limits.callsPerMinute").asInt();
    int concurrent = Math.min(open.policy().get("remote.limits.concurrent").asInt(), CONCURRENT_CALLS);
    if (call && !budgets.begin(subject, calls, concurrent)) {
      return error(id, "over-limit", "Over the limit the person who shared it set: " + calls
          + " calls a minute, " + concurrent + " at once.");
    }
    try {
      McpGateway.Response r = gateway.handlePeer(open.endpoint(), caller(g), request, headers(request),
          McpGateway.Stream.NONE);
      ObjectNode out = TeamsJson.object().put("t", "rpc").put("id", id).put("status", r.status());
      if (r.body() != null) {
        out.set("response", r.body());
      }
      return limited(id, subject, byteLimit, out);
    } finally {
      if (call) budgets.finish(subject);
    }
  }

  private ObjectNode limited(long id, PeerBudgets.Subject subject, long limit, ObjectNode response) {
    int bytes = TeamsJson.MAPPER.writeValueAsBytes(response).length;
    return budgets.output(subject, bytes, limit) ? response : error(id, "result-withheld",
        "The hourly data allowance is exhausted. The operation may have completed. Check before repeating it.");
  }

  /** The share's current catalog, its hash, and the host device's signed statement of both. */
  private ObjectNode catalog(long id, TeamShareEntity share) {
    Optional<Catalogs.Catalog> c = versions.getObject().published(share);
    if (c.isEmpty()) {
      return error(id, "share-unavailable", "“" + share.title() + "” isn't available right now.");
    }
    ObjectNode body = TeamsJson.object().put("share", share.id()).put("version", c.get().version())
        .put("hash", c.get().hash());
    Statements.Statement statement = Statements.sign(accounts.key(), Statements.Type.CATALOG, share.orgId(),
        share.teamId(), body, clock.instant(), random);
    return TeamsJson.object().put("t", "catalog").put("id", id).put("version", c.get().version())
        .put("hash", c.get().hash()).put("body", B64.encode(c.get().body())).put("statement", statement.jws());
  }

  /** A recipient of an "ask me each time" share asks the host to open access; the host decides in GateRook. */
  private ObjectNode window(long id, TeamGrantEntity g, TeamShareEntity share) {
    if (!gate.asks(share) || gate.windowOpen(g)) {
      return TeamsJson.object().put("t", "window").put("id", id).put("state", "open");
    }
    Instant no = declined.get(g.id());
    if (no != null && clock.instant().isBefore(no.plus(DECLINE_HOLDS))) {
      return TeamsJson.object().put("t", "window").put("id", id).put("state", "declined");
    }
    declined.remove(g.id());
    if (windowRequests.putIfAbsent(g.id(), clock.instant()) == null) {
      // The address the teammate's identity provider vouched for names them, not the name they chose (§7).
      events.publish("team.window-request", TeamsJson.object().put("grant", g.id()).put("share", share.id())
          .put("title", share.title()).put("person", g.counterpartEmail() == null ? g.counterpartName()
              : g.counterpartEmail()));
    }
    return TeamsJson.object().put("t", "window").put("id", id).put("state", "pending");
  }

  /** Counts one more event of {@code key} when fewer than {@code limit} happened in the last minute. */
  private boolean within(Map<String, Deque<Instant>> windows, String key, int limit) {
    Instant now = clock.instant();
    Deque<Instant> window = windows.computeIfAbsent(key, k -> new ArrayDeque<>());
    synchronized (window) {
      while (!window.isEmpty() && window.peekFirst().isBefore(now.minus(Duration.ofMinutes(1)))) {
        window.pollFirst();
      }
      if (window.size() >= limit) {
        return false;
      }
      window.addLast(now);
      return true;
    }
  }

  /** Forgets the counters of a grant that ended. */
  public void forget(String grantId) {
    messages.remove(grantId);
    windowRequests.remove(grantId);
  }

  /** The headers a modern-era client sends with a request, from the request itself. */
  static Function<String, String> headers(ObjectNode request) {
    String version = request.path("params").path("_meta").path("io.modelcontextprotocol/protocolVersion")
        .asString("");
    String method = request.path("method").asString("");
    String name = request.path("params").path("name").asString(null);
    return header -> switch (header.toLowerCase(Locale.ROOT)) {
      case "mcp-protocol-version" -> version.isEmpty() ? null : version;
      case "mcp-method" -> method;
      case "mcp-name" -> name;
      default -> null;
    };
  }

  static ObjectNode error(long id, String code, String text) {
    return TeamsJson.object().put("t", "error").put("id", id).put("code", code).put("message", text);
  }
}
