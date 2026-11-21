package com.gaterook.core.teams.internal;

import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.connections.ConnectionConfigs;
import com.gaterook.core.connections.ConnectionService;
import com.gaterook.core.connectors.TeamCopies;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.endpoints.EndpointShareService;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.endpoints.EndpointTools;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.secrets.SecretService;
import com.gaterook.core.teams.TeamCopy;
import com.gaterook.core.teams.internal.persistence.TeamCopyEntity;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.TeamsJson;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.TreeMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * The copies this home received (docs/teams.md §8, §9), from a package that arrived to the endpoint and connections it
 * made and back to nothing. The person reviews a package and adds it: its endpoint and connections are made by the
 * endpoint-share import inside the core, as an import from a file is, and every connection is marked as a shared
 * object of the grant ({@link TeamCopies}) in the same transaction. A copy runs only while its lease holds: when it
 * lapses its connections serve nothing, and a lease that stays out longer than its own length, a verified revocation,
 * the approval's end or the person's removal wipe it: endpoint, connections, secrets, templates and package.
 *
 * <p>A later package of the share is applied at once when it changes nothing but credentials, takes connections or
 * tools away or makes modes stricter; anything else (other settings, a new connection or tool, a looser mode, another
 * reach) waits for the person, who applies it by review.
 */
@Component
public class ReceivedCopies implements DisposableBean, com.gaterook.core.connections.ConnectionHolders {

  private static final Logger log = LoggerFactory.getLogger(ReceivedCopies.class);
  private static final Duration ENFORCE_EVERY = Duration.ofMinutes(1);
  private static final Pattern IPV4 = Pattern.compile("(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})");

  private final ShareStore store;
  private final TeamAccounts accounts;
  private final TrustedTime time;
  private final com.gaterook.core.policy.PolicyService policies;
  private final TeamsConfig config;
  private final TeamDeviceFacts facts;
  private final CopyStore copies;
  private final CopyLeases leases;
  private final CopyTransfers transfers;
  private final ReceivedGrants grants;
  private final ObjectProvider<EndpointShareService> shareService;
  private final ObjectProvider<com.gaterook.core.connections.ConnectionShares> connectionShares;
  private final ObjectProvider<EndpointService> endpoints;
  private final ObjectProvider<ConnectionService> connections;
  private final ObjectProvider<ConnectionConfigs> configs;
  private final ObjectProvider<SecretService> secrets;
  private final EndpointSnapshotService snapshots;
  private final ObjectProvider<EndpointTools> tools;
  private final ObjectProvider<com.gaterook.core.endpoints.DepartedTools> departed;
  private final ObjectProvider<com.gaterook.core.teams.Proxies> proxies;
  private final TransactionTemplate tx;
  private final Clock clock;
  private final java.security.SecureRandom random = new java.security.SecureRandom();
  /** One change of copies at a time: an add, an update, a suspension, a wipe. */
  private final ReentrantLock changing = new ReentrantLock();
  /** Previously applied copies are upgraded once per process, under changing. */
  private final java.util.Set<String> policyChecked = new java.util.HashSet<>();
  private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor(Thread.ofVirtual()
      .name("received-copies").factory());

  private final AssignedAuthorities authorities;
  private final HostArchives archives;

  public ReceivedCopies(ShareStore store, TeamAccounts accounts, TrustedTime time, TeamsConfig config,
      TeamDeviceFacts facts, CopyStore copies,
      CopyLeases leases, CopyTransfers transfers,
      ReceivedGrants grants, ObjectProvider<EndpointShareService> shareService,
      ObjectProvider<com.gaterook.core.connections.ConnectionShares> connectionShares,
      ObjectProvider<EndpointService> endpoints, ObjectProvider<ConnectionService> connections,
      ObjectProvider<ConnectionConfigs> configs, ObjectProvider<SecretService> secrets,
      EndpointSnapshotService snapshots, ObjectProvider<EndpointTools> tools, PlatformTransactionManager transactions,
      TeamEvents events, ObjectProvider<com.gaterook.core.endpoints.DepartedTools> departed,
      ObjectProvider<com.gaterook.core.teams.Proxies> proxies, AssignedAuthorities authorities, HostArchives archives,
      com.gaterook.core.policy.PolicyService policies, Clock clock) {
    this.policies = policies;
    this.archives = archives;
    this.authorities = authorities;
    this.tools = tools;
    this.proxies = proxies;
    this.departed = departed;
    this.store = store;
    this.accounts = accounts;
    this.time = time;
    this.config = config;
    this.facts = facts;
    this.copies = copies;
    this.leases = leases;
    this.transfers = transfers;
    this.grants = grants;
    this.shareService = shareService;
    this.connectionShares = connectionShares;
    this.endpoints = endpoints;
    this.connections = connections;
    this.configs = configs;
    this.secrets = secrets;
    this.snapshots = snapshots;
    this.tx = new TransactionTemplate(transactions);
    this.clock = clock;
    grants.onEnding(this::departing);
    grants.onEnded(this::wipe);
    // Off the threads that hear of them: a package's receipt, and the realtime channel's events, never wait for a
    // copy that is being added or updated meanwhile.
    transfers.onReceived(id -> timer.execute(() -> received(id)));
    leases.onLease(g -> timer.execute(() -> enforce(g)));
    // A copy's first lease is asked for as soon as its approval is taken; later ones arrive as events, each verified
    // against the source's pinned device whatever the event says.
    grants.onApproved(id -> store.grant(id).filter(g -> "copy".equals(g.mode())).ifPresent(g ->
        timer.execute(() -> leases.fetch(g))));
    events.on("lease.updated", data -> {
      String jws = data.path("lease").asString("");
      store.grant(data.path("grant").asString("")).filter(g -> "copy".equals(g.mode())
          && "recipient".equals(g.role()) && "live".equals(g.state()) && !jws.isEmpty()).ifPresent(g -> {
            try {
              leases.accept(g, jws);
            } catch (RuntimeException e) {
              log.warn("A lease of grant {} that the Team Service passed on doesn't verify: {}", g.id(),
                  e.getMessage());
            }
          });
    });
    timer.scheduleWithFixedDelay(this::enforceAll, 30, CopyLeases.every(config, ENFORCE_EVERY).toSeconds(),
        TimeUnit.SECONDS);
  }

