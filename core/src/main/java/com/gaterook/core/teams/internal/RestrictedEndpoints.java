package com.gaterook.core.teams.internal;

import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.ToolDefinition;
import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.connectors.PeerEndpoints;
import com.gaterook.core.endpoints.CoreTools;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.policy.PairView;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.BiPredicate;
import org.springframework.stereotype.Component;

/**
 * The shared endpoint as a teammate's call sees it (docs/teams.md §7): only the pairs the host shares, each worded for
 * the connections it is shared on, only their connections, of the gateway's own tools only discovery, and none of the
 * instructions the host wrote for its own agents. It is never published, never reachable through the tunnel or OAuth.
 *
 * <p>While the host approves ({@code approvals = host}), each pair runs in the stricter of the endpoint's own mode
 * and the share's ceiling (Bypass never in production), so the share widens nothing: a pair the endpoint turned Off
 * or removed stays out, and a pair it holds in Approval stays in Approval. When only the recipient approves
 * ({@code approvals = recipient}), the host holds no call back: a tool that only reads runs its reads, and every
 * other shared pair runs as it arrives, because the recipient's GateRook asked its own person first; the catalog
 * names those tools ({@link #recipientApproved}), and a call of one that doesn't say so is refused. Policy denials,
 * limits, masking and the audit apply either way.
 *
 * <p>The mode a call is decided by is the one in the pair's {@link PairView}, so the view is rebuilt with the
 * effective mode: the policy engine and the call handler then see the same mode.
 */
@Component
public class RestrictedEndpoints {

  /**
   * A restricted snapshot stays the same object while its share row and the endpoint's snapshot stay the same. One
   * that serves a copy on is never kept: the host role it rests on may end at any moment, and each call asks again.
   */
  private record Cached(EndpointSnapshot source, long shareVersion, EndpointSnapshot restricted) {}

  private final EndpointSnapshotService snapshots;
  private final ShareStore shares;
  private final Map<String, Cached> cache = new ConcurrentHashMap<>();
  /** Whether a copy this home received is served on for a share: the host's rule (docs/teams.md §6). */
  private volatile BiPredicate<TeamShareEntity, ConnectionConfig> servesCopy = (s, c) -> false;

  public RestrictedEndpoints(EndpointSnapshotService snapshots, ShareStore shares) {
    this.snapshots = snapshots;
    this.shares = shares;
  }

  /** Who decides whether a copy this home received is served on for a share: the host's rule. */
  public void servingCopies(BiPredicate<TeamShareEntity, ConnectionConfig> rule) {
    this.servesCopy = rule;
    cache.clear();
  }

  /** The restricted endpoint of {@code share}, or empty when its endpoint is gone or moved to another environment. */
  public Optional<EndpointSnapshot> forShare(TeamShareEntity share) {
    if (share.endpointId() == null) {
      cache.remove(share.id());
      return Optional.empty();
    }
    Optional<EndpointSnapshot> source = snapshots.get(share.endpointId());
    if (source.isEmpty()) {
      cache.remove(share.id());
      return Optional.empty();
    }
    return resolve(source.get(), share, true);
  }

  /** Display permissions for the supplied share row without populating or reading the call path's cache. */
  public Optional<EndpointSnapshot> describe(EndpointSnapshot source, TeamShareEntity share) {
    return resolve(source, share, false);
  }

  /** Catalogs can be computed for a proposed edit that still has the persisted row's version. */
  Optional<EndpointSnapshot> forCatalog(TeamShareEntity share) {
    return share.endpointId() == null ? Optional.empty()
        : snapshots.get(share.endpointId()).flatMap(source -> describe(source, share));
  }

