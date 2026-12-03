package com.gaterook.core.admin.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.development.TaskSkills;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;

class SkillSetsApiIT {
  private static final String URL = "/api/development/skill-sets";
  private static final String DOCUMENT = """
      ---
      name: acceptance
      description: >
        Check the acceptance scenarios against the implementation.
      ---
      Walk through every Given/When/Then example in the issue.
      """;

  @Test
  void onlyTheAdminCanConnectAndDisconnectAndEveryReadUsesTheCurrentSignedInstructions() {
    try (TestCore core = TestCore.start("task-skill-sets")) {
      AdminMvc api = new AdminMvc(core.context(), core.bean(LocalListener.class).port());
      var skills = core.bean(TaskSkills.class);
      var form = Map.of("name", "Team", "files", List.of(Map.of("path", "acceptance/SKILL.md", "content", DOCUMENT)));
      assertThat(api.sendUnsigned(HttpMethod.POST, URL, form).status()).isEqualTo(401);
      var gitHubForm = Map.of("name", "Team", "url", "https://other.example/owner/repo");
      assertThat(api.sendUnsigned(HttpMethod.POST, URL + "/github", gitHubForm).status()).isEqualTo(401);
      api.expect(422, HttpMethod.POST, URL + "/github", gitHubForm);
      api.expect(413, HttpMethod.POST, URL + "/github", Map.of("name", "Team", "url", "x".repeat(8192)));
      api.expect(422, HttpMethod.POST, URL + "/github", Map.of("name", "ECC", "url", "https://github.com/example/example"));
      var added = api.expect(201, HttpMethod.POST, URL, form);
      String set = added.path("id").asString();
      String skill = added.at("/skills/0/id").asString();
      assertThat(api.ok(URL).toString()).contains("ECC", skill).doesNotContain("Given/When/Then");
      assertThat(skills.snapshot().prompt(List.of(skill))).contains("Given/When/Then");
      api.expect(422, HttpMethod.POST, URL, form);
      api.expect(422, HttpMethod.DELETE, URL + "/ecc", null);
      assertThat(api.sendUnsigned(HttpMethod.DELETE, URL + "/" + set, null).status()).isEqualTo(401);
      assertThat(skills.snapshot().prompt(List.of(skill))).contains("Given/When/Then");
      api.expect(204, HttpMethod.DELETE, URL + "/" + set, null);
      assertThat(api.ok(URL).toString()).doesNotContain(skill);
      var replacement = api.expect(201, HttpMethod.POST, URL, form).at("/skills/0/id").asString();
      assertThat(replacement).isNotEqualTo(skill);
      assertThatThrownBy(() -> skills.snapshot().prompt(List.of(skill))).isInstanceOf(ProblemException.class);

      core.jdbc().update("update setting set value = replace(value, 'Given/When/Then', 'unreviewed') where key = ?",
          "development.skill-sets");
      api.expect(409, HttpMethod.GET, URL, null);
      assertThatThrownBy(() -> skills.snapshot().prompt(List.of(replacement))).isInstanceOf(ProblemException.class);
      assertThat(core.bean(IntegrityAlerts.class).has("setting", "development.skill-sets")).isTrue();
    }
  }
}