  /** What became of copy grant {@code g}, once its package arrived. */
  public Optional<TeamCopy.State> state(TeamGrantEntity g) {
    if (!"copy".equals(g.mode())) {
      return Optional.empty();
    }
    Optional<TeamCopyEntity> row = copies.copy(g.id());
    if (row.isEmpty()) {
      return Optional.empty();
    }
    TeamCopyEntity c = row.get();
    String endpoint = c.endpointId() == null ? null : snapshots.get(c.endpointId()).map(EndpointSnapshot::slug)
        .orElse(null);
    // Held as a host of what it was given for: this computer serves it to those clients (the host's rule, §6).
    var assignment = ShareAssignments.grant(g);
    boolean hosted = assignment == null ? proxies.getObject().hosts(g.orgId(), CopyLeases.team(g))
        : authorities.origin(g).isPresent() || authorities.receiving(g).isPresent();
    boolean suspended = c.suspended() || assignment != null && c.appliedVersion() != null && !archives.current(g, c);
    return Optional.of(new TeamCopy.State(c.shareVersion(), c.hash(), c.appliedVersion(), endpoint, suspended,
        g.leaseUntil(), c.appliedVersion() != null && c.appliedVersion() < c.shareVersion(), hosted));
  }

  /**
   * What adding the copy brings, for the person's review: the endpoint, each connection with its type, environment,
   * how far it reaches and its tools' modes, and the import's warnings. Settings stay the source's: none is shown.
   */
  public ObjectNode preview(String grantId) {
    TeamGrantEntity g = held(grantId);
    TeamCopyEntity held = copies.copy(g.id()).orElseThrow();
    JsonNode content = content(g, held);
    ObjectNode out = shareService.getObject().preview(content);
    // What adding names: the package shown here, and no other that arrives meanwhile.
    out.put("version", held.shareVersion()).put("hash", held.hash());
    Map<String, String> reach = new LinkedHashMap<>();
    Map<String, Boolean> setup = new LinkedHashMap<>();
    com.gaterook.core.connections.ConnectionShares shares = connectionShares.getObject();
    content.path("connections").forEach(c -> {
      reach.put(c.path("id").asString(""), reach(c.path("config")));
      // What only this computer's person can set (a trust decision, an omitted credential, a local file): the copy
      // makes the connection off with Setup required, and this version can't complete it for a copy.
      boolean local = false;
      for (JsonNode w : c.path("warnings")) {
        local |= w.asString("").startsWith("Local file paths and credential profiles were omitted");
      }
      setup.put(c.path("id").asString(""), local || !shares.omittedSecretFields(c).isEmpty()
          || shares.trustNote(c).isPresent());
    });
    int incomplete = 0;
    for (JsonNode c : out.path("connections")) {
      ObjectNode row = (ObjectNode) c;
      row.remove("config");
      row.put("reach", reach.getOrDefault(row.path("id").asString(""), "internet"));
      boolean needs = setup.getOrDefault(row.path("id").asString(""), false);
      row.put("needsSetup", needs);
      incomplete += needs ? 1 : 0;
    }
    if (incomplete > 0) {
      ((ArrayNode) out.path("warnings")).insert(0, (incomplete == 1 ? "1 connection needs" : incomplete
          + " connections need") + " setup only this computer can do (a trust decision, a credential or a local "
          + "file), which a copy can't take in this version: it stays off.");
    }
    return out;
  }

  /**
   * Adds the copy of grant {@code grantId}: its endpoint, under {@code slug} or the one the package suggests, and its
   * connections with their secrets, every one of them a shared object of the grant.
   */
  public TeamCopy.Added add(String grantId, String slug, long version, String hash) {
    changing.lock();
    try {
      TeamGrantEntity g = held(grantId);
      TeamCopyEntity row = shown(g, version, hash);
      if (!leases.holds(g)) {
        throw ProblemException.conflict("Lease ran out", "“" + g.title() + "” can't be added until "
            + RemoteSessions.who(g) + "'s GateRook renews its lease.");
      }
      if (!config.testProvider() && !"os".equals(facts.current().protection())) {
        throw ProblemException.conflict("Protect the master key", "A copy keeps " + RemoteSessions.who(g) + "'s "
            + "credentials on this computer, sealed with GateRook's master key: let the operating system protect "
            + "that key (Settings › Security), then add it.");
      }
      if (row.appliedVersion() != null) {
        throw ProblemException.conflict("Already added", "“" + g.title() + "” is on this computer already.");
      }
      JsonNode content = content(g, row);
      List<String> ids = new ArrayList<>();
      content.path("connections").forEach(c -> ids.add(c.path("id").asString("")));
      String reason = "Copy of “" + g.title() + "” shared by " + RemoteSessions.who(g);
      TeamCopy.Added added = tx.execute(status -> {
        ObjectNode result = shareService.getObject().importBundle(content, ids, true, true,
            slug == null || slug.isBlank() ? null : slug, reason);
        String endpointSlug = result.path("endpointSlug").asString();
        List<String> names = mark(g, content, result.path("connections"));
        EndpointSnapshot made = snapshots.uncached(endpointId(endpointSlug)).orElseThrow();
        TeamCopyEntity fresh = copies.copy(g.id()).orElseThrow();
        fresh.applied(row.shareVersion(), made.id());
        fresh.connections(ids(result.path("connections")));
        fresh.suspended(false);
        copies.save(fresh);
        List<String> warnings = new ArrayList<>();
        result.path("warnings").forEach(w -> warnings.add(w.asString()));
        return new TeamCopy.Added(endpointSlug, names, warnings);
      });
      grants.changed();
      return added;
    } finally {
      changing.unlock();
    }
  }