  private Optional<EndpointSnapshot> resolve(EndpointSnapshot source, TeamShareEntity share, boolean cacheForCalls) {
    var assignment = ShareAssignments.offer(share);
    if (assignment != null && assignment.parentGrant() == null && !share.id().equals(assignment.root())) {
      var root = shares.share(assignment.root()).filter(r -> "active".equals(r.state())
          && share.endpointId().equals(r.endpointId()) && assignment.equals(ShareAssignments.offer(r)));
      return root.flatMap(r -> restrict(source, r, servesCopy)).flatMap(s -> restrict(s, share, servesCopy))
          .map(s -> worded(source, s));
    }
    if (!cacheForCalls) return restrict(source, share, servesCopy).map(s -> worded(source, s));
    Cached c = cache.get(share.id());
    if (c != null && c.source() == source && c.shareVersion() == share.version()) {
      return Optional.of(c.restricted());
    }
    Optional<EndpointSnapshot> restricted = restrict(source, share, servesCopy).map(s -> worded(source, s));
    // An endpoint that holds a copy is served on only while its host role stands: its view is never kept.
    if (restricted.isPresent() && !source.holdsCopies()) {
      cache.put(share.id(), new Cached(source, share.version(), restricted.get()));
    } else {
      cache.remove(share.id());
    }
    return restricted;
  }

  /** Forgets the restricted endpoint of a share that ended. */
  public void forget(String shareId) {
    cache.remove(shareId);
  }

  /**
   * How much a mode lets run without a person: Off nothing at all, Approval nothing without approval, Read only reads,
   * Bypass everything (the policy engine's own meaning of the modes, not their declaration order).
   */
  public static int permissiveness(Mode mode) {
    return switch (mode) {
      case OFF -> 0;
      case APPROVAL -> 1;
      case READ_ONLY -> 2;
      case BYPASS -> 3;
    };
  }

  /** The stricter of the endpoint's own mode of a pair and the share's ceiling; never Bypass in production. */
  static Mode effective(Mode pair, Mode ceiling, boolean prod) {
    Mode cap = prod && ceiling == Mode.BYPASS ? Mode.APPROVAL : ceiling;
    return permissiveness(pair) <= permissiveness(cap) ? pair : cap;
  }

  /**
   * Whether the share leaves approvals to the recipient on this endpoint: the share says so, and the endpoint is
   * neither production nor read only (where the host's own modes stay). A copy's calls never reach this home: its
   * package carries the modes a teammate's call gets as the host approves (docs/teams.md §8), and the recipient's
   * GateRook asks its own person for what they hold in Approval.
   */
  public static boolean recipientApproves(TeamShareEntity share, EndpointSnapshot endpoint) {
    // A copy an admin gave this computer runs under its own modes and ceilings: who approves isn't the teammate.
    return "recipient".equals(share.approvals()) && !"copy".equals(share.mode()) && !endpoint.readOnly()
        && !"prod".equals(share.env()) && !endpoint.holdsCopies();
  }

  /**
   * The tools of a restricted endpoint whose calls run here without this home's person, because the recipient's
   * GateRook asks its own: every tool with a pair that runs as it arrives, and of the gateway's own tools the ones
   * that could run such a pair by its name. Empty while the host approves.
   */
  public static java.util.SortedSet<String> recipientApproved(TeamShareEntity share, EndpointSnapshot restricted) {
    java.util.SortedSet<String> names = new java.util.TreeSet<>();
    if (!recipientApproves(share, restricted)) {
      return names;
    }
    boolean reads = false;
    for (EndpointSnapshot.Pair p : restricted.pairs()) {
      if (p.mode() == Mode.BYPASS) {
        names.add(p.tool().name());
        reads |= !p.tool().mutating();
      }
    }
    if (!names.isEmpty()) {
      names.add(CoreTools.CALL_TOOL);
      if (reads) {
        // call_read_tool runs a tool that says it only reads: one of those runs unattended here.
        names.add(CoreTools.CALL_READ_TOOL);
      }
    }
    return names;
  }

  /** {@link #restrict(EndpointSnapshot, TeamShareEntity, BiPredicate)} that serves no copy on. */
  public static Optional<EndpointSnapshot> restrict(EndpointSnapshot s, TeamShareEntity share) {
    return restrict(s, share, (x, c) -> false);
  }

