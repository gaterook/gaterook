package com.gaterook.core.development.internal.session;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;

import java.time.Duration;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** The change a file request shows the person: hunks of a unified diff, bounded in size and in the work to make. */
class ClaudeToolsTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  private static ObjectNode edit(String before, String after) {
    return JSON.createObjectNode().put("file_path", "a.ts").put("old_string", before).put("new_string", after);
  }

  @Test
  void anEditShowsItsHunksAndAWriteItsContent() {
    assertThat(ClaudeTools.change("Edit", edit("one\ntwo\nthree", "one\nTWO\nthree")).lines())
        .containsExactly("@@ -1,3 +1,3 @@", " one", "-two", "+TWO", " three");
    ObjectNode multi = JSON.createObjectNode();
    ArrayNode edits = multi.putArray("edits");
    edits.add(edit("a", "b")).add(edit("x", "y"));
    assertThat(ClaudeTools.change("MultiEdit", multi).lines())
        .containsExactly("@@ -1,1 +1,1 @@", "-a", "+b", "@@ -1,1 +1,1 @@", "-x", "+y");
    assertThat(ClaudeTools.change("Write", JSON.createObjectNode().put("content", "hi\nthere")).lines().skip(1))
        .containsExactly("+hi", "+there");
  }

  @Test
  void aChangeOfLineEndsOnlySaysSoAndNothingIsShownForNoChangeOrAnotherTool() {
    assertThat(ClaudeTools.change("Edit", edit("one\r\ntwo", "one\ntwo"))).endsWith(" Only line endings change.");
    assertThat(ClaudeTools.change("Edit", edit("same", "same"))).isNull();
    assertThat(ClaudeTools.change("Write", JSON.createObjectNode().put("content", ""))).isNull();
    assertThat(ClaudeTools.change("Bash", JSON.createObjectNode().put("command", "ls"))).isNull();
    assertThat(ClaudeTools.change("Edit", null)).isNull();
  }

  @Test
  void aWriteWithManyShortLinesShowsAllTheContentThatFits() {
    String content = "a\n".repeat(2_001) + "last line";
    String preview = ClaudeTools.change("Write", JSON.createObjectNode().put("content", content));
    assertThat(preview).isEqualTo("@@ -1,0 +1,2002 @@\n" + "+a\n".repeat(2_001) + "+last line");
  }

  @Test
  void aLargeChangeIsCutWhereItReachesTheLimitAndCostsLittleToMake() {
    String big = "x".repeat(40) + "\n";
    assertTimeoutPreemptively(Duration.ofSeconds(5), () -> {
      String written = ClaudeTools.change("Write", JSON.createObjectNode().put("content", big.repeat(200_000)));
      // A cut line keeps its +, - or space before the "…", so the change may end two characters past the limit.
      assertThat(written.length()).isBetween(ClaudeTools.MAX_CHANGE - 50, ClaudeTools.MAX_CHANGE + 2);
      assertThat(written).endsWith("…");

      ObjectNode multi = JSON.createObjectNode();
      ArrayNode edits = multi.putArray("edits");
      for (int i = 0; i < 1_000; i++) {
        edits.add(edit(("a" + i + "\n").repeat(900), ("b" + i + "\n").repeat(900)));
      }
      String edited = ClaudeTools.change("MultiEdit", multi);
      assertThat(edited.length()).isLessThanOrEqualTo(ClaudeTools.MAX_CHANGE + 2);
      assertThat(edited).endsWith("…");
    });
    String oneLine = ClaudeTools.change("Write", JSON.createObjectNode().put("content", "y".repeat(50_000)));
    assertThat(oneLine.lines().toList()).hasSize(2).last().asString().startsWith("+y").endsWith("…");
  }
}