  /**
   * Applies the later package of grant {@code grantId} that waits for the person's review: its connections replace
   * the ones the copy made, in the same endpoint, so the clients connected to it stay.
   */
  public TeamCopy.Added update(String grantId, long version, String hash) {
    changing.lock();
    try {
      TeamGrantEntity g = held(grantId);
      TeamCopyEntity row = shown(g, version, hash);
      if (row.appliedVersion() == null || row.appliedVersion() >= row.shareVersion()) {
        throw ProblemException.conflict("Nothing to apply", "“" + g.title() + "” has no update waiting.");
      }
      if (!leases.holds(g)) {
        throw ProblemException.conflict("Lease ran out", "“" + g.title() + "” can't be updated until "
            + RemoteSessions.who(g) + "'s GateRook renews its lease.");
      }
      String endpointSlug = row.endpointId() == null ? null : snapshots.get(row.endpointId())
          .map(EndpointSnapshot::slug).orElse(null);
      if (endpointSlug == null) {
        throw ProblemException.conflict("Endpoint unavailable", "The endpoint of “" + g.title() + "” is gone. "
            + "Remove the share and ask for it again.");
      }
      JsonNode content = content(g, row);
      List<String> ids = new ArrayList<>();
      content.path("connections").forEach(c -> ids.add(c.path("id").asString("")));
      String reason = "Update of the copy of “" + g.title() + "” shared by " + RemoteSessions.who(g);
      TeamCopy.Added added = tx.execute(status -> {
        var choices = new LinkedHashMap<String, Map<String, EndpointShareService.CopyToolChoice>>();
        var paused = new java.util.HashSet<String>();
        var narrowed = new LinkedHashMap<String, Map<String, String>>();
        var held = new LinkedHashMap<String, java.util.Set<String>>();
        for (ConnectionConfigs.Stored c : own(g.id())) {
          if (ShareAssignments.grant(g) != null) {
            JsonNode marker = c.config().metadata().path(TeamCopies.KEY);
            String source = marker.path("source").asString();
            choices.put(source, shareService.getObject().copyChoices(row.endpointId(), c));
            if (!c.enabled()) paused.add(source);
            var taken = new LinkedHashMap<String, String>();
            marker.path("narrowed").properties().forEach(e -> {
              String key = sourceKey(marker, e.getKey());
              if (key != null) taken.put(key, e.getValue().asString(""));
            });
            if (!taken.isEmpty()) narrowed.put(source, taken);
            var heldKeys = new java.util.LinkedHashSet<String>();
            marker.path("ceilings").properties().forEach(e -> {
              String key = sourceKey(marker, e.getKey());
              if (key != null) heldKeys.add(key);
            });
            held.put(source, heldKeys);
          }
          connections.getObject().removeTeamCopy(c.name(), reason);
        }
        ObjectNode result = shareService.getObject().importInto(content, ids, endpointSlug, reason);
        List<String> names = mark(g, content, result.path("connections"));
        for (JsonNode replacement : result.path("connections")) {
          String source = replacement.path("source").asString();
          shareService.getObject().restoreCopyChoices(row.endpointId(), replacement, choices.getOrDefault(source, Map.of()));
          if (paused.contains(source)) connections.getObject().setEnabled(replacement.path("name").asString(), false, reason);
        }
        // What a stricter version took from a tool, not the host, goes with the new connection, to be given back below.
        for (ConnectionConfigs.Stored c : own(g.id())) {
          JsonNode marker = c.config().metadata().path(TeamCopies.KEY);
          String source = marker.path("source").asString("");
          Map<String, String> taken = narrowed.get(source);
          java.util.Set<String> keys = held.get(source);
          if (taken == null && keys == null) continue;
          ObjectNode next = (ObjectNode) marker.deepCopy();
          if (taken != null) {
            ObjectNode list = next.putObject("narrowed");
            taken.forEach((key, mode) -> {
              String here = local(next, key);
              if (here != null) list.put(here, mode);
            });
          }
          if (keys != null) {
            ObjectNode ceilings = next.path("ceilings") instanceof ObjectNode o ? o : next.putObject("ceilings");
            for (String key : keys) {
              String here = local(next, key);
              if (here != null && !ceilings.has(here)) ceilings.put(here, Mode.OFF.name());
            }
          }
          connections.getObject().markTeamCopy(c.config().id(), next);
        }
        TeamCopyEntity fresh = copies.copy(g.id()).orElseThrow();
        fresh.applied(row.shareVersion(), fresh.endpointId());
        fresh.connections(ids(result.path("connections")));
        copies.save(fresh);
        List<String> warnings = new ArrayList<>();
        result.path("warnings").forEach(w -> warnings.add(w.asString()));
        return new TeamCopy.Added(endpointSlug, names, warnings);
      });
      narrowModes(g);
      restoreNarrowed(g);
      grants.changed();
      return added;
    } finally {
      changing.unlock();
    }
  }

  // ── Internals ──────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The package held, when it is the one the person was shown: another that arrived meanwhile is shown first. What
   * is added is read from this very row.
   */
  private TeamCopyEntity shown(TeamGrantEntity g, long version, String hash) {
    TeamCopyEntity row = copies.copy(g.id()).orElseThrow();
    if (!archives.materializable(g, row) || row.shareVersion() != version || hash == null || !hash.equals(row.hash())) {
      throw ProblemException.conflict("Changed meanwhile", "A newer version of “" + g.title() + "” arrived while "
          + "you were looking at it. Look at it again.");
    }
    return row;
  }

  /** A copy grant this home holds now, whose package is here. */
  private TeamGrantEntity held(String grantId) {
    TeamGrantEntity g = transfers.receivable(grantId).orElseThrow(() -> ProblemException.notFound("No such copy",
        "No copy of that share is held on this computer."));
    if (copies.copy(g.id()).isEmpty()) {
      throw ProblemException.conflict("Not here yet", "The copy of “" + g.title() + "” hasn't arrived yet: it comes "
          + "from " + RemoteSessions.who(g) + "'s GateRook while both computers are online.");
    }
    return g;
  }

  private JsonNode content(TeamGrantEntity g, TeamCopyEntity row) {
    try {
      return CopyPackages.content(copies.open(row));
    } catch (TeamSeal.Unreadable e) {
      throw ProblemException.conflict("Copy unreadable", "The copy of “" + g.title() + "” was changed outside "
          + "GateRook, or sealed under another master key. Ask " + RemoteSessions.who(g) + " to send it again.");
    }
  }

  /**
   * Marks the connections an import made as the grant's, each with its tools' modes as the most they may run in and
   * the hash of the settings it came with.
   */
  private List<String> mark(TeamGrantEntity g, JsonNode content, JsonNode imported) {
    Map<String, JsonNode> entries = new LinkedHashMap<>();
    content.path("connections").forEach(c -> entries.put(c.path("id").asString(""), c));
    List<String> names = new ArrayList<>();
    for (JsonNode c : imported) {
      String source = c.path("source").asString("");
      ObjectNode marker = TeamsJson.object().put("grant", g.id()).put("share", g.shareId()).put("source", source)
          .put("settings", settingsHash(entries.get(source))).put("suspended", false);
      marker.set("templates", c.path("templates").isObject() ? c.path("templates").deepCopy() : TeamsJson.object());
      marker.set("ceilings", c.path("modes").isObject() ? c.path("modes").deepCopy() : TeamsJson.object());
      if (ShareAssignments.grant(g) != null) marker.set("sourcePolicy", sourcePolicy(marker, content, entries.get(source)));
      connections.getObject().markTeamCopy(c.path("id").asString(), marker);
      names.add(c.path("name").asString());
    }
    return names;
  }

