package com.gaterook.core.development;

import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.SettingStore;
import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.stereotype.Service;
import tools.jackson.databind.json.JsonMapper;

/** The bundled and locally connected task workflows. Only catalog IDs cross the selection boundary. */
@Service
@RegisterReflectionForBinding({SkillDocuments.Pack[].class, SkillDocuments.Pack.class, SkillDocuments.Document.class})
public final class TaskSkills {

  /** Public metadata for the start form and the model that recommends skills. */
  public record Skill(String id, String provider, String name, String description) {}

  /** One connected set, including the built-in ECC workflows. */
  public record SkillSet(String id, String name, boolean bundled, List<Skill> skills) {}

  /** Relative document name and contents selected by the user. The core never opens the path. */
  public record File(String path, String content) {
    @Override public String toString() { return "Skill file"; }
  }

  private record Workflow(Skill skill, String sharedInstructions, String instructions) {}

  // Adapted from the ECC 2.2.3 orch family. See the bundled ECC notice for the upstream revision and license.
  private static final String ECC_PIPELINE = """
      ECC workflow in GateRook
      Use the shared pipeline below for the selected operations, respecting the issue scope and current run mode.
      Perform a phase directly when its named helper is unavailable. The instructions are bundled here.
      GateRook handles the commit gate, pushes and pull requests in hand-off. Present the diff and verification
      results there and leave those actions to GateRook.

      """ + resource("orch-pipeline");

  private static final List<Workflow> WORKFLOWS = List.of(
      ecc("orch-fix-defect", "Fix a defect", "Diagnose and correct a bug, crash or regression."),
      ecc("orch-add-feature", "Add a feature", "Build a new capability and test it end to end."),
      ecc("orch-change-feature", "Change a feature", "Alter a working feature to match new requirements."),
      ecc("orch-refine-code", "Refactor code", "Improve the structure of code while preserving its behavior."),
      ecc("orch-build-mvp", "Build an MVP", "Turn a product or design specification into a working prototype."));

  static final String SETTING = "development.skill-sets";
  public static final int MAX_SKILLS = WORKFLOWS.size() + SkillDocuments.MAX_IMPORTED_SKILLS;
  private final SettingStore settings;
  private final Masker masker;
  private final IntegrityAlerts alerts;
  private final JsonMapper json;

  public TaskSkills(SettingStore settings, Masker masker, IntegrityAlerts alerts, JsonMapper json) {
    this.settings = settings;
    this.masker = masker;
    this.alerts = alerts;
    this.json = json;
  }

  private static Workflow ecc(String slug, String name, String description) {
    return new Workflow(new Skill("/ecc:" + slug, "ECC", name, description), ECC_PIPELINE, resource(slug));
  }

