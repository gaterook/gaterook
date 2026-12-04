package com.gaterook.core.endpoints;

import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.core.endpoints.internal.persistence.EndpointConnectionRepository;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Comparator;
import java.util.HashSet;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/**
 * Tools that left an endpoint because what brought them ended without the person at this computer asking: a share a
 * teammate gave ended, or the copy of one was wiped (docs/teams.md §7, §8). An agent that calls one, by its name or by
 * its connection, hears why as an error, where it would otherwise hear of an unknown tool or connection: a tool that
 * was taken away reads differently from one that never existed.
 *
 * <p>Kept in memory, for a week at most, and only until another connection of the endpoint publishes that tool or
 * takes that name: the connection that is leaving may still publish its tools for a moment after it is noted.
 */
@Component
public class DepartedTools {

  private static final Logger log = LoggerFactory.getLogger(DepartedTools.class);
  private static final Duration KEPT = Duration.ofDays(7);
  private static final int MOST = 2000;

  private record Key(String endpointId, String name) {}

  /** Which connection left, why and when; {@code seq} orders the notes for the bound on how many are kept. */
  private record Departure(String connectionId, String grantId, String why, Instant at, long seq) {
    boolean matchesPeer(ConnectionConfig cfg) {
      return connectionId.equals(cfg.id()) && grantId != null && grantId.equals(cfg.string("/grant"));
    }
  }

  private final EndpointConnectionRepository wiring;
  private final EndpointSnapshotService snapshots;
  private final ToolCatalog catalogs;
  private final Clock clock;
  private final Map<Key, Departure> tools = new ConcurrentHashMap<>();
  private final Map<Key, Departure> connections = new ConcurrentHashMap<>();
  private final AtomicLong seq = new AtomicLong();

  public DepartedTools(EndpointConnectionRepository wiring, EndpointSnapshotService snapshots, ToolCatalog catalogs,
      Clock clock) {
    this.wiring = wiring;
    this.snapshots = snapshots;
    this.catalogs = catalogs;
    this.clock = clock;
  }

  /**
   * Notes that connection {@code connectionId} ({@code connectionName}) is about to leave every endpoint it is on,
   * with its tools, because {@code why}: what ended and who ended it, a sentence without its full stop. Called before
   * the connection goes, while the endpoints still publish its tools.
   */
  public void leaving(String connectionId, String connectionName, String why) {
    leaving(connectionId, connectionName, why, null);
  }

  /** A peer grant can end while a new revision is taking over its connection. */
  public void leaving(String connectionId, String connectionName, String why, String grantId) {
    try {
      Instant now = clock.instant();
      for (String slug : wiring.findEndpointSlugsByConnectionId(connectionId)) {
        snapshots.bySlug(slug).ifPresent(snapshot -> {
          Departure d = new Departure(connectionId, grantId, why, now, seq.incrementAndGet());
          if (grantId != null && snapshot.connection(connectionName).map(EndpointSnapshot.Wired::config)
              .filter(d::matchesPeer).isEmpty()) return;
          for (ToolCatalog.PublishedTool t : catalogs.forEndpoint(snapshot).tools()) {
            // Only the tools no other connection of the endpoint publishes leave with it.
            if (!t.core() && !t.pairs().isEmpty()
                && t.pairs().stream().allMatch(p -> connectionId.equals(p.config().id()))) {
              tools.put(new Key(snapshot.id(), t.name()), d);
            }
          }
          connections.put(new Key(snapshot.id(), connectionName), d);
        });
      }
      prune(now);
    } catch (RuntimeException e) {
      // Without the note a call of these tools hears of an unknown tool: the connection goes all the same.
      log.warn("The tools of connection {} weren't noted as taken away: {}", connectionName, e.toString());
    }
  }

  /**
   * Connection {@code connectionId} serves again, under a new grant of the same share (docs/teams.md §7): what was
   * noted of it as taken away goes, as it would if another connection brought those tools back.
   */
  public void returned(String connectionId) {
    tools.values().removeIf(d -> d.connectionId().equals(connectionId));
    connections.values().removeIf(d -> d.connectionId().equals(connectionId));
  }

  /** Why tool {@code tool} isn't on endpoint {@code endpointId} any more, when it was taken away, for its agent. */
  public Optional<String> tool(String endpointId, String tool) {
    return tool(endpointId, tool, null);
  }