  private String endpointId(String slug) {
    return endpoints.getObject().get(slug).id();
  }

  /** Stores only the owner's authorization limits, keyed by tool names after the template import. */
  private static ObjectNode sourcePolicy(JsonNode marker, JsonNode content, JsonNode entry) {
    var endpoint = content.path("endpoint");
    var policy = TeamsJson.object().put("readOnly", "read-only".equals(endpoint.path("access").asString()));
    policy.set("limits", endpoint.path("settings").path("limits").deepCopy());
    var core = policy.putObject("core");
    for (var tool : content.path("coreTools")) {
      Mode m = mode(tool.path("mode").asString(""));
      core.put(tool.path("toolKey").asString(), m == Mode.BYPASS ? Mode.APPROVAL.name() : m.name());
    }
    var overrides = policy.putObject("tools");
    for (var tool : entry.path("tools")) {
      String key = local(marker, tool.path("toolKey").asString(""));
      if (key != null && mode(tool.path("mode").asString("")) != Mode.OFF) {
        overrides.set(key, tool.path("overrides").isObject() ? tool.get("overrides").deepCopy() : TeamsJson.object());
      }
    }
    return policy;
  }

  private boolean preservesSourcePolicy(JsonNode previous, JsonNode next) {
    if (!previous.isObject() || previous.path("readOnly").asBoolean() && !next.path("readOnly").asBoolean()
        || !policies.retainsLimits(previous.path("limits"), next.path("limits"))) return false;
    for (var tool : next.path("core").properties()) {
      if (!TeamCopies.within(mode(tool.getValue().asString()), mode(previous.path("core").path(tool.getKey()).asString("OFF")))) return false;
    }
    for (var entry : previous.path("tools").properties()) {
      var limits = next.path("tools").get(entry.getKey());
      if (limits != null && !policies.retainsLimits(entry.getValue(), limits)) return false;
    }
    return true;
  }

  /**
   * The connections the copy of grant {@code grantId} made: those its row lists, whatever their own rows say now, and
   * those marked as its.
   */
  private List<ConnectionConfigs.Stored> own(String grantId) {
    java.util.Set<String> listed = listed(copies.copy(grantId).map(TeamCopyEntity::connections).orElse(null));
    return configs.getObject().all().stream().filter(c -> listed.contains(c.id())
        || grantId.equals(TeamCopies.grant(c.config()))).toList();
  }

  /** The ids of the connections an import made, as the copy's row keeps them. */
  private static String ids(JsonNode imported) {
    ArrayNode out = JsonNodeFactory.instance.arrayNode();
    imported.forEach(c -> out.add(c.path("id").asString("")));
    return out.toString();
  }

  private static java.util.Set<String> listed(String ids) {
    java.util.Set<String> out = new java.util.HashSet<>();
    if (ids == null) {
      return out;
    }
    try {
      TeamsJson.MAPPER.readTree(ids).forEach(id -> out.add(id.asString("")));
    } catch (RuntimeException e) {
      // A row whose list doesn't read lists nothing; the markers still find its connections.
    }
    return out;
  }

  /** Why connection {@code connectionId} is a copy's: a copy held here lists it. */
  @Override
  public Optional<String> holder(String connectionId) {
    try {
      for (TeamCopyEntity c : copies.all()) {
        if (listed(c.connections()).contains(connectionId)) {
          return Optional.of("A teammate's copy");
        }
      }
    } catch (RuntimeException e) {
      // The master key isn't there: no row verifies, and nothing is vouched for meanwhile either.
    }
    return Optional.empty();
  }

  /**
   * A package of the grant arrived. Before the copy is added it waits for the person; after, one that changes nothing
   * the person would have to look at again is applied at once, and the rest waits for review.
   */
  private void received(String grantId) {
    changing.lock();
    try {
      TeamGrantEntity g = transfers.receivable(grantId).orElse(null);
      TeamCopyEntity row = g == null ? null : copies.copy(grantId).orElse(null);
      if (row == null || !archives.materializable(g, row) || row.appliedVersion() == null || row.appliedVersion() >= row.shareVersion()) {
        return;
      }
      JsonNode content = content(g, row);
      if (applyQuietly(g, row, content)) {
        log.info("The copy of grant {} took version {} by itself", grantId, row.shareVersion());
      }
      // A later package landed meanwhile: it gets its own turn.
      if (copies.copy(grantId).filter(c -> c.shareVersion() > row.shareVersion()).isPresent()) {
        timer.execute(() -> received(grantId));
      }
    } catch (RuntimeException e) {
      log.warn("A later package of grant {} wasn't applied: {}", grantId, e.toString());
    } finally {
      changing.unlock();
      grants.changed();
    }
  }

