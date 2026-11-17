package com.gaterook.core.teams.internal;

import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.endpoints.CoreTools;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.Set;
import org.springframework.stereotype.Component;

/**
 * The shared endpoint as a teammate's call sees it (docs/teams.md §7): only the share's (connection, tool) pairs, each
 * at most its ceiling (Bypass never in production), only their connections, and of the gateway's own tools only
 * discovery. It is never published, never reachable through the tunnel or OAuth, and it widens nothing: a pair the
 * endpoint turned Off or removed stays out whatever the share says.
 */
@Component
public class RestrictedEndpoints {

  private final EndpointSnapshotService snapshots;

  public RestrictedEndpoints(EndpointSnapshotService snapshots) {
    this.snapshots = snapshots;
  }

  /** The restricted endpoint of {@code share}, or empty when its endpoint is gone or moved to another environment. */
  public Optional<EndpointSnapshot> forShare(TeamShareEntity share) {
    if (share.endpointId() == null) {
      return Optional.empty();
    }
    return snapshots.get(share.endpointId()).flatMap(s -> restrict(s, share));
  }

  static Optional<EndpointSnapshot> restrict(EndpointSnapshot s, TeamShareEntity share) {
    if (!s.env().name().toLowerCase(Locale.ROOT).equals(share.env())) {
      return Optional.empty();
    }
    boolean prod = "prod".equals(share.env());
    List<ShareStore.Pair> offered = ShareStore.pairs(share.pairs());
    List<EndpointSnapshot.Pair> pairs = new ArrayList<>();
    Set<String> connections = new HashSet<>();
    for (EndpointSnapshot.Pair p : s.pairs()) {
      Optional<ShareStore.Pair> o = offered.stream().filter(x -> x.connectionId().equals(p.config().id())
          && x.tool().equals(p.tool().name())).findFirst();
      if (o.isEmpty()) {
        continue;
      }
      Mode ceiling = o.get().ceiling();
      if (prod && ceiling == Mode.BYPASS) {
        ceiling = Mode.APPROVAL;
      }
      Mode mode = p.mode().ordinal() <= ceiling.ordinal() ? p.mode() : ceiling;
      if (mode == Mode.OFF) {
        continue;
      }
      pairs.add(mode == p.mode() ? p : new EndpointSnapshot.Pair(p.rowId(), p.rowVersion(), p.toolKey(), p.tool(),
          p.manifest(), p.config(), mode, p.storedMode(), p.overrides(), p.declaredBy(), p.readOnlyConfirmed(),
          p.provenanceVersion(), p.template(), p.view(), p.contributions(), null, p.held()));
      connections.add(p.config().id());
    }
    List<EndpointSnapshot.Wired> wired = s.connections().stream()
        .filter(w -> connections.contains(w.config().id())).toList();
    List<EndpointSnapshot.CorePair> core = s.coreTools().stream()
        .filter(c -> CoreTools.FOR_TEAM_PEERS.contains(c.tool())).toList();
    return Optional.of(new EndpointSnapshot(s.id(), s.slug(), s.description(), s.env(), s.readOnly(), s.enabled(),
        s.instructions(), s.settings(), false, false, s.riskDismissed(), s.version(), wired, List.copyOf(pairs), core,
        s.blockedReason()));
  }
}
