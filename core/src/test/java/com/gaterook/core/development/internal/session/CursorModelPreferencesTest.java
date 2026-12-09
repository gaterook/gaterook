package com.gaterook.core.development.internal.session;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.DevelopmentAgents.ModelList;
import com.gaterook.core.development.DevelopmentAgents.ModelOption;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.DriverManager;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class CursorModelPreferencesTest {
  private static final String EMAIL = "owner@example.test";
  private static final ModelList CLI = new ModelList(List.of(
      new ModelOption("auto", "Auto", true),
      new ModelOption("fast", "Fast", false),
      new ModelOption("deep", "Deep", false),
      new ModelOption("other", "Other", false)), null);

  @TempDir Path dir;

  @Test
  void desktopPreferencesUseTheOfferedVariantAndHonorVisibilityForTheMatchingAccount() throws Exception {
    Path db = state("""
        {"availableDefaultModels2":[
          {"name":"automatic","idAliases":["auto"],"defaultOn":true},
          {"name":"family","defaultOn":false,"variants":[
            {"isDefaultNonMaxConfig":true,"legacySlug":"fast","parameterValues":[{"id":"a","value":"low"}]},
            {"legacySlug":"deep","parameterValues":[{"id":"a","value":"high"},{"id":"b","value":"off"}]}]},
          {"name":"other","defaultOn":true},
          {"name":"private-only","defaultOn":true}],
         "aiSettings":{"modelOverrideEnabled":["family"],"modelOverrideDisabled":["other"],
         "modelParameterPreferences":{"family":{"parameters":[{"id":"b","value":"off"},{"id":"a","value":"high"}]}}},
         "privateAccountSettings":{"example":"private value"}}
        """);
    assertThat(CursorModelPreferences.read(CLI, db, "different@example.test")).isSameAs(CLI);
    assertThat(CursorModelPreferences.read(CLI, db, EMAIL).models()).containsExactly(
        new ModelOption("auto", "Auto", true), new ModelOption("fast", "Fast", false),
        new ModelOption("deep", "Deep", true), new ModelOption("other", "Other", false));
  }

  @Test
  void desktopVisibilityMarksTheVariantTheSessionOffersForEachModel() throws Exception {
    var session = new ModelList(List.of(
        new ModelOption("default[]", "Auto", true),
        new ModelOption("grok-4.7[context=256k,reasoning_effort=high,fast=true]", "grok-4.7 (256k, high, fast)", false),
        new ModelOption("gpt-5.2[reasoning=medium,fast=false]", "gpt-5.2 (medium)", false)), null);
    Path db = state("""
        {"availableDefaultModels2":[
          {"name":"default","idAliases":["auto"],"defaultOn":true},
          {"name":"grok-4.7","defaultOn":true},
          {"name":"gpt-5.2","defaultOn":false}]}
        """);
    assertThat(CursorModelPreferences.read(session, db, EMAIL).models()).extracting(ModelOption::favorite)
        .containsExactly(true, true, false);
  }

  @Test
  void usesTheDefaultVariantWhenTheSavedVariantIsNoLongerAvailable() throws Exception {
    Path db = state("""
        {"availableDefaultModels2":[{"name":"family","defaultOn":true,"variants":[
          {"legacySlug":"missing","parameterValues":[{"id":"a","value":"high"}]},
          {"legacySlug":"fast","isDefaultNonMaxConfig":true}]}],
         "aiSettings":{"modelParameterPreferences":{"family":{"parameters":[{"id":"a","value":"high"}]}}}}
        """);
    assertThat(CursorModelPreferences.read(CLI, db, EMAIL).models()).extracting(ModelOption::favorite)
        .containsExactly(false, true, false, false);
  }

  @Test
  void anExplicitlyEmptyListOverridesTheCliDefault() throws Exception {
    Path db = state("""
        {"availableDefaultModels2":[{"name":"auto","defaultOn":true}],
         "aiSettings":{"modelOverrideDisabled":["auto"]}}
        """);
    assertThat(CursorModelPreferences.read(CLI, db, EMAIL).models())
        .allMatch(model -> Boolean.FALSE.equals(model.favorite()));
  }

  @Test
  void missingDamagedAndStaleStateFallBackWithoutCreatingAFile() throws Exception {
    Path missing = dir.resolve("missing.db");
    assertThat(CursorModelPreferences.read(CLI, missing, EMAIL)).isSameAs(CLI);
    assertThat(missing).doesNotExist();
    assertThat(CursorModelPreferences.read(CLI, state("invalid json"), EMAIL)).isSameAs(CLI);
    assertThat(CursorModelPreferences.read(CLI,
        state("{\"availableDefaultModels2\":[{\"name\":\"obsolete\",\"defaultOn\":true}]}"), EMAIL)).isSameAs(CLI);
  }

  @Test
  void rejectsAViewInPlaceOfTheStorageTable() throws Exception {
    Path db = dir.resolve("changed.db");
    try (var c = DriverManager.getConnection("jdbc:sqlite:" + db); var create = c.createStatement()) {
      create.execute("CREATE VIEW ItemTable AS SELECT 'unexpected' AS key, 'unexpected' AS value");
    }
    assertThat(CursorModelPreferences.read(CLI, db, EMAIL)).isSameAs(CLI);
  }

  private Path state(String state) throws Exception {
    Path db = Files.createTempFile(dir, "Cursor state ", ".db");
    try (var c = DriverManager.getConnection("jdbc:sqlite:" + db); var create = c.createStatement()) {
      create.execute("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
      try (var insert = c.prepareStatement("INSERT INTO ItemTable (key, value) VALUES (?, ?)")) {
        insert.setString(1, "cursorAuth/cachedEmail");
        insert.setString(2, EMAIL);
        insert.executeUpdate();
        insert.setString(1, "src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser");
        insert.setString(2, state);
        insert.executeUpdate();
      }
    }
    return db;
  }
}
