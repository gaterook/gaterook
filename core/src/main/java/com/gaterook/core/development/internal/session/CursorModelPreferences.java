package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.DevelopmentAgents.ModelList;
import com.gaterook.core.development.DevelopmentAgents.ModelOption;
import com.gaterook.core.development.internal.agents.AccountStatus;
import com.gaterook.core.development.internal.install.InstallCatalog.Os;
import com.gaterook.plugin.protocol.GppJson;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.sql.SQLException;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import org.sqlite.ProgressHandler;
import org.sqlite.SQLiteConfig;
import tools.jackson.core.JacksonException;

/**
 * The usual Cursor account can use the model visibility and variant choices saved by its matching desktop sign-in. A
 * model id is matched as a variant's slug, the model's name, the name of an offered ACP variant
 * ({@code name[parameters]}) or an alias.
 */
public final class CursorModelPreferences {
  private static final String STORAGE_KEY =
      "src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser";

  // Project model identifiers only. The desktop state also contains credentials and unrelated user settings.
  private static final String MODELS = """
      WITH state AS MATERIALIZED (
        SELECT jsonb_extract(value, '$.availableDefaultModels2') AS models,
               jsonb_extract(value, '$.aiSettings.modelOverrideEnabled') AS enabled,
               jsonb_extract(value, '$.aiSettings.modelOverrideDisabled') AS disabled,
               jsonb_extract(value, '$.aiSettings.modelParameterPreferences') AS prefs
          FROM ItemTable WHERE key = ? AND length(CAST(value AS BLOB)) <= 4194304
           AND EXISTS (SELECT 1 FROM ItemTable WHERE key = 'cursorAuth/cachedEmail' AND value = ? COLLATE NOCASE)
      ), families AS (
        SELECT m.value AS model, m.value ->> '$.name' AS name,
               CASE WHEN EXISTS (SELECT 1 FROM json_each(enabled) WHERE value = m.value ->> '$.name') THEN 1
                    WHEN EXISTS (SELECT 1 FROM json_each(disabled) WHERE value = m.value ->> '$.name') THEN 0
                    ELSE m.value ->> '$.defaultOn' END AS visible,
               (SELECT jsonb_extract(p.value, '$.parameters') FROM jsonb_each(prefs) p
                 WHERE p.key = m.value ->> '$.name') AS parameters
          FROM state, jsonb_each(models) m
         WHERE json_type(models) = 'array' AND json_type(m.value, '$.name') = 'text'
      )
      SELECT name, visible, model -> '$.idAliases' AS aliases,
             (SELECT v.value ->> '$.legacySlug' FROM jsonb_each(model, '$.variants') v
               WHERE json_array_length(parameters) > 0
                 AND json_array_length(parameters) = json_array_length(v.value, '$.parameterValues')
                 AND NOT EXISTS (
                   SELECT p.value ->> '$.id', p.value ->> '$.value' FROM jsonb_each(parameters) p
                   EXCEPT SELECT p.value ->> '$.id', p.value ->> '$.value' FROM jsonb_each(v.value, '$.parameterValues') p)
               LIMIT 1) AS preferredSlug,
             (SELECT v.value ->> '$.legacySlug' FROM jsonb_each(model, '$.variants') v
               WHERE v.value ->> '$.isDefaultNonMaxConfig' = 1 LIMIT 1) AS defaultSlug
        FROM families LIMIT 513
      """;

  private CursorModelPreferences() {}

  public static ModelList apply(ModelList catalog, Path home, Map<String, String> env,
      Supplier<AccountStatus.Result> signIn) {
    try {
      Path config = switch (Os.current()) {
        case MAC -> home.resolve("Library/Application Support");
        case WINDOWS -> Path.of(env.getOrDefault("APPDATA", home.resolve("AppData/Roaming").toString()));
        case LINUX -> Path.of(env.getOrDefault("XDG_CONFIG_HOME", home.resolve(".config").toString()));
      };
      Path db = config.resolve("Cursor/User/globalStorage/state.vscdb");
      if (!db.isAbsolute() || !Files.isRegularFile(db, LinkOption.NOFOLLOW_LINKS)) return catalog;
      AccountStatus.Result identity = signIn.get();
      if (identity.state() != AccountStatus.State.SIGNED_IN || identity.who() == null) return catalog;
      return read(catalog, db, identity.who());
    } catch (InvalidPathException e) {
      return catalog;
    }
  }

  static ModelList read(ModelList catalog, Path db, String identity) {
    SQLiteConfig config = new SQLiteConfig();
    config.setReadOnly(true);
    config.enableLoadExtension(false);
    config.setBusyTimeout(100);
    config.setPragma(SQLiteConfig.Pragma.LIMIT_LENGTH, "8388608");
    Set<String> offered = catalog.models().stream().map(ModelOption::id).collect(Collectors.toSet());
    // Cursor's ACP session offers one variant of each desktop model, named by the model and its parameters.
    Map<String, String> variants = new HashMap<>();
    for (String id : offered) {
      int parameters = id.indexOf('[');
      if (parameters > 0 && id.endsWith("]")) variants.putIfAbsent(id.substring(0, parameters), id);
    }
    Set<String> favorites = new HashSet<>();
    try (var connection = config.createConnection("jdbc:sqlite:" + db.toUri().toASCIIString());
         var pragma = connection.createStatement()) {
      pragma.execute("PRAGMA trusted_schema=OFF");
      pragma.execute("PRAGMA query_only=ON");
      long deadline = System.nanoTime() + 500_000_000L;
      ProgressHandler.setHandler(connection, 1000, new ProgressHandler() {
        @Override protected int progress() {
          return System.nanoTime() - deadline >= 0 ? 1 : 0;
        }
      });
      try (var table = pragma.executeQuery("PRAGMA main.table_list('ItemTable')")) {
        if (!table.next() || !"table".equals(table.getString("type"))) return catalog;
      }
      try (var query = connection.prepareStatement(MODELS)) {
        query.setString(1, STORAGE_KEY);
        query.setString(2, identity);
        try (var rows = query.executeQuery()) {
          int count = 0;
          boolean anyVisible = false;
          while (rows.next()) {
            if (++count > 512) return catalog;
            if (!rows.getBoolean("visible")) continue;
            anyVisible = true;
            String id = rows.getString("preferredSlug");
            if (!offered.contains(id)) id = rows.getString("defaultSlug");
            if (!offered.contains(id)) id = rows.getString("name");
            if (!offered.contains(id)) id = variants.getOrDefault(rows.getString("name"), id);
            if (offered.contains(id)) {
              favorites.add(id);
            } else {
              String aliases = rows.getString("aliases");
              if (aliases != null) {
                for (var alias : GppJson.MAPPER.readTree(aliases)) {
                  if (offered.contains(alias.asString(""))) {
                    favorites.add(alias.asString());
                    break;
                  }
                }
              }
            }
          }
          if (count == 0 || anyVisible && favorites.isEmpty()) return catalog;
        }
      }
    } catch (SQLException | JacksonException e) {
      // Missing, stale or incompatible IDE metadata leaves the account's CLI catalog usable.
      return catalog;
    }
    return new ModelList(catalog.models().stream()
        .map(m -> new ModelOption(m.id(), m.label(), favorites.contains(m.id()))).toList(), catalog.message(), catalog.recentModelIds(),
        catalog.ultraMode(), catalog.defaultModel(), catalog.fastMode());
  }
}
