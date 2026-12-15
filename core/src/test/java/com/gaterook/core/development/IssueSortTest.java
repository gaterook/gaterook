package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class IssueSortTest {

  private static Issue issue(String key, Instant updated, Instant created) {
    return new Issue("tk_issuesort01", key, key, "To Do", null, null, "https://example.test/" + key, updated, null,
        "PAY", "Payments", "Task", "new", created, List.of(), null, false);
  }

  @Test
  void rankIsJirasOrderOfWorkAndBindsItsOwnCursors() {
    assertThat(IssueSort.RANK.field()).isEqualTo("Rank");
    assertThat(IssueSort.RANK.direction()).isEqualTo("asc");
    assertThat(IssueSort.RANK.cursorKey("mine")).isEqualTo("RANK/mine");
    assertThat(IssueSort.UPDATED.cursorKey("mine")).isEqualTo("mine");
  }

  @Test
  void withoutARankTheRecentlyUpdatedComeFirst() {
    assertThat(IssueSort.RANK.withoutRank()).isEqualTo(IssueSort.UPDATED);
    assertThat(IssueSort.OLDEST.withoutRank()).isEqualTo(IssueSort.OLDEST);
    Instant now = Instant.parse("2026-10-22T12:30:00Z");
    List<Issue> issues = new ArrayList<>(List.of(issue("PAY-1", now.minusSeconds(60), now),
        issue("PAY-2", now, now.minusSeconds(60)), issue("PAY-3", null, now)));
    issues.sort(IssueSort.RANK.byDate());
    assertThat(issues).extracting(Issue::key).containsExactly("PAY-2", "PAY-1", "PAY-3");
  }
}
