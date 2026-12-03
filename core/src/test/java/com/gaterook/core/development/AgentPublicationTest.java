package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.List;
import org.junit.jupiter.api.Test;

class AgentPublicationTest {

  private static final AgentPublication.Repository API = new AgentPublication.Repository("/tasks/api",
      "task/api", "a".repeat(40), "b".repeat(40), "c".repeat(40), "release/next", "d".repeat(40), "example.test/fork/api",
      "example.test/upstream/api", "e".repeat(64));

  @Test
  void mergeBindsEachRepositoryToItsReviewedSnapshotAndDestination() {
    var web = new AgentPublication.Repository("/tasks/web\nquoted \"name\"", "task/web", "1".repeat(40),
        "2".repeat(40), "3".repeat(40), "main", "4".repeat(40), "example.test/web", null, "e".repeat(64));
    String message = AgentPublication.message("merge", "WEB-42", List.of(API, web));
    assertThat(message).startsWith("Merge the reviewed changes")
        .contains("WEB-42", "uncommitted changes", "never force-push", "commit SHA", "in this chat for each repository")
        .containsSubsequence("\"/tasks/api\"", "\"task/api\"", API.baseSha(), API.reviewedHead(), API.reviewedTree(),
            "\"example.test/fork/api\"", "\"release/next\"", API.targetSha(), "\"/tasks/web\\nquoted \\\"name\\\"\"",
            "\"task/web\"", web.baseSha(), web.reviewedHead(), web.reviewedTree(), "\"example.test/web\"", "\"main\"", web.targetSha())
        .contains("target tip at that push destination").doesNotContain(API.baseRepository());
  }

  @Test
  void prRequestsOnlyTheTaskBranchAndTheConfirmedHeadAndBase() {
    assertThat(AgentPublication.message("pr", "WEB-42", List.of(API)))
        .startsWith("Create a pull request").contains("Push only the reviewed task branch", "for that exact head and target",
            "target tip in the named PR base repository", "Origin push destination \"example.test/fork/api\"",
            "PR base repository \"example.test/upstream/api\"", "Verify the pull request URL, head and base", "\"release/next\"", API.targetSha())
        .doesNotContain("push only the existing target branch");
    assertThatThrownBy(() -> AgentPublication.message("unexpected", "WEB-42", List.of(API)))
        .isInstanceOf(IllegalArgumentException.class);
  }
}
