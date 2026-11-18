package com.gaterook.core.teams.internal;

import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.Connector;
import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.core.connectors.ConnectorRegistry;
import com.gaterook.core.connectors.ConnectorSource;
import com.gaterook.core.connectors.PeerEndpoints;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Component;

/**
 * The connector of each peer endpoint connection (docs/teams.md §7): built over the catalog this home holds for the
 * connection's grant. A connection whose grant doesn't name it back, or has no catalog that verifies, gets nothing
 * here and falls back to the type's bean, which serves no tools.
 *
 * <p>Every new catalog comes with a new connection version, so a connector built for {@code (id, version)} stays
 * right until the version changes; the rows are read and verified once per version, never on the call path. Whether
 * the grant may still be used is asked on every call, by the session.
 */
@Component
public class PeerEndpointSource implements ConnectorSource {

  private record Cached(long version, PeerEndpointConnector connector) {}

  private final PeerEndpointType type;
  private final ShareStore store;
  private final PeerCatalogs catalogs;
  private final RemoteSessions sessions;
  private final ObjectProvider<ConnectorRegistry> registry;
  private final Map<String, Cached> cache = new ConcurrentHashMap<>();

  public PeerEndpointSource(PeerEndpointType type, ShareStore store, PeerCatalogs catalogs, RemoteSessions sessions,
      ObjectProvider<ConnectorRegistry> registry) {
    this.type = type;
    this.store = store;
    this.catalogs = catalogs;
    this.sessions = sessions;
    this.registry = registry;
  }

  /** The type itself is the {@code peer-endpoint} connector bean's. */
  @Override
  public List<ConnectorManifest> types() {
    return List.of();
  }

  @Override
  public Optional<Connector> connectorFor(ConnectionConfig cfg) {
    return connector(cfg).map(c -> c);
  }

  /** The connector of {@code cfg} with what it couldn't publish, when the connection has one. */
  Optional<PeerEndpointConnector> connector(ConnectionConfig cfg) {
    if (!PeerEndpoints.is(cfg.type()) || cfg.id().startsWith("draft-")) {
      return Optional.empty();
    }
    Cached cached = cache.get(cfg.id());
    if (cached != null && cached.version() == cfg.version()) {
      return Optional.of(cached.connector());
    }
    // The grant names its connection under its row MAC: a connection that names a grant doesn't make it its own.
    Optional<TeamGrantEntity> grant = store.grant(cfg.string("/grant")).filter(g -> "recipient".equals(g.role())
        && cfg.id().equals(g.connectionId()));
    Optional<PeerCatalogs.Catalog> catalog = grant.flatMap(catalogs::of);
    if (catalog.isEmpty()) {
      cache.remove(cfg.id());
      return Optional.empty();
    }
    ConnectorRegistry names = registry.getObject();
    PeerEndpointConnector connector = new PeerEndpointConnector(type.manifest(), cfg, grant.get(), catalog.get(),
        sessions, names::reservedProblem);
    cache.put(cfg.id(), new Cached(cfg.version(), connector));
    return Optional.of(connector);
  }

  /** A connection removed or linked to its grant: the next lookup reads the rows again. */
  void forget(String connectionId) {
    cache.remove(connectionId);
  }
}
