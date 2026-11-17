package com.gaterook.core.teams.internal;

import com.gaterook.core.endpoints.EndpointSnapshot;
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
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Function;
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

  /** Calls a minute and calls at once per grant (docs/teams.md §7; team policy may lower them later). */
  static final int CALLS_PER_MINUTE = 60;
  static final int CONCURRENT_CALLS = 4;

  private final ShareStore store;
  private final RestrictedEndpoints endpoints;
  private final McpGateway gateway;
  private final Catalogs catalogs;
  private final TeamAccounts accounts;
  private final EventBus events;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private final Map<String, Deque<Instant>> recent = new ConcurrentHashMap<>();
  private final Map<String, AtomicInteger> running = new ConcurrentHashMap<>();
  private final Map<String, Instant> windowRequests = new ConcurrentHashMap<>();

  public PeerIngress(ShareStore store, RestrictedEndpoints endpoints, McpGateway gateway, Catalogs catalogs,
      TeamAccounts accounts, EventBus events, Clock clock) {
    this.store = store;
    this.endpoints = endpoints;
    this.gateway = gateway;
    this.catalogs = catalogs;
    this.accounts = accounts;
    this.events = events;
    this.clock = clock;
  }

  /** Grants whose recipient asked the host to open an access window, with when they asked. */
  public Map<String, Instant> windowRequests() {
    return Map.copyOf(windowRequests);
  }

  /** The host decided about a window request. */
  public void windowDecided(String grantId) {
    windowRequests.remove(grantId);
  }

  /** The caller of a grant's requests: the grant is the principal; the label names the verified person. */
  static Caller caller(TeamGrantEntity g) {
    String who = g.counterpartName() != null && !g.counterpartName().isBlank() ? g.counterpartName()
        : g.counterpartEmail();
    String label = who == null ? "teammate" : who;
    return new Caller(Caller.Kind.TEAM_PEER, g.id(), label.length() > 64 ? label.substring(0, 64) : label,
        "teammate", Ingress.TEAM_PEER, "peer");
  }

  /**
   * Answers one message of the recipient of {@code grantId}: {@code {"t":"rpc","id":n,"request":{JSON-RPC}}}.
   *
   * @return {@code {"t":"rpc","id":n,"status":…,"response":…}}, or {@code {"t":"error","id":n,"code":…,"message":…}}
   */
  public ObjectNode handle(String grantId, JsonNode message) {
    long id = message.path("id").asLong(0);
    String type = message.path("t").asString("");
    if (!type.equals("rpc") && !type.equals("catalog.get") && !type.equals("window.request")) {
      return error(id, "bad-message", "GateRook doesn't understand this message.");
    }
    if (type.equals("rpc") && !message.path("request").isObject()) {
      return error(id, "bad-message", "GateRook doesn't understand this message.");
    }
    Optional<TeamGrantEntity> grant = store.grant(grantId).filter(g -> "source".equals(g.role())
        && "remote".equals(g.mode()));
    if (grant.isEmpty() || !store.usable(grant.get())) {
      return error(id, "grant-ended", "This share has ended. Ask the person who shared it.");
    }
    TeamGrantEntity g = grant.get();
    TeamShareEntity share = store.share(g.shareId()).orElse(null);
    if (share == null) {
      return error(id, "grant-ended", "This share has ended. Ask the person who shared it.");
    }
    if (type.equals("catalog.get")) {
      return catalog(id, share);
    }
    if (type.equals("window.request")) {
      return window(id, g, share);
    }
    ObjectNode request = (ObjectNode) message.get("request");
    String method = request.path("method").asString("");
    boolean call = "tools/call".equals(method);
    if (call && "ask".equals(share.access()) && !windowOpen(g)) {
      return error(id, "window-closed", "Waiting for the person who shared “" + share.title() + "” to allow "
          + "access through their GateRook. Try again once access is allowed.");
    }
    Optional<EndpointSnapshot> restricted = endpoints.forShare(share);
    if (restricted.isEmpty()) {
      return error(id, "share-unavailable", "“" + share.title() + "” isn't available right now.");
    }
    if (call && !admit(g.id())) {
      return error(id, "over-limit", "Over the limit the person who shared it set: " + CALLS_PER_MINUTE
          + " calls a minute, " + CONCURRENT_CALLS + " at once.");
    }
    try {
      McpGateway.Response r = gateway.handlePeer(restricted.get(), caller(g), request, headers(request),
          McpGateway.Stream.NONE);
      ObjectNode out = TeamsJson.object().put("t", "rpc").put("id", id).put("status", r.status());
      if (r.body() != null) {
        out.set("response", r.body());
      }
      return out;
    } finally {
      if (call) {
        running.get(g.id()).decrementAndGet();
      }
    }
  }

  /** The share's current catalog, its hash, and the host device's signed statement of both. */
  private ObjectNode catalog(long id, TeamShareEntity share) {
    Optional<Catalogs.Catalog> c = catalogs.current(share, share.shareVersion());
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
    if (!"ask".equals(share.access()) || windowOpen(g)) {
      return TeamsJson.object().put("t", "window").put("id", id).put("state", "open");
    }
    if (windowRequests.putIfAbsent(g.id(), clock.instant()) == null) {
      events.publish("team.window-request", TeamsJson.object().put("grant", g.id()).put("share", share.id())
          .put("title", share.title()).put("person", g.counterpartName() == null ? g.counterpartEmail()
              : g.counterpartName()));
    }
    return TeamsJson.object().put("t", "window").put("id", id).put("state", "pending");
  }

  private boolean windowOpen(TeamGrantEntity g) {
    return g.windowOpen() && (g.windowUntil() == null || clock.instant().isBefore(g.windowUntil()));
  }

  /** At most {@link #CALLS_PER_MINUTE} calls in any minute and {@link #CONCURRENT_CALLS} at once, per grant. */
  private boolean admit(String grantId) {
    Instant now = clock.instant();
    Deque<Instant> window = recent.computeIfAbsent(grantId, k -> new ArrayDeque<>());
    AtomicInteger busy = running.computeIfAbsent(grantId, k -> new AtomicInteger());
    synchronized (window) {
      while (!window.isEmpty() && window.peekFirst().isBefore(now.minus(Duration.ofMinutes(1)))) {
        window.pollFirst();
      }
      if (window.size() >= CALLS_PER_MINUTE || busy.get() >= CONCURRENT_CALLS) {
        return false;
      }
      window.addLast(now);
      busy.incrementAndGet();
      return true;
    }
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
