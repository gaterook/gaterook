package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

class ReviewFindingsTest {
  private final JsonNodeFactory json = JsonNodeFactory.instance;

  private ObjectNode observation(String text, String source, String severity, String location) {
    return json.objectNode().put("finding", text).put("from", source).put("cause", "implementation")
        .put("severity", severity).put("invariant", "A missing note stays absent").put("location", location);
  }

  @Test
  void aRepeatedIssueKeepsBothReviewersAndTheStrictestVerdict() {
    var first = observation("A missing note is returned", "code-review", "advisory", "Notes.find");
    var second = observation("Recall returns an absent note", "security", "blocking", "Notes.find");
    var other = observation("Document the missing result", "code-review", "advisory", "Guide.md");
    var reconciled = ReviewFindings.reconcile(json.arrayNode().add(first).add(second).add(other));
    assertThat(reconciled.blocking()).hasSize(1);
    var blocker = reconciled.blocking().get(0);
    assertThat(blocker.path("sources")).hasSize(2);
    assertThat(blocker.path("observations")).containsExactly(first, second);
    assertThat(blocker.path("severity").asString()).isEqualTo("blocking");
    assertThat(reconciled.advisory()).hasSize(1);
    assertThat(ReviewFindings.reconcile(json.arrayNode().add(second)).blocking().get(0).path("id"))
        .isEqualTo(blocker.path("id"));
  }

  @Test
  void onlyPriorDispatchedRepairsConsumeTheBudgetAndUnchangedInputsStopEarly() {
    ArrayNode open = ReviewFindings.reconcile(json.arrayNode().add(
        observation("Unexpected result", "code-review", "blocking", "Notes.find"))).blocking();
    var one = previous(open, 1, "first", true);
    var stopped = previous(open, 2, "second", false);
    var two = previous(open, 2, "second", true);
    assertThat(ReviewFindings.stopReason(open, List.of(one, stopped), 3, "third")).isNull();
    assertThat(ReviewFindings.stopReason(open, List.of(one, two), 3, "third")).contains("Two repair attempts");
    assertThat(ReviewFindings.stopReason(open, List.of(one), 2, "first")).contains("unchanged");
    assertThat(ReviewFindings.stopReason(open, List.of(stopped), 2, "second")).isNull();
  }

  private StageRows.Result previous(ArrayNode findings, int number, String tree, boolean dispatched) {
    ObjectNode report = json.objectNode().put("tree", tree);
    if (dispatched) report.put("back", "implementation");
    report.set("findings", findings);
    return new StageRows.Result(Stage.FINDINGS, number, "main", "done", report, null, null, null);
  }
}