  // Only the built-in definitions above supply resource names.
  private static String resource(String name) {
    try (InputStream stream = TaskSkills.class.getResourceAsStream("skills/" + name + ".md")) {
      if (stream == null) throw new IllegalStateException("Missing bundled ECC skill: " + name);
      return new String(stream.readAllBytes(), StandardCharsets.UTF_8).strip();
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  private record Stored(long version, List<SkillDocuments.Pack> packs) {}

  private Stored stored() {
    return settings.find(SETTING).map(row -> {
      if (!row.verified()) {
        alerts.report(SettingStore.ALERT_KIND, SETTING, "Task skill sets", "The stored instructions failed verification.");
        throw ProblemException.conflict("Task skill sets unavailable",
            "Unlock GateRook or restore a verified backup of the skill sets.");
      }
      return new Stored(row.version(), List.of(json.treeToValue(row.value(), SkillDocuments.Pack[].class)));
    }).orElseGet(() -> new Stored(0, List.of()));
  }

  /** The immutable catalog to use for all decisions about a single preview or tool call. */
  public Snapshot snapshot() {
    return new Snapshot(stored().packs(), masker);
  }

  public synchronized SkillSet connect(String name, List<File> files) {
    Stored stored = stored();
    SkillDocuments.Pack pack = SkillDocuments.parse(name, files, masker);
    if (pack.name().equalsIgnoreCase("ECC") || stored.packs().stream()
        .anyMatch(existing -> existing.name().equalsIgnoreCase(pack.name()))) {
      throw ProblemException.unprocessable("Skill set name in use", "Choose a different name for the skill set.", "/name");
    }
    List<SkillDocuments.Pack> next = new ArrayList<>(stored.packs());
    next.add(pack);
    SkillDocuments.checkCapacity(next);
    settings.put(SETTING, json.valueToTree(next), stored.version());
    return new Snapshot(List.of(pack), masker).sets().getLast();
  }

  public synchronized void disconnect(String id) {
    if ("ecc".equals(id)) {
      throw ProblemException.unprocessable("Bundled skill set", "ECC is included with GateRook.", null);
    }
    Stored stored = stored();
    List<SkillDocuments.Pack> next = stored.packs().stream().filter(pack -> !pack.id().equals(id)).toList();
    if (stored.packs().size() == next.size()) {
      throw ProblemException.notFound("Skill set unavailable", "Refresh the skill sets to see which are connected.");
    }
    settings.put(SETTING, json.valueToTree(next), stored.version());
  }

  public static final class Snapshot {
    private final List<SkillSet> sets;
    private final Map<String, Workflow> workflows;
    private final List<Skill> catalog;
    private final Masker masker;

    private Snapshot(List<SkillDocuments.Pack> packs, Masker masker) {
      this.masker = masker;
      List<SkillSet> groups = new ArrayList<>();
      Map<String, Workflow> byId = new LinkedHashMap<>();
      groups.add(group("ecc", "ECC", true, WORKFLOWS, byId));
      for (var pack : packs) {
        String name = masker.log(pack.name());
        List<Workflow> skills = pack.documents().stream().filter(doc -> doc.slug().equals(masker.log(doc.slug())))
            .map(doc -> new Workflow(new Skill("/" + pack.id() + ":" + doc.slug(), name, doc.slug(),
                masker.log(doc.description())), "", doc.instructions())).toList();
        groups.add(group(pack.id(), name, false, skills, byId));
      }
      this.sets = List.copyOf(groups);
      this.catalog = byId.values().stream().map(Workflow::skill).toList();
      this.workflows = Map.copyOf(byId);
    }

    private static SkillSet group(String id, String name, boolean bundled, Collection<Workflow> workflows,
        Map<String, Workflow> byId) {
      workflows.forEach(workflow -> byId.put(workflow.skill().id(), workflow));
      return new SkillSet(id, name, bundled, workflows.stream().map(Workflow::skill).toList());
    }

    public List<SkillSet> sets() {
      return sets;
    }

    public List<Skill> catalog() {
      return catalog;
    }

    /** Preserve selection order and reject stale or unknown IDs without reflecting the submitted text. */
    public List<String> validate(List<String> ids) {
      if (ids == null) {
        return List.of();
      }
      Set<String> selected = new LinkedHashSet<>();
      for (String id : ids) {
        if (id == null || !workflows.containsKey(id)) {
          throw ProblemException.unprocessable("Unknown task skill", "Choose a skill from the current task skill catalog.",
              "/skills");
        }
        selected.add(id);
      }
      return List.copyOf(selected);
    }

    /** Use only the connected instructions even if the agent has no corresponding local plugin. */
    public String prompt(List<String> ids) {
      List<Workflow> selected = validate(ids).stream().map(workflows::get).toList();
      if (selected.isEmpty()) {
        return "";
      }
      StringBuilder prompt = new StringBuilder("Use the selected task skills for the applicable parts of this issue. "
          + "Follow these instructions within the run's permissions.");
      selected.stream().map(Workflow::sharedInstructions).filter(guide -> !guide.isEmpty()).distinct()
          .forEach(guide -> prompt.append("\n\n").append(guide));
      for (Workflow workflow : selected) {
        prompt.append("\n\n").append(workflow.skill().id()).append("\n").append(masker.log(workflow.instructions()));
      }
      if (prompt.length() > 64 * 1024) {
        throw ProblemException.unprocessable("Task skill selection too large",
            "Select fewer skills to keep the instructions under 65,536 characters.", "/skills");
      }
      return prompt.toString();
    }
  }
}
