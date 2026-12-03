package com.gaterook.core.development;

import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Pattern;
import org.snakeyaml.engine.v2.api.Load;
import org.snakeyaml.engine.v2.api.LoadSettings;
import org.snakeyaml.engine.v2.api.lowlevel.Parse;
import org.snakeyaml.engine.v2.events.AliasEvent;
import org.snakeyaml.engine.v2.events.CollectionEndEvent;
import org.snakeyaml.engine.v2.events.CollectionStartEvent;
import org.snakeyaml.engine.v2.events.NodeEvent;
import org.snakeyaml.engine.v2.exceptions.YamlEngineException;

/** Imports portable SKILL.md front matter and Markdown bodies. File names are labels, never local file references. */
final class SkillDocuments {
  private static final int KIB = 1024;
  static final int MAX_FILES = 64;
  static final int MAX_IMPORTED_SKILLS = 128;
  static final int MAX_FILE_BYTES = 16 * KIB;
  static final int MAX_SET_BYTES = 512 * KIB;
  private static final Pattern NAME_EDGES = Pattern.compile("^\\p{Zs}+|\\p{Zs}+$");
  private static final Pattern SKILL_NAME = Pattern.compile("[a-z0-9]+(?:-[a-z0-9]+)*");
  private static final Pattern PATH = Pattern.compile("(?:[^/\\\\:\\p{Cntrl}]+/)*SKILL\\.md");
  private static final LoadSettings YAML = LoadSettings.builder().setAllowDuplicateKeys(false)
      .setMaxAliasesForCollections(0).setAllowRecursiveKeys(false).setAllowNonScalarKeys(false)
      .setEnvConfig(Optional.empty()).setCodePointLimit(MAX_FILE_BYTES).build();

  record Pack(String id, String name, List<Document> documents) {}
  record Document(String slug, String description, String instructions) {
    @Override public String toString() { return "Skill document"; }
  }

  private SkillDocuments() {}

  static String displayName(String name, Masker masker) {
    // Limit the input before normalization. Display names are independent of skill IDs and paths.
    String display = name == null || name.length() > 1024 ? ""
        : Normalizer.normalize(NAME_EDGES.matcher(name).replaceAll(""), Normalizer.Form.NFC);
    if (display.isEmpty() || display.codePointCount(0, display.length()) > 48
        || display.codePoints().anyMatch(SkillDocuments::invisible) || !display.equals(masker.log(display))) {
      throw ProblemException.unprocessable("Skill set name",
          "Use a name with 1 to 48 printable characters and leave out secrets.", "/name");
    }
    return display;
  }

  static Pack parse(String name, List<TaskSkills.File> files, Masker masker) {
    String display = displayName(name, masker);
    if (files == null || files.isEmpty() || files.size() > MAX_FILES) {
      throw invalid("Select a folder containing between 1 and 64 SKILL.md documents.");
    }
    List<Document> documents = new ArrayList<>();
    Set<String> names = new HashSet<>();
    Set<String> paths = new HashSet<>();
    int bytes = 0;
    for (TaskSkills.File file : files) {
      if (file == null || file.path() == null || file.path().length() > 512 || !PATH.matcher(file.path()).matches()
          || List.of(file.path().split("/")).stream().anyMatch(part -> part.equals("..") || part.equals("."))
          || !paths.add(file.path())) {
        throw invalid("Provide each SKILL.md once, with a path relative to the selected folder.");
      }
      String content = file.content();
      if (content == null || content.length() > MAX_FILE_BYTES || size(content) > MAX_FILE_BYTES) {
        throw invalid("Each SKILL.md must be at most 16 KiB.");
      }
      bytes += size(content);
      if (bytes > MAX_SET_BYTES) {
        throw invalid("The selected Markdown documents exceed 512 KiB.");
      }
      if (content.codePoints().anyMatch(c -> Character.isISOControl(c) && c != '\n' && c != '\r' && c != '\t')
          || content.indexOf('\ufffd') >= 0) {
        throw invalid("Select UTF-8 Markdown documents.");
      }
      if (!content.equals(masker.log(content))) {
        throw invalid("Remove secrets or tokens from the skill documents before connecting them.");
      }
      Document doc = document(content);
      if (!doc.description().equals(masker.log(doc.description())) || !doc.slug().equals(masker.log(doc.slug()))) {
        throw invalid("Remove secrets or tokens from the skill metadata before connecting it.");
      }
      if (!names.add(doc.slug())) {
        throw invalid("Give every skill a unique name within the set.");
      }
      documents.add(doc);
    }
    return new Pack(Ids.next("ss_"), display, List.copyOf(documents));
  }

  private static boolean invisible(int codePoint) {
    return switch (Character.getType(codePoint)) {
      case Character.CONTROL, Character.FORMAT, Character.SURROGATE, Character.LINE_SEPARATOR,
          Character.PARAGRAPH_SEPARATOR -> true;
      default -> false;
    };
  }

  static void checkCapacity(List<Pack> packs) {
    if (packs.size() > 8 || packs.stream().mapToInt(pack -> pack.documents().size()).sum() > MAX_IMPORTED_SKILLS
        || packs.stream().flatMap(pack -> pack.documents().stream()).mapToInt(d -> size(d.instructions())
            + size(d.description())).sum() > 1024 * KIB) {
      throw invalid("Connect up to 8 sets, containing a total of 128 skills and 1 MiB of Markdown.");
    }
  }

  private static int size(String value) {
    return value.getBytes(StandardCharsets.UTF_8).length;
  }

  private static Document document(String content) {
    String text = content.replace("\r\n", "\n").replace('\r', '\n');
    if (text.startsWith("\uFEFF")) text = text.substring(1);
    int end = text.indexOf("\n---\n", 3);
    if (!text.startsWith("---\n") || end < 4) {
      throw invalid("Each SKILL.md needs YAML front matter with a name and description followed by Markdown instructions.");
    }
    String header = text.substring(4, end);
    Map<?, ?> fields = header(header);
    if (!(fields.get("name") instanceof String slug) || slug.length() > 64 || !SKILL_NAME.matcher(slug).matches()) {
      throw invalid("Give each skill a name of up to 64 lowercase letters, digits and hyphens in its front matter.");
    }
    if (!(fields.get("description") instanceof String description) || description.isBlank()
        || description.length() > 1024 || description.codePoints().anyMatch(c -> Character.isISOControl(c)
            && c != '\t' && c != '\r' && c != '\n')) {
      throw invalid("Give each skill a description of up to 1,024 characters in its front matter.");
    }
    String body = text.substring(end + 5).strip();
    if (body.isEmpty()) throw invalid("Write instructions below the front matter in every SKILL.md.");
    return new Document(slug, description.strip(), body);
  }

  private static Map<?, ?> header(String text) {
    try {
      int depth = 0;
      for (var event : new Parse(YAML).parseString(text)) {
        if (event instanceof AliasEvent || event instanceof NodeEvent node && node.getAnchor().isPresent()) {
          throw invalid("Use plain YAML values in the skill front matter.");
        }
        if (event instanceof CollectionStartEvent && ++depth > 16) throw invalid("Skill front matter is too deeply nested.");
        if (event instanceof CollectionEndEvent) depth--;
      }
      if (new Load(YAML).loadFromString(text) instanceof Map<?, ?> map) return map;
    } catch (YamlEngineException | IllegalArgumentException e) {
      // The parser's diagnostics can contain document contents.
    }
    throw invalid("Use valid YAML front matter with a skill name and description.");
  }

  private static ProblemException invalid(String message) {
    return ProblemException.unprocessable("Skill documents", message, "/files");
  }
}
