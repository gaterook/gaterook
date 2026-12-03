package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.List;
import org.junit.jupiter.api.Test;

class AgentPublicationTest {

  private static final AgentPublication.PullRequestRemote FORK = new AgentPublication.PullRequestRemote(
      "example.test/fork/api", "example.test/upstream/api", "e".repeat(64));
  private static final AgentPublication.Repository API = new AgentPublication.Repository("/tasks/api",
      "task/api", "a".repeat(40), "b".repeat(40), "c".repeat(40), "release/next", "d".repeat(40), FORK);

  @Test
  void mergeBindsEachRepositoryToItsReviewedSnapshotAndExistingLocalBranch() {
    var web = new AgentPublication.Repository("/tasks/web\nquoted \"name\"", "task/web", "1".repeat(40),
        "2".repeat(40), "3".repeat(40), "main", "4".repeat(40), null);
    String message = AgentPublication.message("merge", "WEB-42", List.of(API, web));
    assertThat(message).startsWith("Merge the reviewed changes into each selected local branch")
        .contains("WEB-42", "Do not push", "uncommitted changes", "only the reviewed delta", "its own worktree",
            "Preserve its staged, unstaged and untracked files",
            "Verify the final commit SHA from each selected local ref", "in this chat for each repository")
        .containsSubsequence("\"/tasks/api\"", "\"task/api\"", API.baseSha(), API.reviewedHead(), API.reviewedTree(),
            "\"refs/heads/release/next\"", API.targetSha(), "\"/tasks/web\\nquoted \\\"name\\\"\"", "\"task/web\"",
            web.baseSha(), web.reviewedHead(), web.reviewedTree(), "\"refs/heads/main\"", web.targetSha())
        .doesNotContain(FORK.destination(), FORK.pushUrlSha256(), FORK.baseRepository(), "origin", "hosting CLI");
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