  public static Optional<EndpointSnapshot> restrict(EndpointSnapshot s, TeamShareEntity share,
      BiPredicate<TeamShareEntity, ConnectionConfig> servesCopy) {
    if (!s.env().name().toLowerCase(Locale.ROOT).equals(share.env())) {
      return Optional.empty();
    }
    boolean prod = "prod".equals(share.env());
    // On a read-only endpoint nothing changes data whoever approves, so the host's own modes stay. In production
    // the host always approves: a share is refused that setting when it is made or changed, and a row that carries
    // it anyway gets the host's modes here.
    boolean recipientApproves = recipientApproves(share, s);
    // Outside production, a share that follows its endpoint takes in tools and connections added later.
    boolean follows = "auto".equals(share.updates()) && !prod;
    var distribution = ShareAssignments.offer(share);
    String parent = distribution == null ? null : distribution.parentGrant();
    List<ShareStore.Pair> decided = ShareStore.pairs(share.pairs());
    // A connection the share left out for good: none of its tools serves, whatever the share follows.
    Set<String> left = ShareStore.leftOut(decided);
    Map<String, Boolean> served = new java.util.HashMap<>();
    List<EndpointSnapshot.Pair> pairs = new ArrayList<>();
    Set<String> connections = new HashSet<>();
    for (EndpointSnapshot.Pair p : s.pairs()) {
      if (p.mode() == Mode.OFF || left.contains(p.config().id())
          || parent != null && !parent.equals(com.gaterook.core.connectors.TeamCopies.grant(p.config()))) {
        continue;
      }
      if (PeerEndpoints.is(p.config().type()) || com.gaterook.core.connectors.TeamCopies.is(p.config())
          && !served.computeIfAbsent(p.config().id(), id -> servesCopy.test(share, p.config()))) {
        // Grants don't chain: what a teammate shared with this home, by remote access or as a copy, is never served
        // to another teammate; but for a copy its host serves to the team it was given for (§6).
        continue;
      }
      Optional<ShareStore.Pair> o = decided.stream().filter(x -> x.connectionId().equals(p.config().id())
          && x.tool().equals(p.tool().name())).findFirst();
      Mode ceiling;
      if (o.isPresent()) {
        ceiling = o.get().ceiling();
      } else if (follows) {
        // New since the host chose: reads run as on the host, anything that changes data waits for approval.
        ceiling = Mode.READ_ONLY;
      } else {
        continue;
      }
      if (ceiling == Mode.OFF) {
        continue;
      }
      Mode mode;
      if (recipientApproves) {
        if (p.held() != null) {
          // A definition the host hasn't reviewed since it changed runs for nobody without the host.
          continue;
        }
        // An explicit Approval on a read is delegated too. A temporary bypass belongs only to the host.
        boolean onlyReads = !p.tool().mutating() && p.bypassUntil() == null
            && (p.mode() == Mode.READ_ONLY || p.mode() == Mode.BYPASS && readOnlyHolds(p));
        mode = onlyReads ? Mode.READ_ONLY : Mode.BYPASS;
      } else {
        // A temporary Bypass is the host's decision about its own agents for a short while: for teammates the pair
        // counts as Approval meanwhile, the strictest mode it could have without it.
        Mode own = p.bypassUntil() != null ? Mode.APPROVAL : p.mode();
        mode = effective(own, ceiling, prod);
        if (mode == Mode.READ_ONLY && mode != p.mode() && !readOnlyHolds(p)) {
          mode = Mode.APPROVAL;
        }
      }
      if (mode == Mode.OFF) {
        continue;
      }
      pairs.add(mode == p.mode() && p.bypassUntil() == null ? p : withMode(p, mode, p.tool()));
      connections.add(p.config().id());
    }
    List<EndpointSnapshot.Wired> wired = s.connections().stream()
        .filter(w -> connections.contains(w.config().id())).toList();
    List<EndpointSnapshot.CorePair> core = s.coreTools().stream()
        .filter(c -> CoreTools.FOR_TEAM_PEERS.contains(c.tool())).toList();
    // What the host wrote for its own agents stays theirs: a teammate gets the instructions of what is shared.
    return Optional.of(new EndpointSnapshot(s.id(), s.slug(), s.description(), s.env(), s.readOnly(), s.enabled(),
        null, s.settings(), false, false, s.riskDismissed(), s.version(), wired, List.copyOf(pairs), core,
        s.blockedReason()));
  }