  /** A call already bound to a peer connection may hear only of that connection's original grant. */
  public Optional<String> tool(String endpointId, String tool, ConnectionConfig bound) {
    return find(tools, new Key(endpointId, tool))
        .filter(d -> bound == null || d.matchesPeer(bound) && stillDeparted(endpointId, tool, bound, d))
        .map(d -> tool + " left this endpoint: " + d.why() + ". Not executed.");
  }

  private boolean stillDeparted(String endpointId, String tool, ConnectionConfig bound, Departure departure) {
    return snapshots.get(endpointId).filter(s -> s.enabled() && !s.blocked() && s.disabledReason(bound.name()) == null)
        .filter(s -> s.connection(bound.name()).map(w -> departure.matchesPeer(w.config())).orElse(true))
        .map(s -> catalogs.forEndpoint(s).tool(tool)
            .map(t -> !t.core() && t.pairs().stream().allMatch(p -> departure.matchesPeer(p.config())))
            .orElse(true)).orElse(false);
  }

  /** Why connection {@code connection} isn't on endpoint {@code endpointId} any more, when it was taken away. */
  public Optional<String> connection(String endpointId, String connection) {
    return find(connections, new Key(endpointId, connection)).map(d -> "Connection " + connection
        + " left this endpoint: " + d.why() + ". Not executed.");
  }

  /**
   * An endpoint's catalog may have changed: a tool or connection name that another connection brings back is no
   * longer taken away. Read on a thread of its own, after the change committed.
   */
  @EventListener
  public void onCatalogInvalidated(EndpointCatalogInvalidated e) {
    if (tools.isEmpty() && connections.isEmpty()) {
      return;
    }
    Set<String> endpoints = new HashSet<>();
    tools.keySet().forEach(k -> endpoints.add(k.endpointId()));
    connections.keySet().forEach(k -> endpoints.add(k.endpointId()));
    if (e.endpointId() != null) {
      endpoints.retainAll(Set.of(e.endpointId()));
    }
    if (endpoints.isEmpty()) {
      return;
    }
    Thread.ofVirtual().name("departed-tools").start(() -> endpoints.forEach(this::recheck));
  }

  private void recheck(String endpointId) {
    try {
      Optional<EndpointSnapshot> snapshot = snapshots.get(endpointId);
      if (snapshot.isEmpty()) {
        // The endpoint is gone: nobody calls it any more.
        tools.keySet().removeIf(k -> k.endpointId().equals(endpointId));
        connections.keySet().removeIf(k -> k.endpointId().equals(endpointId));
        return;
      }
      ToolCatalog.Catalog catalog = catalogs.forEndpoint(snapshot.get());
      tools.entrySet().removeIf(en -> en.getKey().endpointId().equals(endpointId) && catalog.tool(en.getKey().name())
          .filter(t -> t.pairs().stream().anyMatch(p -> !en.getValue().connectionId().equals(p.config().id())))
          .isPresent());
      connections.entrySet().removeIf(en -> en.getKey().endpointId().equals(endpointId) && snapshot.get()
          .connection(en.getKey().name()).filter(w -> !en.getValue().connectionId().equals(w.config().id()))
          .isPresent());
    } catch (RuntimeException ex) {
      log.debug("What left endpoint {} wasn't checked again: {}", endpointId, ex.toString());
    }
  }

  private Optional<Departure> find(Map<Key, Departure> in, Key key) {
    Departure d = in.get(key);
    if (d != null && clock.instant().isAfter(d.at().plus(KEPT))) {
      in.remove(key, d);
      return Optional.empty();
    }
    return Optional.ofNullable(d);
  }

  /** Notes older than a week go, and the oldest beyond the bound. */
  private void prune(Instant now) {
    Instant oldest = now.minus(KEPT);
    tools.values().removeIf(d -> d.at().isBefore(oldest));
    connections.values().removeIf(d -> d.at().isBefore(oldest));
    for (Map<Key, Departure> in : java.util.List.of(tools, connections)) {
      int over = in.size() - MOST;
      if (over > 0) {
        in.entrySet().stream().sorted(Comparator.comparingLong(en -> en.getValue().seq())).limit(over)
            .map(Map.Entry::getKey).toList().forEach(in::remove);
      }
    }
  }
}
