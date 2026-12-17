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
            "target branch in the named PR base repository", "Origin push destination \"example.test/fork/api\"",
            "PR base repository \"example.test/upstream/api\"", "Verify the pull request URL, head and base", "\"release/next\"", API.targetSha())
        .containsSubsequence("\"/tasks/api\"", "\"task/api\"", API.reviewedHead(), "\"/tasks/web\\nquoted \\\"name\\\"\"",
            "\"task/web\"", web.reviewedHead(), "\"main\"", web.targetSha())
        .doesNotContain("push only the existing target branch");
  }

  @Test
  void aPullRequestTargetMayTakeOtherMergesButMustStillHoldTheReviewedTip() {
    assertThat(AgentPublication.message("WEB-42", List.of(API)))
        .contains("still contains the commit listed for it", "other merges into a target since the review are expected",
            "If a target no longer contains its listed commit", "stop and report what changed",
            "Target branch \"release/next\" at \"" + API.targetSha() + "\"")
        .doesNotContain("Verify the current target tip");
  }

  @Test
  void aRepositoryActionNamesTheRequestedModeAndNeverDelegatesTheManualForm() {
    assertThat(AgentPublication.message("WEB-42", List.of(API), "regular"))
        .contains("regular pull request", "Do not change any other repository");
    assertThat(AgentPublication.message("WEB-42", List.of(API), "draft"))
        .contains("draft pull request", "Do not change any other repository");
    assertThat(AgentPublication.message("WEB-42", List.of(API), "manual"))
        .contains("Push only the reviewed task branch", "Do not create a pull request", "Do not change any other repository")
        .doesNotContain("Open or reuse", "Create a pull request");
  }

  @Test
  void localMergeNamesTheTaskBranchAndItsTarget() {
    var shop = new AgentPublication.Repository("1-shop", "task/shop", "a".repeat(40), "b".repeat(40),
        "c".repeat(40), "develop", "d".repeat(40), null);
    var web = new AgentPublication.Repository("2-web\nquoted \"name\"", "task/web", "1".repeat(40),
        "2".repeat(40), "3".repeat(40), "develop", "4".repeat(40), null);
    assertThat(AgentPublication.merge("PAY-311", List.of(shop)))
        .isEqualTo("Merge the reviewed work for \"PAY-311\" locally using Git. Never force, reset, or push.\n\n"
            + "Worktree \"1-shop\"\nTask branch \"task/shop\" into \"develop\".\n\n" + AgentPublication.MERGE_REMINDER)
        .doesNotContain(shop.baseSha(), shop.reviewedHead(), shop.reviewedTree(), shop.targetSha());
    var alone = new AgentPublication.Repository(".", shop.branch(), shop.baseSha(), shop.reviewedHead(),
        shop.reviewedTree(), shop.target(), shop.targetSha(), null);
    assertThat(AgentPublication.merge("PAY-311", List.of(alone)))
        .contains("Task branch \"task/shop\" into \"develop\".").doesNotContain("Worktree \"");
    assertThat(AgentPublication.merge("PAY-311", List.of(shop, web)))
        .contains("Worktree \"1-shop\"", "Task branch \"task/shop\" into \"develop\".",
            "Worktree \"2-web\\nquoted \\\"name\\\"\"", "Task branch \"task/web\" into \"develop\".")
        .containsOnlyOnce(AgentPublication.MERGE_REMINDER).endsWith(AgentPublication.MERGE_REMINDER)
        .doesNotContain("Reviewed HEAD", "Reviewed tree", "Run base", shop.reviewedHead(), web.targetSha());
  }

  @Test
  void aLocalMergeRequestPointsTheAgentToTheMergeStepsOfItsTaskInstructions() {
    assertThat(AgentPublication.MERGE_REMINDER).startsWith("Follow the merge steps in your task instructions")
        .contains("leave the task branch as reviewed", "temporary worktree", "only by fast-forward",
            "Use Git directly", "If the target moves", "rebuild and retest")
        .doesNotContain("merge_checkpoint", "requestId");
  }
}