  /**
   * {@code restricted} with each tool worded for the connections the share offers it on: a connector words a tool for
   * every connection of its type on the endpoint (their names, regions, accounts, runbooks). A tool offered on every
   * connection of its type on {@code source} keeps its definition; a pair whose definition can't be worded so is left
   * out.
   */
  private EndpointSnapshot worded(EndpointSnapshot source, EndpointSnapshot restricted) {
    Map<String, Set<String>> offeredOn = new java.util.HashMap<>();
    for (EndpointSnapshot.Pair p : restricted.pairs()) {
      offeredOn.computeIfAbsent(p.toolKey(), k -> new HashSet<>()).add(p.config().id());
    }
    Map<Set<String>, Map<String, Map<String, ToolDefinition>>> definitions = new java.util.HashMap<>();
    List<EndpointSnapshot.Pair> pairs = new ArrayList<>();
    for (EndpointSnapshot.Pair p : restricted.pairs()) {
      Set<String> on = offeredOn.get(p.toolKey());
      if (source.connections().stream().noneMatch(w -> !on.contains(w.config().id())
          && w.config().type().equals(p.config().type()))) {
        pairs.add(p);
        continue;
      }
      ToolDefinition tool = definitions.computeIfAbsent(on, ids -> snapshots.definitions(restricted, ids))
          .getOrDefault(p.config().id(), Map.of()).get(p.toolKey());
      if (tool != null) {
        pairs.add(withMode(p, p.mode(), tool));
      }
    }
    return new EndpointSnapshot(restricted.id(), restricted.slug(), restricted.description(), restricted.env(),
        restricted.readOnly(), restricted.enabled(), restricted.instructions(), restricted.settings(),
        restricted.published(), restricted.oauthEnabled(), restricted.riskDismissed(), restricted.version(),
        restricted.connections(), List.copyOf(pairs), restricted.coreTools(), restricted.blockedReason());
  }

  /**
   * Whether Read only may be given to a pair the endpoint itself holds in Bypass: as when a person sets Read only,
   * the tool must allow that mode, and annotations declared by a plugin or an MCP server must have been confirmed.
   */
  private static boolean readOnlyHolds(EndpointSnapshot.Pair p) {
    return p.tool().readOnlyModeAllowed() && (p.declaredBy() == null || p.readOnlyConfirmed());
  }

  /**
   * The pair in a stricter mode, or with a definition worded for fewer connections: the policy view carries the same
   * mode and definition, and a temporary Bypass doesn't carry over.
   */
  private static EndpointSnapshot.Pair withMode(EndpointSnapshot.Pair p, Mode mode, ToolDefinition tool) {
    PairView v = p.view();
    PairView view = v == null ? null : new PairView(v.endpointId(), v.endpointSlug(), v.endpointEnv(),
        v.endpointReadOnly(), v.connectionId(), v.connectionName(), v.connectionEnv(), v.manifest(), tool,
        v.toolKey(), mode, v.endpointLimits(), v.overrides());
    return new EndpointSnapshot.Pair(p.rowId(), p.rowVersion(), p.toolKey(), tool, p.manifest(), p.config(), mode,
        p.storedMode(), p.overrides(), p.declaredBy(), p.readOnlyConfirmed(), p.provenanceVersion(), p.template(),
        view, p.contributions(), null, p.held());
  }
}
