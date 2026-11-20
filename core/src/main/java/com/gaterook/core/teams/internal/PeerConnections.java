package com.gaterook.core.teams.internal;

import com.gaterook.connector.api.Env;
import com.gaterook.core.connections.ConnectionConfigs;
import com.gaterook.core.connections.ConnectionRemovalParticipant;
import com.gaterook.core.connections.ConnectionService;
import com.gaterook.core.connectors.ConnectorRegistry;
import com.gaterook.core.connectors.PeerEndpoints;
import com.gaterook.core.endpoints.DepartedTools;
import com.gaterook.core.endpoints.EndpointConnections;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.teams.protocol.Jws;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Duration;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;
import tools.jackson.databind.node.ObjectNode;

/**
 * Connects approved remote shares to local endpoints (docs/teams.md §7). One accepted grant backs the endpoint;
 * additional authenticated hosts of the same share stand by. Its tool catalog and calls always use one grant.
 */
@Component
public class PeerConnections implements ConnectionRemovalParticipant {

  private static final Logger log = LoggerFactory.getLogger(PeerConnections.class);
  private static final Duration FETCH = Duration.ofSeconds(30);

  /**
   * What adding a share to an endpoint did: its connection, how many tools it brought, of which {@code endpointTools}
   * are the shared endpoint's own ({@code list_connections}, {@code approval_status}, …), what it left out.
   */
  public record Added(String connection, String endpoint, int tools, int endpointTools, List<String> skipped,
      List<String> warnings) {}