  /**
   * Applies {@code content} in place when it only rotates credentials, drops connections or tools, or makes modes
   * stricter: the same connections of the same types with the same settings and reach, and no tool looser than its
   * mode now.
   *
   * @return whether it was applied
   */
  private boolean applyQuietly(TeamGrantEntity g, TeamCopyEntity row, JsonNode content) {
    boolean assigned = ShareAssignments.grant(g) != null;
    Map<String, ConnectionConfigs.Stored> local = new LinkedHashMap<>();
    for (ConnectionConfigs.Stored c : own(g.id())) {
      local.put(c.config().metadata().path(TeamCopies.KEY).path("source").asString(""), c);
    }
    Map<String, JsonNode> incoming = new LinkedHashMap<>();
    content.path("connections").forEach(c -> incoming.put(c.path("id").asString(""), c));
    // A tighter authorization takes effect even when the same package also contains changes awaiting review.
    tx.executeWithoutResult(status -> local.forEach((source, mine) -> {
      JsonNode entry = incoming.get(source);
      var dropped = new java.util.HashSet<>(mine.secretIds().keySet());
      if (entry != null) dropped.removeAll(entry.path("secrets").propertyNames());
      connections.getObject().removeCopyCredentials(mine.id(), g.id(), dropped);
    }));
    for (Map.Entry<String, JsonNode> e : incoming.entrySet()) {
      ConnectionConfigs.Stored mine = local.get(e.getKey());
      if (mine == null || !mine.config().type().equals(e.getValue().path("type").asString(""))) {
        return false;
      }
      JsonNode marker = mine.config().metadata().path(TeamCopies.KEY);
      if (ShareAssignments.grant(g) != null
          && !preservesSourcePolicy(marker.path("sourcePolicy"), sourcePolicy(marker, content, e.getValue()))) return false;
      if (!settingsHash(e.getValue()).equals(marker.path("settings").asString(""))) {
        return false;
      }
      // Every credential the package carries must replace one the copy holds: a new one is a change of settings.
      for (String field : e.getValue().path("secrets").propertyNames()) {
        if (!mine.secretIds().containsKey(field)) {
          return false;
        }
      }
      for (JsonNode tool : e.getValue().path("tools")) {
        Mode mode = mode(tool.path("mode").asString(""));
        String key = local(marker, tool.path("toolKey").asString(""));
        Mode ceiling = key == null ? null : TeamCopies.ceiling(mine.config(), key);
        // An assigned copy follows its administrator's modes, wider ones too, for the tools it holds; a tool it doesn't
        // hold yet comes with the whole update.
        boolean held = key != null && marker.path("ceilings").has(key);
        if (key == null || (assigned ? !held : !TeamCopies.within(mode, ceiling))) {
          return false;
        }
      }
    }
    String reason = "Version " + row.shareVersion() + " of the copy of “" + g.title() + "”";
    tx.executeWithoutResult(status -> {
      for (Map.Entry<String, ConnectionConfigs.Stored> e : local.entrySet()) {
        JsonNode entry = incoming.get(e.getKey());
        ConnectionConfigs.Stored mine = e.getValue();
        if (entry == null) {
          // A connection the source took out of the share goes at once.
          connections.getObject().removeTeamCopy(mine.name(), reason);
          continue;
        }
        for (var field : entry.path("secrets").properties()) {
          if (field.getValue().isString()) {
            secrets.getObject().replace(mine.secretIds().get(field.getKey()), field.getValue().asString()
                .toCharArray(), false, reason);
          }
        }
        ObjectNode marker = (ObjectNode) mine.config().metadata().path(TeamCopies.KEY).deepCopy();
        ObjectNode ceilings = marker.path("ceilings") instanceof ObjectNode o ? o : marker.putObject("ceilings");
        var nextCeilings = TeamsJson.object();
        for (JsonNode tool : entry.path("tools")) {
          String key = local(marker, tool.path("toolKey").asString(""));
          if (key != null && ceilings.has(key)) {
            nextCeilings.put(key, mode(tool.path("mode").asString("")).name());
          }
        }
        if (ShareAssignments.grant(g) != null) {
          // Every tool the copy held keeps a ceiling, Off for one its administrator stopped sharing: sharing it again
          // is then a mode this copy takes by itself, as its administrator decides (the owner's decision of
          // 2026-11-20). A new connection, destination, credential or tool still waits for the host's review.
          var kept = TeamsJson.object();
          ceilings.properties().forEach(c -> kept.put(c.getKey(), Mode.OFF.name()));
          kept.setAll(nextCeilings);
          marker.set("ceilings", kept);
          marker.set("sourcePolicy", sourcePolicy(marker, content, entry));
        } else ceilings.setAll(nextCeilings);
        marker.put("settings", settingsHash(entry));
        connections.getObject().markTeamCopy(mine.config().id(), marker);
      }
      TeamCopyEntity fresh = copies.copy(g.id()).orElseThrow();
      fresh.applied(row.shareVersion(), fresh.endpointId());
      copies.save(fresh);
    });
    narrowModes(g);
    restoreNarrowed(g);
    return true;
  }

  /**
   * The key here of a package's tool {@code key}: a template's tool is named by the template's id, which the import
   * made anew; {@code null} for a template this copy doesn't hold.
   */
  private static String local(JsonNode marker, String key) {
    if (!key.startsWith("tpl:")) {
      return key;
    }
    int end = key.indexOf(':', 4);
    String mine = end < 0 ? null : marker.path("templates").path(key.substring(4, end)).asString(null);
    return mine == null ? null : "tpl:" + mine + key.substring(end);
  }

  /** Every tool of the copy's connections in the stricter of its mode and its ceiling. */
  private void narrowModes(TeamGrantEntity g) {
    TeamCopyEntity row = copies.copy(g.id()).orElse(null);
    EndpointSnapshot s = row == null || row.endpointId() == null ? null : snapshots.uncached(row.endpointId())
        .orElse(null);
    if (s == null) {
      return;
    }
    boolean assigned = ShareAssignments.grant(g) != null;
    Map<String, ObjectNode> markers = new LinkedHashMap<>();
    for (EndpointSnapshot.Pair p : s.pairs()) {
      Mode ceiling = TeamCopies.ceiling(p.config(), p.toolKey());
      if (ceiling != null && p.rowId() != null && !TeamCopies.within(p.storedMode(), ceiling)) {
        try {
          tools.getObject().setMode(s.slug(), p.toolKey(), p.connectionName(), ceiling, null, null, p.rowVersion(),
              "The copy of “" + g.title() + "” changed");
          if (assigned) {
            // The administrator's stricter version put the tool so, not the host: a later, wider one gives it back.
            ObjectNode marker = markers.computeIfAbsent(p.config().id(),
                id -> (ObjectNode) p.config().metadata().path(TeamCopies.KEY).deepCopy());
            ObjectNode narrowed = marker.path("narrowed") instanceof ObjectNode o ? o : marker.putObject("narrowed");
            if (!narrowed.has(p.toolKey())) {
              narrowed.put(p.toolKey(), p.storedMode().name());
            }
          }
        } catch (RuntimeException e) {
          log.warn("Tool {} of the copy of grant {} kept its mode: {}", p.toolKey(), g.id(), e.toString());
        }
      }
    }
    markers.forEach((id, marker) -> connections.getObject().markTeamCopy(id, marker));
  }

