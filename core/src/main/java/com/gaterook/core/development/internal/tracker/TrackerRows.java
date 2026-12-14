package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.internal.persistence.DevelopmentScopeEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentScopeRepository;
import com.gaterook.core.development.internal.persistence.TrackerConnectionEntity;
import com.gaterook.core.development.internal.persistence.TrackerConnectionRepository;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.RowMac;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * MACs of {@code tracker_connection} and {@code development_scope} rows (ARCHITECTURE.md §4). A connection's name, kind,
 * address, account and settings decide where its token is sent; a scope's folder and branch decide where work happens.
 * A row edited outside the core no longer verifies and is refused (fail closed), and reported once as "changed outside
 * GateRook". Every write signs again after the flush that settled the version.
 */
@Component
public class TrackerRows {

  static final String CONNECTION_TABLE = "tracker_connection";
  static final String SCOPE_TABLE = "development_scope";

  private final RowMac rowMac;
  private final TrackerConnectionRepository connections;
  private final DevelopmentScopeRepository scopes;
  private final IntegrityAlerts alerts;

  public TrackerRows(RowMac rowMac, TrackerConnectionRepository connections, DevelopmentScopeRepository scopes,
      IntegrityAlerts alerts) {
    this.rowMac = rowMac;
    this.connections = connections;
    this.scopes = scopes;
    this.alerts = alerts;
  }

  /** Saves and signs a connection this transaction created or verified. */
  public TrackerConnectionEntity saveSigned(TrackerConnectionEntity row) {
    TrackerConnectionEntity saved = connections.saveAndFlush(row);
    saved.setMac(rowMac.sign(CONNECTION_TABLE, saved.getId(), saved.getVersion(), fields(saved)));
    return connections.saveAndFlush(saved);
  }

  /** Whether the row is as the core wrote it; one that isn't is reported once. */
  public boolean verify(TrackerConnectionEntity row) {
    boolean ok = rowMac.verify(CONNECTION_TABLE, row.getId(), row.getVersion(), fields(row), row.getMac());
    if (!ok) {
      alerts.report("tracker-connection", row.getId(), row.getName(), "ticket system connection row");
    }
    return ok;
  }

  public DevelopmentScopeEntity saveSigned(DevelopmentScopeEntity row) {
    DevelopmentScopeEntity saved = scopes.saveAndFlush(row);
    saved.setMac(rowMac.sign(SCOPE_TABLE, scopeId(saved), saved.getVersion(), fields(saved)));
    return scopes.saveAndFlush(saved);
  }

  public boolean verify(DevelopmentScopeEntity row) {
    boolean ok = rowMac.verify(SCOPE_TABLE, scopeId(row), row.getVersion(), fields(row), row.getMac());
    if (!ok) {
      alerts.report("development-scope", scopeId(row), row.getScopeKey(), "development scope row");
    }
    return ok;
  }

  public void forget(String connectionId) {
    alerts.resolve("tracker-connection", connectionId);
  }

  /** The connection id has a fixed shape ({@code tk_} and 12 characters), so joining it to the key is unambiguous. */
  private static String scopeId(DevelopmentScopeEntity row) {
    return row.getConnectionId() + ":" + row.getScopeKey();
  }

  private JsonNode fields(TrackerConnectionEntity row) {
    ObjectNode f = rowMac.fields();
    f.put("kind", row.getKind());
    f.put("name", row.getName());
    f.put("baseUrl", row.getBaseUrl());
    f.put("deployment", row.getDeployment());
    f.put("login", row.getLogin());
    f.put("accountId", row.getAccountId());
    f.set("settings", rowMac.tree(row.getSettings()));
    f.put("connectedAt", row.getConnectedAt().toEpochMilli());
    return f;
  }

  private JsonNode fields(DevelopmentScopeEntity row) {
    ObjectNode f = rowMac.fields();
    f.put("connectionId", row.getConnectionId());
    f.put("scopeKey", row.getScopeKey());
    f.put("folder", row.getFolder());
    // A single-folder row retains the exact MAC input it had before additional folders were supported.
    if (row.getAdditionalFolders() != null) {
      f.put("additionalFolders", row.getAdditionalFolders());
    }
    f.put("baseBranch", row.getBaseBranch());
    f.put("defaultAgent", row.getDefaultAgent());
    f.put("defaultAccountId", row.getDefaultAccountId());
    // Rules for agents go into every new run's first message. A row without them keeps its earlier MAC input too.
    if (row.getRules() != null) {
      f.put("rules", row.getRules());
    }
    // Delivery workflows go to an agent with each staging or production request; the same holds for a row without them.
    if (row.getDeliveryWorkflows() != null) {
      f.put("deliveryWorkflows", row.getDeliveryWorkflows());
    }
    return f;
  }
}