  private final ObjectProvider<ConnectionService> connections;
  private final ObjectProvider<ConnectionConfigs> configs;
  private final ObjectProvider<EndpointConnections> endpoints;
  private final ObjectProvider<EndpointService> endpointService;
  private final ObjectProvider<EndpointSnapshotService> snapshots;
  private final TeamAccounts accounts;
  private final ObjectProvider<ConnectorRegistry> registry;
  private final ShareStore store;
  private final ReceivedGrants grants;
  private final PeerCatalogs catalogs;
  private final RemoteSessions sessions;
  private final PeerEndpointSource source;
  private final ObjectProvider<DepartedTools> departed;
  /** Grants whose connection this class is deleting itself: their removal isn't the person's. */
  private final Map<String, Boolean> removing = new ConcurrentHashMap<>();
  private final Set<String> probing = ConcurrentHashMap.newKeySet();
  private final ScheduledExecutorService retry = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("received-share-endpoints").factory());

  public PeerConnections(ObjectProvider<ConnectionService> connections, ObjectProvider<ConnectionConfigs> configs,
      ObjectProvider<EndpointConnections> endpoints, ObjectProvider<ConnectorRegistry> registry, ShareStore store,
      ReceivedGrants grants, PeerCatalogs catalogs, RemoteSessions sessions, PeerEndpointSource source,
      ObjectProvider<DepartedTools> departed, ObjectProvider<EndpointService> endpointService,
      ObjectProvider<EndpointSnapshotService> snapshots, TeamAccounts accounts, TeamEvents events, DesktopTransport transport) {
    this.connections = connections;
    this.departed = departed;
    this.configs = configs;
    this.endpoints = endpoints;
    this.endpointService = endpointService;
    this.snapshots = snapshots;
    this.accounts = accounts;
    this.registry = registry;
    this.store = store;
    this.grants = grants;
    this.catalogs = catalogs;
    this.sessions = sessions;
    this.source = source;
    grants.connectionNames(g -> configs.getObject().byId(g.connectionId()).map(ConnectionConfigs.Stored::name));
    grants.onEnding(this::departing);
    grants.onEnded(this::ended);
    grants.onApproved(id -> store.grant(id).ifPresent(grant -> prepare(grant, false)));
    sessions.onCatalogChanged(this::catalogChanged);
    sessions.onOffline(this::primaryOffline);
    events.onConnected(this::transportReady);
    transport.onAttached(this::transportReady);
  }

  /**
   * Adds the tools of grant {@code grantId} to endpoint {@code slug}: the share's connection is made when it has
   * none (its tools named under {@code prefix}, or one made from the share's title), then joins the endpoint, each
   * tool in its starting mode.
   *
   * @throws ProblemException 409 when the share can't be used or its host can't be reached for what it lists; 422
   *                          for a prefix that can't be used or an endpoint that can't take the share
   */
  public Added use(String grantId, String slug, String prefix) {
    TeamGrantEntity grant;
    try {
      grant = sessions.usable(grantId);
    } catch (PeerUnavailable e) {
      throw ProblemException.conflict("Share unavailable", e.getMessage());
    }
    // What the host shares now: a catalog held from earlier may be behind it.
    try {
      sessions.refresh(grantId, FETCH);
    } catch (PeerUnavailable e) {
      if ("confirm-identity".equals(e.code())) {
        throw ProblemException.conflict("Confirm who you are", e.getMessage());
      }
      if (catalogs.of(grant).isEmpty()) {
        // Paused or ended at the host is said as such; only a host that can't be reached is waited for.
        throw "not-served".equals(e.code()) ? ProblemException.conflict("Not served now", e.getMessage())
            : ProblemException.conflict("Not reachable", e.getMessage() + " The tools of “" + grant.title()
                + "” can be added once their GateRook is online.");
      }
    }
    Added added = store.write(() -> {
      TeamGrantEntity current = store.grant(grantId).filter(store::usable).filter(grants::sourced)
          .orElseThrow(() -> ProblemException.conflict("Share changed", "Review this share again under Endpoint sharing › Shared with you."));
      return addToEndpoint(current, slug, prefix);
    });
    grants.changed();
    return added;
  }

  private Added addToEndpoint(TeamGrantEntity grant, String slug, String prefix) {
    if (standbyEndpoint(grant).isPresent()) {
      throw ProblemException.conflict("Standby host", "This host is a standby for this share. Add the tools using the current host.");
    }
    if (catalogs.of(grant).isEmpty()) {
      throw ProblemException.conflict("Nothing listed yet", RemoteSessions.who(grant) + "'s GateRook hasn't sent "
          + "what “" + grant.title() + "” shares yet. Try again in a moment.");
    }
    ConnectionConfigs all = configs.getObject();
    String name = grants.connectionName(grant).orElseGet(() -> create(grant, prefix, all));
    EndpointConnections.Preview preview = endpoints.getObject().preview(slug, name);
    if (preview.refusal() != null) {
      throw ProblemException.unprocessable("Can't add it there", preview.refusal(), "/endpoint");
    }
    endpoints.getObject().add(slug, name, "Shared by " + RemoteSessions.who(grant));
    List<String> skipped = all.byName(name).flatMap(c -> source.connector(c.config()))
        .map(PeerEndpointConnector::rejected).orElse(List.of());
    // The shared endpoint's own tools come with the share's: counted apart, as the host's prompt names them.
    String toolPrefix = all.byName(name).map(c -> c.config().config().path("toolPrefix").asString(""))
        .orElse("");
    int own = (int) preview.tools().stream().map(EndpointConnections.PreviewTool::tool)
        .filter(t -> t.startsWith(toolPrefix) && com.gaterook.core.endpoints.CoreTools.FOR_TEAM_PEERS.contains(
            t.substring(toolPrefix.length()))).count();
    return new Added(name, slug, preview.tools().size(), own, skipped, List.copyOf(preview.warnings()));
  }

  /** The grant's connection, made now: its settings name the grant, its tools come under {@code prefix}. */
  private String create(TeamGrantEntity grant, String prefix, ConnectionConfigs all) {
    ConnectorRegistry types = registry.getObject();
    java.util.Set<String> taken = new java.util.HashSet<>(types.reservedPrefixes());
    all.all().forEach(c -> taken.add(c.config().config().path("toolPrefix").asString(null)));
    String chosen = prefix == null || prefix.isBlank() ? PeerToolNames.free(grant.title(), taken::contains) : prefix.strip();
    if (!PeerToolNames.PREFIX.matcher(chosen).matches()) {
      throw ProblemException.unprocessable("Invalid prefix", "A tool prefix is a lower-case letter, up to 14 more "
          + "letters or digits, and an underscore, like stage_.", "/prefix");
    }
    if (types.reservedPrefixes().contains(chosen)) {
      throw ProblemException.unprocessable("Reserved prefix", chosen + " is the family of GateRook's built-in "
          + "tools. Choose another prefix.", "/prefix");
    }
    if (taken.contains(chosen)) {
      throw ProblemException.conflict("Prefix in use", chosen + " is the tool prefix of another connection. Choose "
          + "another prefix.");
    }
    String name = freeName(grant, all);
    ObjectNode config = TeamsJson.object().put("share", grant.shareId()).put("grant", grant.id())
        .put("toolPrefix", chosen);
    if (grant.counterpartEmail() != null) {
      config.put("host", grant.counterpartEmail());
    }
    ConnectionService.Summary created = connections.getObject().create(name, PeerEndpoints.TYPE,
        Env.valueOf(grant.env().toUpperCase(Locale.ROOT)), config, Map.of(), "Shared by "
            + RemoteSessions.who(grant), ConnectionService.CONFIRM_DANGER);
    TeamGrantEntity row = store.grant(grant.id()).orElse(grant);
    row.connection(created.id());
    store.save(row);
    // The connection was made before its grant named it: with the link in place its tools are read again, and its
    // health is what the share's connector says now (the first check ran before the link and found no share).
    source.forget(created.id());
    stamp(row);
    return name;
  }

  /** Health of services in the signed catalog, as the host last checked them. No diagnostic text leaves the host. */
  public Map<String, String> serviceHealth(String name) {
    var local = configs.getObject().byName(name).filter(c -> c.verified() && c.enabled()
        && PeerEndpoints.is(c.config().type())).orElseThrow(() -> ProblemException.notFound("Share unavailable",
            "That shared connection isn't available."));
    var grant = store.grant(local.config().string("/grant")).filter(g -> local.id().equals(g.connectionId()))
        .orElseThrow(() -> ProblemException.notFound("Share unavailable", "That share has ended."));
    try {
      var answer = sessions.request(grant.id(), TeamsJson.object().put("t", "health.get"), Duration.ofSeconds(20));
      if (!"health".equals(answer.path("t").asString(""))) return Map.of();
      var result = new HashMap<String, String>();
      catalogs.of(grant).map(PeerCatalogs.Catalog::services).ifPresent(services -> {
        for (var service : services) {
          String state = answer.path("services").path(service.name()).asString("");
          if (Set.of("healthy", "degraded", "unreachable").contains(state)) result.put(service.name(), state);
        }
      });
      return Map.copyOf(result);
    } catch (PeerUnavailable e) {
      throw ProblemException.conflict("Share unavailable", e.getMessage());
    }
  }

  /** The restricted catalog this home last verified for the grant. */
  public Optional<PeerCatalogs.Catalog> catalog(TeamGrantEntity grant) {
    return catalogs.of(grant);
  }

  /** The host's catalog of a grant changed: its connection gets a new version, and endpoints bring its tools in line. */
  private void catalogChanged(TeamGrantEntity grant) {
    store.write(() -> {
      store.grant(grant.id()).filter(g -> g.connectionId() != null).ifPresent(this::stamp);
      return null;
    });
    grants.changed();
  }

  /**
   * Writes what the connection's tools come from into its metadata: a new catalog is a new connection version. Text
   * only: a JSON column reads a number back as another type than it was written with, which would look like a change
   * of the row after it was signed.
   */
  private void stamp(TeamGrantEntity grant) {
    catalogs.of(grant).ifPresent(c -> {
      ObjectNode metadata = TeamsJson.object().put("catalog", c.hash())
          .put("catalogVersion", String.valueOf(c.version())).put("approvals", c.approvals());
      if (c.services() != null) {
        var services = metadata.putArray("sharedServices");
        c.services().forEach(s -> services.addObject().put("name", s.name()).put("type", s.type())
            .put("tools", Integer.toString(s.tools())));
      }
      connections.getObject().recordMetadata(grant.connectionId(), metadata);
      connections.getObject().recordHealth(grant.connectionId(), com.gaterook.connector.api.HealthResult.State.HEALTHY,
          0L, sessions.connected(grant.id()) ? null : "Connects to " + RemoteSessions.who(grant)
              + "'s GateRook on the next call");
    });
  }

  /** Recover approvals received before an upgrade and retry catalogs when a host comes back online. */
  @EventListener(ApplicationReadyEvent.class)
  public void ready() {
    retry.scheduleWithFixedDelay(() -> prepareReceived(false), 0, 60, TimeUnit.SECONDS);
  }

  @jakarta.annotation.PreDestroy
  void stop() {
    retry.shutdownNow();
  }

  @EventListener
  public void organizationChanged(OrgLogs.Changed change) {
    if (change.before() == null && change.problem() == null) {
      retry.execute(() -> prepareReceived(false));
    }
  }

  private void transportReady() {
    if (!retry.isShutdown()) retry.execute(() -> prepareReceived(true));
  }

  private void prepareReceived(boolean reconnected) {
    try {
      if (accounts.active()) {
        for (var grant : store.grants("recipient")) {
          if ("revoked".equals(grant.state()) && grant.connectionId() != null
              && accounts.key().id().equals(grants.recipientDevice(grant))) ended(grant);
          else prepare(grant, reconnected);
        }
      }
    } catch (RuntimeException e) {
      log.debug("Received endpoints could not be checked: {}", e.toString());
    }
  }

  private void prepare(TeamGrantEntity grant, boolean reconnected) {
    if (!"remote".equals(grant.mode()) || !store.usable(grant) || !accounts.active()
        || !accounts.key().id().equals(grants.recipientDevice(grant))) {
      return;
    }
    try {
      boolean assigned = ShareAssignments.grant(grant) != null;
      if (assigned) {
        grants.followApprovedOrganization(grant);
        if (!grants.sourced(grant)) return;
      }
      if (grant.receivedEndpointId() == null) {
        store.write(() -> {
          TeamGrantEntity current = store.grant(grant.id()).orElseThrow();
          if (current.receivedEndpointId() == null && store.usable(current)) {
            createEndpoint(current);
          }
          return null;
        });
        grants.changed();
      }
      if (!assigned) grants.followApprovedOrganization(grant);
      if (grants.sourced(grant)) {
        if (reconnected || catalogs.of(grant).isEmpty()) {
          sessions.refreshSoon(grant);
        } else {
          sessions.retryCatalog(grant);
        }
      }
    } catch (RuntimeException e) {
      log.warn("The endpoint of received grant {} could not be prepared: {}", grant.id(), e.toString());
    }
  }

  /** Only a grant from the same administrator to the same account and device can back this local endpoint. */
  private record RouteGroup(String org, String root, String administrator, String account, String device, String env) {
    static RouteGroup of(TeamGrantEntity grant) {
      if (!"remote".equals(grant.mode())) return null;
      var approval = ShareAssignments.payload(grant.approvalJws());
      var assignment = ShareAssignments.of(approval.path("terms"));
      if (assignment == null) return null;
      var terms = approval.path("terms");
      String administrator = grant.counterpartDevice();
      if (terms.has("hostAuthority") || assignment.parentGrant() != null) {
        // ReceivedGrants verified the original owner signature when it accepted these exact grant terms.
        String evidence = terms.has("hostAuthority") ? terms.path("hostAuthority").path("anchor").asString("")
            : terms.path("parentApproval").asString("");
        if (evidence.isBlank()) return null;
        administrator = Jws.parse(evidence, Statements.MAX_CHARS).kid();
      }
      var recipient = approval.path("recipient");
      return new RouteGroup(grant.orgId(), assignment.root(), administrator, recipient.path("account").asString(),
          recipient.path("device").asString(), grant.env());
    }
  }

  private List<TeamGrantEntity> sameRoutes(TeamGrantEntity grant) {
    var group = RouteGroup.of(grant);
    if (group == null) return List.of();
    return store.grants("recipient").stream()
        .filter(g -> !g.id().equals(grant.id()) && g.orgId().equals(grant.orgId()) && "remote".equals(g.mode()))
        .filter(g -> group.equals(RouteGroup.of(g)))
        .sorted(Comparator.comparing(TeamGrantEntity::createdAt).thenComparing(TeamGrantEntity::id)).toList();
  }

  /** Endpoint occupied by another accepted host of this share. A standby contributes no duplicate tools. */
  public Optional<String> standbyEndpoint(TeamGrantEntity grant) {
    if (grant.connectionId() != null || grant.receivedEndpointId() == null || !"live".equals(grant.state())) return Optional.empty();
    return sameRoutes(grant).stream().filter(g -> g.connectionId() != null
        && grant.receivedEndpointId().equals(g.receivedEndpointId())).findFirst()
        .flatMap(g -> snapshots.getObject().get(g.receivedEndpointId())).map(s -> s.slug());
  }

  /** The endpoint, wiring and grant's ownership record commit together, even when the host is offline. */
  private void createEndpoint(TeamGrantEntity grant) {
    var existing = sameRoutes(grant).stream().filter(g -> g.receivedEndpointId() != null && store.usable(g))
        .filter(g -> snapshots.getObject().uncached(g.receivedEndpointId()).isPresent()).findFirst();
    if (existing.isPresent()) {
      grant.receivedEndpoint(existing.get().receivedEndpointId());
      store.save(grant);
      return;
    }
    String title = slug(grant.title());
    String base = "grshare-" + (title.isEmpty() ? "endpoint" : title);
    base = base.substring(0, Math.min(50, base.length())).replaceAll("-+$", "");
    String name = base;
    for (int i = 2; snapshots.getObject().bySlug(name).isPresent(); i++) {
      name = base + "-" + i;
    }
    String reason = "Shared by " + RemoteSessions.who(grant);
    EndpointService.Summary endpoint = endpointService.getObject().create(name, reason, EndpointService.StartFrom.EMPTY,
        List.of(), Env.valueOf(grant.env().toUpperCase(Locale.ROOT)), reason);
    String connection = grants.connectionName(grant).orElseGet(() -> create(grant, null, configs.getObject()));
    endpoints.getObject().add(name, connection, reason);
    TeamGrantEntity current = store.grant(grant.id()).orElseThrow();
    current.receivedEndpoint(endpoint.id());
    store.save(current);
  }

  /**
   * A received grant is about to end: its connection's tools are noted as taken away while they are still published,
   * so an agent that calls one after that is told that the share ended, and who ended it.
   */
  private void departing(TeamGrantEntity grant, String reason) {
    if (grant.connectionId() == null) {
      return;
    }
    configs.getObject().byId(grant.connectionId()).ifPresent(stored -> departed.getObject().leaving(stored.id(),
        stored.name(), ReceivedGrants.ending(grant, reason)));
  }

  /** Release an ended route, retaining its connection while an accepted host can take it over. */
  private void ended(TeamGrantEntity grant) {
    catalogs.forget(grant.id());
    String connectionId = grant.connectionId();
    if (connectionId == null) {
      if (grant.receivedEndpointId() != null) {
        sameRoutes(grant).stream().filter(g -> g.connectionId() != null && "revoked".equals(g.state())
            && grant.receivedEndpointId().equals(g.receivedEndpointId())).findFirst().ifPresent(this::ended);
      }
      return;
    }
    removing.put(grant.id(), Boolean.TRUE);
    try {
      store.write(() -> {
        var current = store.grant(grant.id()).orElse(null);
        if (current == null || current.connectionId() == null) return null;
        String reason = "“" + grant.title() + "” is no longer shared with you";
        if (current.receivedEndpointId() != null) {
          var remaining = sameRoutes(current).stream().filter(store::usable)
              .filter(g -> current.receivedEndpointId().equals(g.receivedEndpointId())).toList();
          if (!remaining.isEmpty()) {
            // Keep the address, its ACL and tool overrides even if local organization trust is temporarily unavailable.
            remaining.stream().filter(grants::sourced).filter(g -> g.connectionId() == null).findFirst()
                .ifPresent(next -> transfer(current, next));
            return null;
          }
        }
        if (grant.receivedEndpointId() != null) {
          snapshots.getObject().uncached(grant.receivedEndpointId())
              .filter(s -> s.connections().size() == 1
                  && grant.connectionId().equals(s.connections().getFirst().config().id()))
              .ifPresent(s -> endpointService.getObject().delete(s.slug(), s.slug(), reason));
        }
        configs.getObject().byId(grant.connectionId()).ifPresent(c ->
            connections.getObject().delete(c.name(), c.name(), reason));
        store.grant(grant.id()).filter(g -> g.connectionId() != null).ifPresent(g -> {
          g.connection(null);
          store.save(g);
        });
        return null;
      });
    } catch (RuntimeException e) {
      log.warn("The connection of grant {} wasn't removed: {}", grant.id(), e.toString());
    } finally {
      removing.remove(grant.id());
    }
    source.forget(connectionId);
  }

  private void primaryOffline(TeamGrantEntity primary) {
    if (primary.receivedEndpointId() == null || primary.connectionId() == null || retry.isShutdown()
        || !probing.add(primary.id())) return;
    retry.execute(() -> {
      try {
        selectReachableHost(primary);
      } catch (RuntimeException e) {
        log.debug("The standby hosts for grant {} could not be checked: {}", primary.id(), e.getClass().getSimpleName());
      } finally {
        probing.remove(primary.id());
      }
    });
  }

  /** Probe with an authenticated catalog read. Existing calls and approvals stay bound to their original host. */
  private void selectReachableHost(TeamGrantEntity primary) {
    var distribution = ShareAssignments.grant(primary);
    if (distribution == null || sessions.connected(primary.id())) return;
    for (var route : sameRoutes(primary)) {
      if (route.connectionId() != null || !primary.receivedEndpointId().equals(route.receivedEndpointId())
          || !store.usable(route) || !grants.sourced(route)
          || !distribution.withParent(null).equals(ShareAssignments.grant(route).withParent(null))) continue;
      try {
        sessions.refresh(route.id(), Duration.ofSeconds(8));
      } catch (PeerUnavailable e) {
        continue;
      }
      store.write(() -> {
        var old = store.grant(primary.id()).filter(store::usable).orElse(null);
        var next = store.grant(route.id()).filter(store::usable).orElse(null);
        if (old != null && next != null && old.connectionId() != null && next.connectionId() == null
            && old.receivedEndpointId() != null && old.receivedEndpointId().equals(next.receivedEndpointId())
            && !sessions.connected(old.id()) && sessions.connected(next.id()) && grants.sourced(next)) transfer(old, next);
        return null;
      });
      grants.changed();
      return;
    }
  }

  /** Move the local connection to another authenticated host. */
  private void transfer(TeamGrantEntity previous, TeamGrantEntity next) {
    var connection = configs.getObject().byId(previous.connectionId()).filter(c -> c.verified()
        && PeerEndpoints.is(c.config().type()) && previous.id().equals(c.config().string("/grant"))).orElseThrow();
    var config = (ObjectNode) connection.config().config().deepCopy();
    config.put("share", next.shareId()).put("grant", next.id());
    if (next.counterpartEmail() == null) config.remove("host");
    else config.put("host", next.counterpartEmail());
    previous.connection(null);
    store.save(previous);
    next.connection(connection.id());
    store.save(next);
    connections.getObject().update(connection.name(), connection.config().env(), config, connection.config().version(),
        "Share host changed to " + RemoteSessions.who(next), ConnectionService.CONFIRM_DANGER);
    source.forget(connection.id());
    if (catalogs.of(next).isPresent()) stamp(next);
    else connections.getObject().recordMetadata(connection.id(), TeamsJson.object());
  }

  /**
   * A peer endpoint connection is being deleted. When its person deletes it, the share stays: the grant forgets the
   * connection, and its tools can be added again from Teams.
   */
  @Override
  public Removal onRemoving(String connectionId, String connectionName, String reason) {
    for (TeamGrantEntity g : store.grants("recipient")) {
      if (connectionId.equals(g.connectionId()) && !removing.containsKey(g.id())) {
        g.connection(null);
        store.save(g);
        sessions.close(g.id(), "Its connection was removed");
        grants.changed();
      }
    }
    source.forget(connectionId);
    return Removal.none();
  }

  /** {@code alice-stage-analytics}: who shares and what, in a connection's name, free among the others. */
  private static String freeName(TeamGrantEntity grant, ConnectionConfigs all) {
    String who = grant.counterpartEmail() == null ? "" : grant.counterpartEmail().split("@")[0];
    String base = slug(who + " " + grant.title());
    if (base.isEmpty()) {
      base = "shared";
    }
    if (base.length() > 48) {
      base = base.substring(0, 48).replaceAll("-+$", "");
    }
    String name = base;
    for (int i = 2; all.byName(name).isPresent(); i++) {
      name = base + "-" + i;
    }
    return name;
  }

  private static String slug(String text) {
    String s = text.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]+", "-").replaceAll("^-+|-+$", "");
    return s.isEmpty() || !Character.isLetter(s.charAt(0)) ? (s.isEmpty() ? "" : "s-" + s) : s;
  }
}
