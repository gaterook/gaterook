package com.gaterook.core.connectors.plugins;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.connectors.internal.persistence.PluginEntity;
import com.gaterook.core.connectors.internal.persistence.PluginRepository;
import com.gaterook.core.connectors.internal.persistence.PluginSource;
import com.gaterook.core.platform.RowMac;
import com.gaterook.testfixtures.TestCore;
import jakarta.persistence.EntityManager;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;

/**
 * A plugin's stored manifest is part of what its row MAC signs: the registry publishes the plugin's tools with the
 * default modes of that manifest and opens the hosts it lists, without starting the plugin's host. A row an older
 * version signed without the manifest is signed again by the upgrade, and only by it.
 */
class PluginRowManifestIT {

  private static final String SHA = "0".repeat(64);

  private static Map<String, Object> manifest(String defaultMode, String host) {
    return Map.of("id", "row-plugin", "version", "1.0.0",
        "tools", List.of(Map.of("name", "row_read", "defaultMode", defaultMode)),
        "access", Map.of("hosts", List.of(host)));
  }

  private static PluginEntity row(TestCore core, TransactionTemplate tx, String id, boolean module) {
    PluginStore store = core.bean(PluginStore.class);
    return tx.execute(status -> {
      PluginEntity made = module
          ? PluginEntity.module(id, "1.0.0", true, PluginSource.CATALOG, SHA, 10, manifest("read", "a.example"),
              Instant.now())
          : new PluginEntity(id, "1.0.0", true, PluginSource.CATALOG, SHA, 10, manifest("read", "a.example"),
              Instant.now());
      PluginEntity saved = core.bean(PluginRepository.class).saveAndFlush(made);
      store.sign(saved);
      return saved;
    });
  }

  private static java.util.Optional<PluginEntity> find(TransactionTemplate tx, PluginStore store, String id) {
    return tx.execute(status -> store.find(id));
  }

  private static List<PluginEntity> verified(TransactionTemplate tx, PluginStore store) {
    return tx.execute(status -> store.verifiedAll());
  }

  private static String signLegacy(TransactionTemplate tx, PluginStore store) {
    return tx.execute(status -> store.signLegacyRows());
  }

  /** Writes the manifest column the way an edit of gateway.db would: no version change, no new MAC. */
  private static void editManifest(TestCore core, TransactionTemplate tx, String id, Map<String, Object> manifest) {
    tx.executeWithoutResult(status -> {
      EntityManager em = core.bean(EntityManager.class);
      em.createNativeQuery("UPDATE plugin SET manifest = ?1 WHERE id = ?2")
          .setParameter(1, TestCore.JSON.writeValueAsString(manifest)).setParameter(2, id).executeUpdate();
      em.clear();
    });
  }

  @Test
  void aPluginsManifestEditedInTheDatabaseNoLongerVerifies() {
    try (TestCore core = TestCore.start("plugin-row-manifest")) {
      TransactionTemplate tx = new TransactionTemplate(core.bean(PlatformTransactionManager.class));
      PluginStore store = core.bean(PluginStore.class);
      row(core, tx, "row-plugin", false);
      assertThat(find(tx, store, "row-plugin")).isPresent();

      // The same row with a tool's default mode raised and another host opened.
      editManifest(core, tx, "row-plugin", manifest("bypass", "elsewhere.example"));

      assertThat(find(tx, store, "row-plugin")).isEmpty();
      assertThat(verified(tx, store)).isEmpty();
    }
  }

  @Test
  void theUpgradeSignsARowFromBeforeTheManifestWasCoveredAndNothingElse() {
    try (TestCore core = TestCore.start("plugin-row-upgrade")) {
      TransactionTemplate tx = new TransactionTemplate(core.bean(PlatformTransactionManager.class));
      PluginStore store = core.bean(PluginStore.class);
      RowMac rowMac = core.bean(RowMac.class);
      PluginRepository repository = core.bean(PluginRepository.class);
      row(core, tx, "old-plugin", false);
      row(core, tx, "edited-plugin", false);
      row(core, tx, "row-module", true);

      // As an older version signed a plugin's row: over every field but the manifest.
      tx.executeWithoutResult(status -> {
        for (String id : List.of("old-plugin", "edited-plugin")) {
          PluginEntity legacy = repository.findById(id).orElseThrow();
          JsonNode fields = ReflectionTestUtils.invokeMethod(store, "macFields", legacy, false);
          legacy.setMac(rowMac.sign(PluginStore.TABLE, legacy.getId(), legacy.getVersion(), fields));
          repository.saveAndFlush(legacy);
        }
      });
      // One of them has another field changed since: its old MAC doesn't hold either.
      tx.executeWithoutResult(status -> {
        EntityManager em = core.bean(EntityManager.class);
        em.createNativeQuery("UPDATE plugin SET sha256 = ?1 WHERE id = 'edited-plugin'").setParameter(1, "1".repeat(64))
            .executeUpdate();
        em.clear();
      });
      assertThat(find(tx, store, "old-plugin")).as("the old MAC alone no longer verifies").isEmpty();

      assertThat(signLegacy(tx, store)).isEqualTo("1 plugin");

      assertThat(find(tx, store, "old-plugin")).isPresent();
      assertThat(find(tx, store, "edited-plugin")).isEmpty();
      assertThat(find(tx, store, "row-module")).isPresent();
      // Signed with its manifest now: an edit of it shows, and a second pass has nothing left to sign.
      assertThat(signLegacy(tx, store)).isNull();
      editManifest(core, tx, "old-plugin", manifest("bypass", "elsewhere.example"));
      assertThat(find(tx, store, "old-plugin")).isEmpty();
      assertThat(signLegacy(tx, store)).isNull();
    }
  }
}