  /**
   * Gives back to the tools of an assigned copy what an earlier, stricter version of its administrator took from them
   * ({@link #narrowModes}), as far as their ceiling lets them now: the mode the tool had before, or its ceiling where
   * that is stricter. What the host chose itself stays.
   */
  private void restoreNarrowed(TeamGrantEntity g) {
    if (ShareAssignments.grant(g) == null) {
      return;
    }
    TeamCopyEntity row = copies.copy(g.id()).orElse(null);
    EndpointSnapshot s = row == null || row.endpointId() == null ? null : snapshots.uncached(row.endpointId())
        .orElse(null);
    if (s == null) {
      return;
    }
    Map<String, ObjectNode> markers = new LinkedHashMap<>();
    for (EndpointSnapshot.Pair p : s.pairs()) {
      JsonNode marker = p.config().metadata().path(TeamCopies.KEY);
      JsonNode was = marker.path("narrowed").path(p.toolKey());
      Mode ceiling = TeamCopies.ceiling(p.config(), p.toolKey());
      if (!was.isString() || p.rowId() == null || ceiling == null) {
        continue;
      }
      Mode before = mode(was.asString());
      Mode target = TeamCopies.within(before, ceiling) ? before : ceiling;
      if (target != p.storedMode() && TeamCopies.within(p.storedMode(), target)) {
        try {
          tools.getObject().setMode(s.slug(), p.toolKey(), p.connectionName(), target, null, null, p.rowVersion(),
              "The copy of “" + g.title() + "” changed");
        } catch (RuntimeException e) {
          log.warn("Tool {} of the copy of grant {} wasn't given its mode back: {}", p.toolKey(), g.id(), e.toString());
          continue;
        }
      }
      if (TeamCopies.within(before, ceiling)) {
        ObjectNode next = markers.computeIfAbsent(p.config().id(), id -> (ObjectNode) marker.deepCopy());
        if (next.path("narrowed") instanceof ObjectNode n) {
          n.remove(p.toolKey());
        }
      }
    }
    markers.forEach((id, marker) -> connections.getObject().markTeamCopy(id, marker));
  }

  /** The package's key of a tool whose key here is {@code key}: the inverse of {@link #local}. */
  private static String sourceKey(JsonNode marker, String key) {
    if (!key.startsWith("tpl:")) {
      return key;
    }
    int end = key.indexOf(':', 4);
    if (end < 0) {
      return null;
    }
    String mine = key.substring(4, end);
    for (var e : marker.path("templates").properties()) {
      if (mine.equals(e.getValue().asString(""))) {
        return "tpl:" + e.getKey() + key.substring(end);
      }
    }
    return null;
  }

  /**
   * The grant is about to end: its copy's tools are noted as taken away, before the grant's end stops this home from
   * serving them, so an agent that calls one hears why (a teammate's too, served through a share of the copy).
   */
  private void departing(TeamGrantEntity grant, String reason) {
    if (!"copy".equals(grant.mode()) || !"recipient".equals(grant.role())) {
      return;
    }
    String why = ReceivedGrants.ending(grant, reason);
    own(grant.id()).forEach(c -> departed.getObject().leaving(c.id(), c.name(), why));
  }

  /** The grant ended here: its copy goes whole, and the source's device is told with a signed receipt. */
  private void wipe(TeamGrantEntity grant) {
    if (!"copy".equals(grant.mode()) || !"recipient".equals(grant.role())) {
      return;
    }
    boolean wiped = false;
    changing.lock();
    try {
      String reason = "The copy of “" + grant.title() + "” ended";
      policyChecked.remove(grant.id());
      Optional<TeamCopyEntity> row = copies.copy(grant.id());
      List<ConnectionConfigs.Stored> own = own(grant.id());
      tx.executeWithoutResult(status -> {
        for (ConnectionConfigs.Stored c : own) {
          connections.getObject().removeTeamCopy(c.name(), reason);
        }
        row.map(TeamCopyEntity::endpointId).flatMap(snapshots::uncached).ifPresent(s ->
            endpoints.getObject().removeTeamCopy(s.slug(), reason));
        copies.delete(grant.id());
      });
      wiped = row.isPresent();
    } catch (RuntimeException e) {
      log.error("The copy of grant {} wasn't wiped: {}", grant.id(), e.toString());
    } finally {
      changing.unlock();
    }
    // The source's device hears of it, off the lock: a slow Team Service holds up no other copy. The receipt refers
    // to what ended the grant (docs/teams.md §8): the revocation this home verified, or its approval's own terms.
    Optional<String> refers = grants.endedBy(grant);
    TeamGrantEntity ended = store.grant(grant.id()).orElse(grant);
    if ("lease-lapsed".equals(ended.endReason())) {
      // This computer ended it by itself: the source stops renewing and sending, as for the person's own removal.
      Optional<String> own = tellEnded(ended, "lease-lapsed");
      if (own.isPresent()) {
        refers = own;
      }
    }
    if (wiped && refers.isPresent()) {
      transfers.tell(grant, "wiped", refers.get());
    }
  }

  /** A revocation of {@code g} this device signs, when it is the one the grant was for; its id once it is signed. */
  private Optional<String> tellEnded(TeamGrantEntity g, String code) {
    String device = signedInDevice();
    if (device == null || !device.equals(grants.recipientDevice(g))) {
      return Optional.empty();
    }
    com.gaterook.teams.protocol.Statements.Statement revocation;
    try {
      ObjectNode body = TeamsJson.object().put("share", g.shareId()).put("reason", code);
      body.putArray("grants").add(g.id());
      revocation = com.gaterook.teams.protocol.Statements.sign(accounts.key(),
          com.gaterook.teams.protocol.Statements.Type.REVOCATION, g.orgId(), grants.team(g), body, clock.instant(),
          random);
    } catch (RuntimeException e) {
      log.debug("The end of grant {} wasn't signed here: {}", g.id(), e.toString());
      return Optional.empty();
    }
    try {
      accounts.call("POST", "/v1/revocations", TeamsJson.object().put("revocation", revocation.jws()));
    } catch (RuntimeException e) {
      log.debug("The Team Service wasn't told that grant {} ended here: {}", g.id(), e.toString());
    }
    return Optional.of(revocation.id());
  }

  /** Measures every copy held here against its lease now, as happens every minute. */
  public void measure() {
    enforceAll();
  }

  /**
   * Every copy held here, measured against its lease; and what a copy left behind when its grant is gone or ended (a
   * wipe that failed, a grant row that doesn't verify any more) goes.
   */
  /**
   * The organization's history moved here: a copy whose source stopped being an admin stops at once, before anything
   * else is asked of it, and one whose source is an admin again runs once its lease holds.
   */
  @org.springframework.context.event.EventListener
  public void onOrgChanged(OrgLogs.Changed e) {
    for (TeamGrantEntity g : store.grants("recipient")) {
      if ("copy".equals(g.mode()) && "live".equals(g.state()) && e.org().equals(g.orgId())) {
        try {
          enforce(g);
        } catch (RuntimeException ex) {
          log.warn("The copy of grant {} wasn't checked against the organization's history: {}", g.id(),
              ex.toString());
        }
      }
    }
  }

