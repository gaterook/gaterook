package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import java.util.List;
import org.junit.jupiter.api.Test;

class SkillDocumentsTest {
  private static final String FILE = "---\nname: smoke-test\ndescription: Run smoke tests.\n---\nExercise the new path.";

  @Test
  void extractsOnlyNamesDescriptionsAndMarkdownBodies() {
    String text = FILE.replace("description:", "allowed-tools: shell\nmetadata: {source: team}\ndescription:");
    var pack = SkillDocuments.parse("Release", List.of(new TaskSkills.File("SKILL.md", text)), Masker.standard());
    assertThat(pack.documents()).singleElement().satisfies(d -> {
      assertThat(d.slug()).isEqualTo("smoke-test");
      assertThat(d.description()).isEqualTo("Run smoke tests.");
      assertThat(d.instructions()).isEqualTo("Exercise the new path.");
    });
  }

  @Test
  void normalizesInternationalNamesAndKeepsDisplayTextOutOfSkillIds() {
    var files = List.of(new TaskSkills.File("SKILL.md", FILE));
    var pack = SkillDocuments.parse("  E\u0301quipe QA  ", files, Masker.standard());
    assertThat(pack.name()).isEqualTo("Équipe QA");
    assertThat(pack.id()).startsWith("ss_").doesNotContain("quipe");
    assertThat(SkillDocuments.parse("Команда QA", files, Masker.standard()).name()).isEqualTo("Команда QA");
    String supplementary = "🧪".repeat(48);
    assertThat(SkillDocuments.parse(supplementary, files, Masker.standard()).name()).isEqualTo(supplementary);
    for (String invalid : List.of(supplementary + "a", "\u00a0", "QA\u202e", "QA\u0085", "QA\ud800", "QA\u2028")) {
      assertThatThrownBy(() -> SkillDocuments.parse(invalid, files, Masker.standard())).isInstanceOf(ProblemException.class);
    }
  }

  @Test
  void refusesAmbiguousPathsAndIdsMalformedDocumentsAndSecretOrOversizedContent() {
    String token = "ghp_" + "Zq81LmN0pR4sT7uV2wX5yA9bC3dE6fG1hJ4k";
    for (String path : List.of("/private/SKILL.md", "../skills/SKILL.md", "C:\\project\\SKILL.md", "hook.sh")) {
      assertThatThrownBy(() -> SkillDocuments.parse("Example", List.of(new TaskSkills.File(path, FILE)), Masker.standard()))
          .isInstanceOf(ProblemException.class);
    }
    var first = new TaskSkills.File("a/SKILL.md", FILE);
    var second = new TaskSkills.File("b/SKILL.md", FILE);
    assertThatThrownBy(() -> SkillDocuments.parse("Example", List.of(first, second), Masker.standard()))
        .isInstanceOf(ProblemException.class);
    for (String content : List.of(FILE + token, FILE + "x".repeat(16 * 1024), FILE.replace("smoke-test", "/ecc:bug"),
        "---\n---\nInvalid", FILE.replace("name: smoke-test", "name: &a smoke-test\ncopy: *a"))) {
      assertThatThrownBy(() -> SkillDocuments.parse("Example", List.of(new TaskSkills.File("SKILL.md", content)),
          Masker.standard())).isInstanceOf(ProblemException.class).hasMessageNotContaining(token);
    }
  }
}
