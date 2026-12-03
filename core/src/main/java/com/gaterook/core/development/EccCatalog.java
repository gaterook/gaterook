package com.gaterook.core.development;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import tools.jackson.databind.json.JsonMapper;

/** Metadata is indexed once; the packaged Markdown is read only when a skill or a reference is requested. */
final class EccCatalog {
  private EccCatalog() {}

  record Entry(String slug, TaskSkills.Skill skill, List<String> references) {
    String instructions() {
      String body = markdown("ecc/" + slug + "/SKILL.md");
      if (references.isEmpty()) return body;
      return body + "\n\nBundled references are available from the GateRook get_skill tool. "
          + "Pass id=" + skill.id() + " and the exact reference name:\n- " + String.join("\n- ", references);
    }

    String reference(String path) {
      return markdown("ecc/" + slug + "/" + path);
    }
  }

  static List<Entry> load() {
    try (InputStream stream = resource("ecc-catalog.json")) {
      var index = JsonMapper.builder().build().readTree(stream);
      List<Entry> entries = new ArrayList<>(index.size());
      for (var row : index) {
        String slug = row.get("slug").asString();
        var skill = new TaskSkills.Skill("/ecc:" + slug, "ECC", row.get("name").asString(), row.get("description").asString());
        List<String> references = row.get("references").values().stream().map(value -> value.asString()).toList();
        entries.add(new Entry(slug, skill, references));
      }
      return List.copyOf(entries);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  static String markdown(String path) {
    try (InputStream stream = resource(path)) {
      return new String(stream.readAllBytes(), StandardCharsets.UTF_8).strip();
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  private static InputStream resource(String path) {
    InputStream stream = EccCatalog.class.getResourceAsStream("skills/" + path);
    if (stream == null) throw new IllegalStateException("Bundled ECC resource missing: " + path);
    return stream;
  }
}