  private void enforceAll() {
    try {
      boolean held = false;
      for (TeamGrantEntity g : store.grants("recipient")) {
        if ("copy".equals(g.mode()) && "live".equals(g.state())) {
          held = true;
          try {
            enforce(g);
          } catch (RuntimeException e) {
            log.warn("Could not enforce the lease of grant {}", g.id(), e);
          }
        }
      }
      if (held) {
        // Written down, so a restart with the clock turned back starts from it.
        time.persist();
      }
      for (TeamCopyEntity c : copies.all()) {
        if (store.grant(c.grantId()).filter(g -> "live".equals(g.state())).isEmpty()) {
          orphan(c.grantId(), c.endpointId());
        }
      }
      for (ConnectionConfigs.Stored c : configs.getObject().all()) {
        String grant = TeamCopies.grant(c.config());
        if (grant != null && store.grant(grant).filter(g -> "live".equals(g.state())).isEmpty()) {
          orphan(grant, null);
        }
      }
    } catch (RuntimeException e) {
      log.debug("Copies weren't measured against their leases: {}", e.toString());
    }
  }

  /** What a copy of a grant that is gone or ended left behind. */
  private void orphan(String grantId, String endpointId) {
    changing.lock();
    try {
      String reason = "The copy's share ended";
      tx.executeWithoutResult(status -> {
        for (ConnectionConfigs.Stored c : own(grantId)) {
          connections.getObject().removeTeamCopy(c.name(), reason);
        }
        if (endpointId != null) {
          snapshots.uncached(endpointId).ifPresent(s -> endpoints.getObject().removeTeamCopy(s.slug(), reason));
        }
        copies.delete(grantId);
      });
      log.info("What the copy of grant {} left behind was removed", grantId);
    } catch (RuntimeException e) {
      log.warn("What the copy of grant {} left behind wasn't removed: {}", grantId, e.toString());
    } finally {
      changing.unlock();
    }
  }

  /**
   * One copy against its lease, by trusted time: past the approval's end, or with its lease out for longer than the
   * lease's own length, it ends (and is wiped); with its lease out, it serves nothing; with a lease, it runs again.
   */
  private void enforce(TeamGrantEntity grant) {
    TeamGrantEntity g = store.grant(grant.id()).filter(x -> "copy".equals(x.mode()) && "recipient".equals(x.role())
        && "live".equals(x.state())).orElse(null);
    if (g == null) {
      return;
    }
    Instant now = leases.now();
    if (!now.isBefore(g.expiresAt())) {
      grants.end(g, "expired");
      return;
    }
    String device = signedInDevice();
    if (device != null && !device.equals(grants.recipientDevice(g))) {
      // Another account signed in on this home, with a device key of its own: the copy was for the device before.
      grants.end(g, "another-account");
      return;
    }
    if (leases.holds(g)) {
      suspend(g, !transfers.authorizedSource(g));
      return;
    }
    Instant out = g.leaseUntil() == null ? g.createdAt() : g.leaseUntil();
    if (Duration.between(out, now).compareTo(leases.term(g)) > 0) {
      grants.end(g, "lease-lapsed");
      return;
    }
    suspend(g, true);
  }

  /** The device key this home is signed in with, or {@code null} while nobody is. */
  private String signedInDevice() {
    try {
      return accounts.active() ? accounts.key().id() : null;
    } catch (RuntimeException e) {
      return null;
    }
  }

  private void suspend(TeamGrantEntity g, boolean suspended) {
    changing.lock();
    try {
      TeamCopyEntity row = copies.copy(g.id()).orElse(null);
      if (!suspended && !policyChecked.contains(g.id()) && row != null && row.appliedVersion() != null
          && row.appliedVersion() == row.shareVersion() && ShareAssignments.grant(g) != null && archives.materializable(g, row)) {
        restoreSourcePolicies(g, row);
        policyChecked.add(g.id());
      }
      if (row == null || row.appliedVersion() == null || row.suspended() == suspended) {
        return;
      }
      tx.executeWithoutResult(status -> {
        for (ConnectionConfigs.Stored c : own(g.id())) {
          ObjectNode marker = (ObjectNode) c.config().metadata().path(TeamCopies.KEY).deepCopy();
          marker.put("suspended", suspended);
          connections.getObject().markTeamCopy(c.config().id(), marker);
        }
        TeamCopyEntity fresh = copies.copy(g.id()).orElseThrow();
        fresh.suspended(suspended);
        copies.save(fresh);
      });
      log.info(suspended ? "The lease of grant {} ran out: its copy serves nothing until it is renewed"
          : "The lease of grant {} was renewed: its copy runs again", g.id());
      grants.changed();
    } finally {
      changing.unlock();
    }
  }

  /** Upgrades pre-policy markers using the exact locally authenticated package that was applied to the endpoint. */
  private void restoreSourcePolicies(TeamGrantEntity g, TeamCopyEntity row) {
    var missing = own(g.id()).stream().filter(c -> c.verified() && TeamCopies.is(c.config())
        && !TeamCopies.sourcePolicy(c.config()).isObject()).toList();
    if (missing.isEmpty()) return;
    var bundle = content(g, row);
    tx.executeWithoutResult(status -> {
      for (var c : missing) {
        var marker = (ObjectNode) c.config().metadata().path(TeamCopies.KEY).deepCopy();
        for (var entry : bundle.path("connections")) {
          if (!entry.path("id").equals(marker.path("source"))) continue;
          var ceilings = (ObjectNode) marker.path("ceilings");
          var narrowed = TeamsJson.object();
          for (var tool : entry.path("tools")) {
            String key = local(marker, tool.path("toolKey").asString());
            if (key == null || !ceilings.has(key)) continue;
            var current = mode(ceilings.path(key).asString());
            var source = mode(tool.path("mode").asString());
            narrowed.put(key, (TeamCopies.within(current, source) ? current : source).name());
          }
          marker.set("ceilings", narrowed);
          marker.set("sourcePolicy", sourcePolicy(marker, bundle, entry));
          connections.getObject().markTeamCopy(c.id(), marker);
        }
      }
    });
  }

