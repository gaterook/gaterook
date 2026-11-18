package com.gaterook.core.endpoints;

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
 * <p>Kept in memory, for a week at most, and only while the endpoint doesn't publish that tool or connection again.
 */
@Component
public class DepartedTools {

  private static final Logger log = LoggerFactory.getLogger(DepartedTools.class);
  private static final Duration KEPT = Duration.ofDays(7);
  private static final int MOST = 2000;

  private record Key(String endpointId, String name) {}

  /** Why it left, and when: {@code seq} orders it against the catalog changes that may bring the name back. */
  private record Departure(String why, Instant at, long seq) {}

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
    try {
      Instant now = clock.instant();
      for (String slug : wiring.findEndpointSlugsByConnectionId(connectionId)) {
        snapshots.bySlug(slug).ifPresent(snapshot -> {
          Departure d = new Departure(why, now, seq.incrementAndGet());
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

  /** Why tool {@code tool} isn't on endpoint {@code endpointId} any more, when it was taken away, for its agent. */
  public Optional<String> tool(String endpointId, String tool) {
    return find(tools, new Key(endpointId, tool)).map(d -> tool + " left this endpoint when " + d.why()
        + ". Nothing ran.");
  }

  /** Why connection {@code connection} isn't on endpoint {@code endpointId} any more, when it was taken away. */
  public Optional<String> connection(String endpointId, String connection) {
    return find(connections, new Key(endpointId, connection)).map(d -> "Connection " + connection
        + " left this endpoint when " + d.why() + ". Nothing ran.");
  }

  /**
   * An endpoint's catalog may have changed: what it publishes again is no longer taken away. Read on a thread of its
   * own, after the change committed; a note made after this change is left to the next one.
   */
  @EventListener
  public void onCatalogInvalidated(EndpointCatalogInvalidated e) {
    if (tools.isEmpty() && connections.isEmpty()) {
      return;
    }
    long upTo = seq.incrementAndGet();
    Set<String> endpoints = new HashSet<>();
    tools.keySet().forEach(k -> endpoints.add(k.endpointId()));
    connections.keySet().forEach(k -> endpoints.add(k.endpointId()));
    if (e.endpointId() != null) {
      endpoints.retainAll(Set.of(e.endpointId()));
    }
    if (endpoints.isEmpty()) {
      return;
    }
    Thread.ofVirtual().name("departed-tools").start(() -> endpoints.forEach(id -> recheck(id, upTo)));
  }

  private void recheck(String endpointId, long upTo) {
    try {
      Optional<EndpointSnapshot> snapshot = snapshots.get(endpointId);
      if (snapshot.isEmpty()) {
        // The endpoint is gone: nobody calls it any more.
        tools.entrySet().removeIf(en -> en.getKey().endpointId().equals(endpointId) && en.getValue().seq() < upTo);
        connections.entrySet().removeIf(en -> en.getKey().endpointId().equals(endpointId)
            && en.getValue().seq() < upTo);
        return;
      }
      ToolCatalog.Catalog catalog = catalogs.forEndpoint(snapshot.get());
      tools.entrySet().removeIf(en -> en.getKey().endpointId().equals(endpointId) && en.getValue().seq() < upTo
          && catalog.tool(en.getKey().name()).isPresent());
      connections.entrySet().removeIf(en -> en.getKey().endpointId().equals(endpointId) && en.getValue().seq() < upTo
          && snapshot.get().connection(en.getKey().name()).isPresent());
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
