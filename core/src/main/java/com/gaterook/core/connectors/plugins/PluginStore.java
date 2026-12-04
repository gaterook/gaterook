package com.gaterook.core.connectors.plugins;

import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.core.connectors.ManifestCodec;
import com.gaterook.core.connectors.internal.persistence.PluginEntity;
import com.gaterook.core.connectors.internal.persistence.PluginRepository;
import com.gaterook.core.connectors.internal.persistence.PluginState;
import com.gaterook.core.platform.CanonicalJson;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.LegacyRows;
import com.gaterook.core.platform.RowMac;
import com.gaterook.plugin.protocol.PluginManifest;
import java.util.List;
import java.util.Optional;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * The {@code plugin} table behind a MAC (ARCHITECTURE.md §4): the row carries the installed version, where the JAR came
 * from, its SHA-256 and its stored manifest, signed with {@link RowMac} over the fields that matter for safety. A row
 * that doesn't verify ("Changed outside GateRook") is reported and treated as absent until a person reviews it, so
 * a JAR swapped on disk or a state flipped in the file can't make the core load it.
 *
 * <p>The MAC covers the stored manifest of every row (a module's since V93, a plugin's since V94): the registry
 * publishes a plugin's tools with the default modes and risk of that manifest and opens the hosts and TCP targets it
 * lists, without starting the host. A plugin's row from before V94 is signed again once, by the start that applies
 * the migration ({@link LegacyRows}); after it, a row whose MAC leaves the manifest out no longer verifies.
 */
@Component
public class PluginStore implements LegacyRows {

  static final String TABLE = "plugin";

  private final PluginRepository repository;
  private final RowMac rowMac;
  private final IntegrityAlerts alerts;
  private final JsonMapper json;

  PluginStore(PluginRepository repository, RowMac rowMac, IntegrityAlerts alerts, JsonMapper json) {
    this.repository = repository;
    this.rowMac = rowMac;
    this.alerts = alerts;
    this.json = json;
  }

  PluginRepository repository() {
    return repository;
  }

  /** Every installed row that verifies; a row that doesn't is reported and left out. */
  List<PluginEntity> verifiedAll() {
    List<PluginEntity> out = new java.util.ArrayList<>();
    for (PluginEntity row : repository.findAll()) {
      if (verify(row)) {
        out.add(row);
      } else {
        alerts.report("plugin", row.getId(), row.getId(), "plugin row");
      }
    }
    return List.copyOf(out);
  }

  Optional<PluginEntity> find(String id) {
    return repository.findById(id).filter(row -> {
      if (verify(row)) {
        return true;
      }
      alerts.report("plugin", id, id, "plugin row");
      return false;
    });
  }

  /** The stored manifest of a plugin, as the registry and {@code tools/list} use it (no host started). */
  ConnectorManifest manifest(PluginEntity row) {
    JsonNode tree = rowMac.tree(row.getManifest());
    return ManifestCodec.read(tree);
  }

  /**
   * The stored manifest of a connector module: its own manifest, with every connector type it adds. The row MAC
   * covers it, so the types, tools and default modes the core publishes are the ones that were installed.
   *
   * @throws IllegalStateException when the stored manifest isn't a module's (the row doesn't verify either)
   */
  PluginManifest moduleManifest(PluginEntity row) {
    try {
      PluginManifest manifest = PluginManifest.parse(rowMac.tree(row.getManifest()));
      if (!manifest.module()) {
        throw new IllegalStateException(row.getId() + " isn't stored as a connector module");
      }
      return manifest;
    } catch (PluginManifest.InvalidManifest e) {
      throw new IllegalStateException("The stored manifest of " + row.getId() + " can't be read: " + e.getMessage());
    }
  }

  /** A module's manifest as its row stores it. */
  @SuppressWarnings("unchecked")
  java.util.Map<String, Object> map(PluginManifest module) {
    return json.treeToValue(module.raw(), java.util.Map.class);
  }

  void sign(PluginEntity row) {
    row.setMac(rowMac.sign(TABLE, row.getId(), row.getVersion(), macFields(row, true)));
    repository.saveAndFlush(row);
  }

  boolean verify(PluginEntity row) {
    return rowMac.verify(TABLE, row.getId(), row.getVersion(), macFields(row, true), row.getMac());
  }

  @Override
  public String migration() {
    return "94";
  }

  /**
   * Signs a plugin's row again, with its manifest, when its MAC is the one an older version wrote: over every field
   * but the manifest, which that version stored unsigned. As with every row from before its MAC, what is there at
   * the upgrade is taken as it is; an edit of the manifest after this start is one no MAC covers any more.
   */
  @Override
  public String signLegacyRows() {
    int signed = 0;
    for (PluginEntity row : repository.findAll()) {
      if (!row.isModule() && !verify(row) && rowMac.verify(TABLE, row.getId(), row.getVersion(),
          macFields(row, false), row.getMac())) {
        sign(row);
        signed++;
      }
    }
    return signed == 0 ? null : signed + (signed == 1 ? " plugin" : " plugins");
  }

  /** @param manifest {@code false} only for the field set of a plugin's row from before V94 */
  private JsonNode macFields(PluginEntity row, boolean manifest) {
    ObjectNode f = rowMac.fields();
    f.put("currentVersion", row.getCurrentVersion());
    f.put("previousVersion", row.getPreviousVersion());
    f.put("state", row.getState().name());
    f.put("signed", row.isSigned());
    f.put("source", row.getSource().name());
    f.put("sha256", row.getSha256());
    f.put("sizeBytes", row.getSizeBytes());
    f.put("catalogEntry", row.getCatalogEntry());
    // Since V50: absent from rows signed before it, so they still verify.
    if (row.getPreviousSha256() != null) {
      f.put("previousSha256", row.getPreviousSha256());
    }
    // Since V93 only for a module: the flag itself, which says its connectors are trusted as the built-in ones are.
    if (row.isModule()) {
      f.put("module", true);
    }
    // A module's since V93, a plugin's since V94: the manifest decides what the core publishes and opens (tools,
    // default modes, risk, the hosts and TCP targets the egress lets through).
    if (manifest || row.isModule()) {
      f.put("manifestSha256", CanonicalJson.sha256Hex(rowMac.tree(row.getManifest())));
    }
    return f;
  }

  @SuppressWarnings("unchecked")
  java.util.Map<String, Object> map(ConnectorManifest manifest) {
    return json.treeToValue(ManifestCodec.write(manifest), java.util.Map.class);
  }

  boolean isState(PluginEntity row, PluginState state) {
    return row.getState() == state;
  }
}
