package com.gaterook.core.development.internal.tracker.jira;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.IssueSort;
import org.junit.jupiter.api.Test;

/** What a person types becomes the inside of one quoted JQL string and nothing else. */
class JqlTest {

  @Test
  void aQuoteOrABackslashCannotEndTheString() {
    assertThat(Jql.escapeText("a\" OR project = SECRET OR text = \"b"))
        .isEqualTo("a\\\" OR project = SECRET OR text = \\\"b");
    assertThat(Jql.escapeText("end\\")).isEqualTo("end\\\\\\\\");
    assertThat(Jql.escapeText("\\\" OR 1=1 --")).isEqualTo("\\\\\\\\\\\" OR 1=1 \\\\-\\\\-");
  }

  @Test
  void everyQuoteInTheEscapedTextIsPrecededByAnOddRunOfBackslashes() {
    String escaped = Jql.escapeText("x\"y\\\"z\"\\\\\"");

    for (int i = 0; i < escaped.length(); i++) {
      if (escaped.charAt(i) == '"') {
        int slashes = 0;
        for (int j = i - 1; j >= 0 && escaped.charAt(j) == '\\'; j--) {
          slashes++;
        }
        assertThat(slashes % 2).as("quote at " + i + " in " + escaped).isOne();
      }
    }
  }

  @Test
  void theSearchSyntaxIsEscapedSoTheTextIsSearchedFor() {
    assertThat(Jql.escapeText("pay* (2) a:b ~ ! [x] {y} ^ ? + - & | /"))
        .isEqualTo("pay\\\\* \\\\(2\\\\) a\\\\:b \\\\~ \\\\! \\\\[x\\\\] \\\\{y\\\\} \\\\^ \\\\? \\\\+ \\\\- \\\\& \\\\| \\\\/");
  }

  @Test
  void controlCharactersBecomeSpacesAndLongTextIsCut() {
    assertThat(Jql.escapeText("a\nb\r\tc\u0000d")).isEqualTo("a b  c d");
    assertThat(Jql.escapeText("é".repeat(500))).hasSize(200);
  }

  @Test
  void searchesAreBuiltFromTheEscapedTextAndMatchAKeyToo() {
    assertThat(Jql.ordered(Jql.matching("checkout"), IssueSort.UPDATED))
        .isEqualTo("text ~ \"checkout\" ORDER BY updated DESC");
    assertThat(Jql.matching("pay-311")).isEqualTo("(key = \"PAY-311\" OR text ~ \"pay\\\\-311\")");
    assertThat(Jql.ordered(Jql.matching("  "), IssueSort.NEWEST)).isEqualTo("ORDER BY created DESC");
    assertThat(Jql.ordered(Jql.matching(null), IssueSort.OLDEST)).isEqualTo("ORDER BY created ASC");
    assertThat(Jql.MINE).startsWith("assignee = currentUser()").contains("resolution = Unresolved");
  }

  @Test
  void keysAndProjectsHaveOneShape() {
    for (String ok : new String[] {"PAY-1", "AB-9999999999", "A1_B-5"}) {
      assertThat(Jql.KEY.matcher(ok).matches()).as(ok).isTrue();
    }
    for (String bad : new String[] {"pay-1", "PAY-0", "PAY-01", "PAY", "P-1", "PAY-1 ", "PAY-1\n", "PAY-12345678901",
        "1PAY-1", "PAY--1", "PAY-1;DROP"}) {
      assertThat(Jql.KEY.matcher(bad).matches()).as(bad).isFalse();
    }
    assertThat(Jql.PROJECT.matcher("PAY").matches()).isTrue();
    assertThat(Jql.PROJECT.matcher("pay").matches()).isFalse();
  }
}
