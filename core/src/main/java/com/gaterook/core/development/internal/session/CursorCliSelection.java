package com.gaterook.core.development.internal.session;

import com.gaterook.plugin.protocol.GppJson;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;
import tools.jackson.core.JsonToken;
import tools.jackson.databind.JsonNode;

/** Cursor's model preference for this account. A catalog lookup must never migrate or write the CLI settings. */
final class CursorCliSelection {
  private static final int MAX_BYTES = 1 << 20;

  record Probe(CursorModelVariant current, CursorModelVariant requested, CursorModelVariant savedRequested) {}

  static Probe probe(Map<String, String> env, String model) {
    CursorModelVariant current = read(env);
    CursorModelVariant requested = CursorModelVariant.parse(model);
    CursorModelVariant saved = current;
    Path dir = directory(env);
    if (requested != null && dir != null && (current == null || !current.family().equals(requested.family()))) {
      JsonNode values = field(dir.resolve("cli-config.json"), "modelParameters", requested.family());
      saved = selection(requested.family(), values);
    }
    return new Probe(current, requested, saved);
  }

  static CursorModelVariant read(Map<String, String> env) {
    Path dir = directory(env);
    if (dir == null) return null;
    // On its next parameterized session Cursor will migrate a previous explicit ACP selection first.
    JsonNode legacy = field(dir.resolve("acp-config.json"), "selectedModelVariantId");
    CursorModelVariant migrated = legacy == null ? null : CursorModelVariant.parse(legacy.asString(null));
    return migrated != null ? migrated : selected(dir);
  }

  static CursorModelVariant selected(Map<String, String> env) {
    Path dir = directory(env);
    return dir == null ? null : selected(dir);
  }

  private static Path directory(Map<String, String> env) {
    String folder = env.get("CURSOR_CONFIG_DIR");
    String xdg = env.getOrDefault("XDG_CONFIG_HOME", System.getenv("XDG_CONFIG_HOME"));
    try {
      Path path = folder != null && !folder.isBlank() ? Path.of(folder)
          : xdg != null && !xdg.isBlank() ? Path.of(xdg, "cursor") : Path.of(System.getProperty("user.home"), ".cursor");
      return path.isAbsolute() && Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS) ? path : null;
    } catch (IllegalArgumentException e) {
      return null;
    }
  }

  private static CursorModelVariant selected(Path dir) {
    JsonNode selected = field(dir.resolve("cli-config.json"), "selectedModel");
    return selected == null ? null : selection(selected.path("modelId").asString(""), selected.path("parameters"));
  }

  private static CursorModelVariant selection(String model, JsonNode values) {
    if (values == null || !values.isArray() || values.size() > 16) return null;
    var parameters = new LinkedHashMap<String, String>();
    for (JsonNode parameter : values) {
      String key = parameter.path("id").asString("");
      String value = parameter.path("value").asString("");
      if (!key.matches("[A-Za-z0-9_.-]{1,32}") || !value.matches("[A-Za-z0-9_.-]{1,32}")
          || parameters.put(key, value) != null) return null;
    }
    var variant = new CursorModelVariant(model, parameters);
    return AgentModelCatalog.validModel(variant.id()) ? variant : null;
  }

  /** Select one allowlisted settings field; private account metadata is skipped and never returned or logged. */
  private static JsonNode field(Path path, String... fields) {
    if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) return null;
    try (var in = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS)) {
      byte[] bytes = in.readNBytes(MAX_BYTES + 1);
      try (var parser = GppJson.MAPPER.createParser(bytes)) {
        if (bytes.length > MAX_BYTES || parser.nextToken() != JsonToken.START_OBJECT) return null;
        for (String field : fields) {
          boolean found = false;
          while (parser.nextToken() == JsonToken.PROPERTY_NAME) {
            found = field.equals(parser.currentName());
            parser.nextToken();
            if (found) break;
            parser.skipChildren();
          }
          if (!found) return null;
        }
        return GppJson.MAPPER.readTree(parser);
      } finally {
        Arrays.fill(bytes, (byte) 0);
      }
    } catch (IOException | RuntimeException ignored) {
      // A missing or damaged preference must not prevent model discovery.
    }
    return null;
  }

  private CursorCliSelection() {}
}
