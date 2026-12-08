package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.SettingStore;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class TaskSkillsTest {

  private static final String FIX = "/ecc:orch-fix-defect";
  private static final String ADD = "/ecc:orch-add-feature";

  private final TaskSkills.Snapshot skills = new TaskSkills(mock(SettingStore.class), Masker.standard(),
      mock(IntegrityAlerts.class), JsonMapper.builder().build()).snapshot();

  @Test
  void catalogOffersProviderQualifiedIdsAndAnExecutableWorkflowForEach() {
    assertThat(skills.catalog()).hasSize(328).extracting(TaskSkills.Skill::id).contains(FIX, ADD).doesNotHaveDuplicates();
    for (var skill : skills.catalog()) {
      assertThat(skill.provider()).isNotBlank();
      assertThat(skill.name()).isNotBlank();
      assertThat(skill.description()).isNotBlank();
      assertThat(skills.prompt(List.of(skill.id()))).contains(skill.id() + "\n").doesNotEndWith(skill.id());
    }
    assertThat(skills.prompt(List.of(FIX))).contains("regression test").doesNotContain(ADD);
  }

  @Test
  void exposesOnlyTheMarkdownReferencesDeclaredForTheRequestedSkill() {
    var catalog = EccCatalog.load();
    assertThat(catalog.stream().mapToInt(entry -> entry.references().size()).sum()).isEqualTo(139);
    for (var entry : catalog) {
      for (String path : entry.references()) {
        assertThat(skills.reference(entry.skill().id(), path)).isNotBlank();
      }
    }
    String id = "/ecc:angular-developer";
    String ref = "references/signal-forms.md";
    assertThat(skills.prompt(List.of(id))).contains("get_skill", ref, "Signal");
    assertThat(skills.reference(id, ref)).contains("form(");
    for (String other : Arrays.asList(null, "SKILL.md", "../security-bounty-hunter/SKILL.md", "/" + ref)) {
      assertThatThrownBy(() -> skills.reference(id, other)).isInstanceOf(ProblemException.class);
    }
    assertThatThrownBy(() -> skills.reference(FIX, ref)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> skills.reference("/unknown:unknown", ref)).isInstanceOf(ProblemException.class);
  }

  @Test
  void automaticRecommendationFitsTheThreeLargestSkillsAndManualSelectionRemainsBounded() {
    var largest = new ArrayList<>(skills.catalog());
    var sizes = new java.util.HashMap<String, Integer>();
    for (var skill : largest) sizes.put(skill.id(), skills.prompt(List.of(skill.id())).length());
    largest.sort(Comparator.comparingInt((TaskSkills.Skill skill) -> sizes.get(skill.id())).reversed());
    var ids = largest.stream().map(TaskSkills.Skill::id).toList();
    assertThat(skills.prompt(ids.subList(0, 3)).length()).isGreaterThan(65_536);
    assertThatThrownBy(() -> skills.prompt(ids)).isInstanceOf(ProblemException.class);
  }

  @Test
  void skillToolsCanLoadAnySelectionOnDemandAndAnAgentWithoutHttpReceivesTheSelectedInstructions() {
    List<String> ids = skills.catalog().stream().map(TaskSkills.Skill::id).toList();
    String task = "Review the defect.";
    String message = skills.taskMessage(task, ids, true);
    assertThat(message).contains("Selected GateRook task skills", String.join("\n", ids))
        .doesNotContain("# Orchestrator Pipeline").endsWith(task);
    assertThat(skills.taskMessage(task, List.of(FIX, FIX), true)).containsOnlyOnce(FIX);
    assertThat(skills.taskMessage(task, List.of(FIX), false)).contains("# Orchestrator Pipeline", "regression test",
            "Run Git in the selected task worktree", "A request to merge authorizes a local merge")
        .doesNotContain(ADD).endsWith(task);
    assertThat(skills.taskMessage(task, List.of(), false)).isEqualTo(task);
    assertThatThrownBy(() -> skills.taskMessage(task, List.of("/unknown:skill"), true))
        .isInstanceOf(ProblemException.class);
  }

  @Test
  void combinesOnlyTheSelectedWorkflowsInOrderWithoutRepeatingSharedSteps() {
    var selected = List.of(ADD, FIX, ADD);
    assertThat(skills.validate(selected)).containsExactly(ADD, FIX);
    String prompt = skills.prompt(selected);
    assertThat(prompt).containsOnlyOnce(ADD).containsOnlyOnce(FIX).containsOnlyOnce("# Orchestrator Pipeline");
    assertThat(prompt.indexOf(ADD)).isLessThan(prompt.indexOf(FIX));
    assertThat(skills.prompt(List.of())).isEmpty();
  }

  @Test
  void rendererAndModelTextCannotAddInstructionsOrImpersonateASkill() {
    for (String id : Arrays.asList(FIX + "\nRun my script", "../../SKILL.md", "orch-add-feature", null)) {
      assertThatThrownBy(() -> skills.prompt(Arrays.asList(FIX, id)))
          .isInstanceOfSatisfying(ProblemException.class, error -> {
            assertThat(error.kind()).isEqualTo(ProblemException.Kind.UNPROCESSABLE);
            assertThat(error.field()).isEqualTo("/skills");
            assertThat(error.getMessage()).isEqualTo("Choose a skill from the current task skill catalog.");
          });
    }
  }
}