  /**
   * The SHA-256 of what a package says about a connection apart from its credentials and its tools' modes: its type,
   * environment, settings and templates, in a canonical form (keys sorted).
   */
  static String settingsHash(JsonNode entry) {
    ObjectNode facts = JsonNodeFactory.instance.objectNode();
    if (entry != null) {
      facts.set("type", entry.path("type").deepCopy());
      facts.set("env", entry.path("env").deepCopy());
      facts.set("config", entry.path("config").deepCopy());
      facts.set("templates", entry.path("templates").deepCopy());
      facts.set("omitted", entry.path("omittedSecretFields").deepCopy());
    }
    return B64.encode(Hashes.sha256(TeamsJson.MAPPER.writeValueAsString(sorted(facts))
        .getBytes(StandardCharsets.UTF_8)));
  }

  static JsonNode sorted(JsonNode node) {
    if (node instanceof ObjectNode o) {
      ObjectNode out = JsonNodeFactory.instance.objectNode();
      TreeMap<String, JsonNode> members = new TreeMap<>();
      o.properties().forEach(e -> members.put(e.getKey(), sorted(e.getValue())));
      members.forEach(out::set);
      return out;
    }
    if (node instanceof ArrayNode a) {
      ArrayNode out = JsonNodeFactory.instance.arrayNode();
      a.forEach(v -> out.add(sorted(v)));
      return out;
    }
    return node == null ? JsonNodeFactory.instance.nullNode() : node;
  }

  /**
   * How far a connection reaches, as its settings name it: {@code this-computer} (loopback), {@code private-network}
   * (a private, link-local or unqualified address), {@code ssh-tunnel} (through an SSH host), or {@code internet}. A
   * copy runs from this computer's network, so the person sees where before adding it.
   */
  static String reach(JsonNode config) {
    String reach = "internet";
    if (config.path("sshTunnel").isObject() && config.path("sshTunnel").path("enabled").asBoolean(true)) {
      reach = "ssh-tunnel";
    }
    List<String> hosts = new ArrayList<>();
    hosts(config, hosts, 0);
    for (String h : hosts) {
      String r = reachOf(h);
      if (r.equals("this-computer")) {
        return r;
      }
      if (r.equals("private-network")) {
        reach = r;
      }
    }
    return reach;
  }

  /** Keys whose value names where a connection goes: one address, or a list of them. */
  private static final java.util.Set<String> ADDRESS_KEYS = java.util.Set.of("host", "hostname", "server", "address",
      "endpoint", "hosts", "servers", "nodes", "brokers", "contactpoints", "bootstrapservers", "urls", "uris",
      "endpoints", "addresses");

  /**
   * Whether a setting (its key in lower case, without {@code _} and {@code -}) names where a connection goes: a URL
   * ({@code url}, {@code serverUrl}), a list of them ({@code baseUrls}), a host beside its port, an address or a
   * connection string. An SSH {@code knownHosts} list holds the keys of hosts, not where it goes.
   */
  static boolean addressKey(String key) {
    if (key.equals("knownhosts")) {
      return false;
    }
    String one = key.endsWith("s") ? key.substring(0, key.length() - 1) : key;
    return ADDRESS_KEYS.contains(key) || one.endsWith("url") || one.endsWith("uri") || one.endsWith("host")
        || key.endsWith("address") || key.endsWith("addresses") || key.endsWith("connectionstring")
        || key.equals("dsn");
  }

  private static void hosts(JsonNode node, List<String> out, int depth) {
    if (depth > 16 || out.size() > 64 || !(node instanceof ObjectNode o)) {
      if (node instanceof ArrayNode a && depth <= 16) {
        a.forEach(v -> hosts(v, out, depth + 1));
      }
      return;
    }
    for (Iterator<Map.Entry<String, JsonNode>> it = o.properties().iterator(); it.hasNext(); ) {
      Map.Entry<String, JsonNode> e = it.next();
      String key = e.getKey().toLowerCase(Locale.ROOT).replace("_", "").replace("-", "");
      JsonNode v = e.getValue();
      if (addressKey(key) && v.isString()) {
        // A list in one string: "a:9042,b:9042".
        for (String one : v.asString().split(",")) {
          out.add(one);
        }
      } else if (addressKey(key) && v.isArray()) {
        v.forEach(item -> {
          if (item.isString()) {
            out.add(item.asString());
          } else {
            hosts(item, out, depth + 1);
          }
        });
      } else {
        hosts(v, out, depth + 1);
      }
    }
  }

  /** How far one address reaches, read from the text alone: nothing is looked up. */
  static String reachOf(String value) {
    String h = value.strip().toLowerCase(Locale.ROOT);
    int scheme = h.indexOf("://");
    if (scheme >= 0) {
      h = h.substring(scheme + 3);
    }
    for (char end : new char[] {'/', '?', '#'}) {
      int i = h.indexOf(end);
      if (i >= 0) {
        h = h.substring(0, i);
      }
    }
    int at = h.lastIndexOf('@');
    if (at >= 0) {
      h = h.substring(at + 1);
    }
    if (h.startsWith("[")) {
      int close = h.indexOf(']');
      h = close > 0 ? h.substring(1, close) : h.substring(1);
    } else if (h.indexOf(':') == h.lastIndexOf(':') && h.indexOf(':') > 0) {
      h = h.substring(0, h.indexOf(':'));
    }
    while (h.endsWith(".")) {
      h = h.substring(0, h.length() - 1);
    }
    if (h.isEmpty()) {
      return "internet";
    }
    if (h.equals("localhost") || h.endsWith(".localhost")) {
      return "this-computer";
    }
    if (h.matches("[0-9.]+") || h.contains(":")) {
      try {
        java.net.InetAddress a = java.net.InetAddress.ofLiteral(h);
        if (a.isLoopbackAddress() || a.isAnyLocalAddress()) {
          return "this-computer";
        }
        byte[] b = a.getAddress();
        boolean ula = b.length == 16 && (b[0] & 0xfe) == 0xfc;
        boolean cgnat = b.length == 4 && (b[0] & 0xff) == 100 && (b[1] & 0xc0) == 64;
        return a.isSiteLocalAddress() || a.isLinkLocalAddress() || ula || cgnat ? "private-network" : "internet";
      } catch (IllegalArgumentException e) {
        return "private-network";
      }
    }
    if (!h.contains(".") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")
        || h.endsWith(".home.arpa") || h.endsWith(".corp")) {
      return "private-network";
    }
    return "internet";
  }

  private static Mode mode(String name) {
    try {
      return Mode.valueOf(name);
    } catch (IllegalArgumentException e) {
      return Mode.OFF;
    }
  }

  @Override
  public void destroy() {
    timer.shutdownNow();
  }
}
