package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import org.junit.jupiter.api.Test;

class AgentPublicationTest {

  private static final AgentPublication.PullRequestRemote FORK = new AgentPublication.PullRequestRemote(
      "example.test/fork/api", "example.test/upstream/api", "e".repeat(64));
  private static final AgentPublication.Repository API = new AgentPublication.Repository("/tasks/api",
      "task/api", "a".repeat(40), "b".repeat(40), "c".repeat(40), "release/next", "d".repeat(40), FORK);

  @Test
  void prRequestsOnlyTheTaskBranchAndTheConfirmedHeadAndBase() {
    var web = new AgentPublication.Repository("/tasks/web\nquoted \"name\"", "task/web", "1".repeat(40),
        "2".repeat(40), "3".repeat(40), "main", "4".repeat(40), FORK);
    assertThat(AgentPublication.message("WEB-42", List.of(API, web)))
        .startsWith("Create a pull request").contains("Push only the reviewed task branch", "for that exact head and target",
            "target tip in the named PR base repository", "Origin push destination \"example.test/fork/api\"",
            "PR base repository \"example.test/upstream/api\"", "Verify the pull request URL, head and base", "\"release/next\"", API.targetSha())
        .containsSubsequence("\"/tasks/api\"", "\"task/api\"", API.reviewedHead(), "\"/tasks/web\\nquoted \\\"name\\\"\"",
            "\"task/web\"", web.reviewedHead(), "\"main\"", web.targetSha())
        .doesNotContain("push only the existing target branch");
  }

  @Test
  void aTurnTellsTheRequestFromThePersonsOtherMessages() {
    assertThat(AgentPublication.isRequest(AgentPublication.message("WEB-42", List.of(API)))).isTrue();
    assertThat(AgentPublication.isRequest("Create a pull request when the tests pass")).isFalse();
    assertThat(AgentPublication.isRequest("say Create a pull request into each selected target branch.")).isFalse();
  }
}
