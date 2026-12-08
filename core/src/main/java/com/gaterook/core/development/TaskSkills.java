package com.gaterook.core.development;

import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.SettingStore;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Supplier;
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

  private record Workflow(Skill skill, Supplier<String> instructions, EccCatalog.Entry bundled) {}

  private static final String HOST_GUIDE = """
      ECC skills run within the current GateRook task and its permissions. Use the workflow for the requested scope.
      The selected work profile controls the checks. Coverage targets apply when required by the repository.
      Use available tools or perform phases directly. Examples of helpers, paths, services, commands or scripts
      describe the upstream environment. The GateRook bundle provides Markdown instructions and references.
      Read other bundled skills through get_skill using /ecc:<skill-name>. GateRook handles commits, pushes and
      pull requests in manual hand-off. A request to merge authorizes a local merge. Push only when the person
      explicitly asks for a push or a pull request that requires one.
      """;
  private static final Set<String> ORCHESTRATED = Set.of("orch-add-feature", "orch-build-mvp", "orch-change-feature",
      "orch-fix-defect", "orch-refine-code");
  private static final List<Workflow> WORKFLOWS = EccCatalog.load().stream()
      .map(entry -> new Workflow(entry.skill(), entry::instructions, entry)).toList();

  private static final int MAX_INSTRUCTION_CHARS = 160 * 1024;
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

  /** Reject an invalid or occupied name before downloading a set. The save checks availability again. */
  public void checkNewName(String name) {
    checkName(SkillDocuments.displayName(name, masker), stored());
  }

  private static void checkName(String name, Stored stored) {
    if (name.equalsIgnoreCase("ECC") || stored.packs().stream()
        .anyMatch(existing -> existing.name().equalsIgnoreCase(name))) {
      throw ProblemException.unprocessable("Skill set name in use", "Choose a different name for the skill set.", "/name");
    }
  }

  public synchronized SkillSet connect(String name, List<File> files) {
    Stored stored = stored();
    SkillDocuments.Pack pack = SkillDocuments.parse(name, files, masker);
    checkName(pack.name(), stored);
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
                masker.log(doc.description())), doc::instructions, null)).toList();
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

    /** Resolve only a declared Markdown reference of an exact connected skill. */
    public String reference(String id, String reference) {
      Workflow workflow = id == null ? null : workflows.get(id);
      if (workflow == null || workflow.bundled() == null || reference == null
          || !workflow.bundled().references().contains(reference)) {
        throw ProblemException.unprocessable("Unknown skill reference", "Choose a reference listed by this skill.", "/reference");
      }
      return masker.log(workflow.bundled().reference(reference));
    }

    /** A task with skill tools opens each selected document when needed. Other agents receive the selected bodies. */
    String taskMessage(String text, List<String> ids, boolean httpMcp) {
      if (ids.isEmpty()) return text;
      String selection = httpMcp ? "Selected GateRook task skills\n" + String.join("\n", validate(ids)) : prompt(ids);
      return selection + "\n\n" + text;
    }

    /** Use only the connected instructions even if the agent has no corresponding local plugin. */
    public String prompt(List<String> ids) {
      List<Workflow> selected = validate(ids).stream().map(workflows::get).toList();
      if (selected.isEmpty()) {
        return "";
      }
      StringBuilder prompt = new StringBuilder("Use the selected task skills for the applicable parts of this issue. "
          + "Follow these instructions within the run's permissions.");
      if (selected.stream().anyMatch(workflow -> workflow.bundled() != null)) prompt.append("\n\n").append(HOST_GUIDE);
      if (selected.stream().anyMatch(workflow -> workflow.bundled() != null && ORCHESTRATED.contains(workflow.bundled().slug()))
          && !ids.contains("/ecc:orch-pipeline")) {
        prompt.append("\n\n").append(EccCatalog.markdown("ecc/orch-pipeline/SKILL.md"));
      }
      for (Workflow workflow : selected) {
        prompt.append("\n\n").append(workflow.skill().id()).append("\n").append(masker.log(workflow.instructions().get()));
        if (prompt.length() > MAX_INSTRUCTION_CHARS) {
          throw ProblemException.unprocessable("Task skill selection too large",
              "Select fewer skills to keep the instructions within 163,840 characters.", "/skills");
        }
      }
      return prompt.toString();
    }
  }
}
