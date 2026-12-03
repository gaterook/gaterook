package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

class RunDocumentTest {

  @TempDir Path temp;

  @Test
  void readsUtf8MarkdownAndDeclinesOversizeOrBinaryContents() throws Exception {
    Path root = temp.toRealPath();
    Path plan = Files.createDirectory(root.resolve("ai")).resolve("Plan ①.MD");
    Files.writeString(plan, "# Plan\n");
    assertThat(RunDocument.read(root, List.of(root), "ai/Plan ①.MD")).isEqualTo("# Plan\n");
    Files.writeString(plan, "A".repeat(RunDocument.MAX_BYTES));
    assertThat(RunDocument.read(root, List.of(root), "ai/Plan ①.MD")).hasSize(RunDocument.MAX_BYTES);
    Files.writeString(plan, "A".repeat(RunDocument.MAX_BYTES + 1));
    assertThatThrownBy(() -> RunDocument.read(root, List.of(root), "ai/Plan ①.MD")).isInstanceOf(ProblemException.class)
        .hasMessageContaining("256 KiB");
    for (byte[] bytes : List.of(new byte[] {0x41, 0x00}, new byte[] {(byte) 0xff})) {
      Files.write(plan, bytes);
      assertThatThrownBy(() -> RunDocument.read(root, List.of(root), "ai/Plan ①.MD")).isInstanceOf(ProblemException.class)
          .hasMessageContaining("UTF-8");
    }
  }

  @Test
  void acceptsOnlyPortableRelativeDocumentNames() throws Exception {
    Path root = temp.toRealPath();
    for (String path : List.of("/outside.md", "C:/file.md", "a\\plan.md", "file.txt", "ai/../outside.md",
        ".git/info/plan.md", "a//b.md", "a./b.md", "AUX .md", "COM¹.md", "doc:stream.md", "%2e%2e/plan.md",
        "draft\nplan.md", "draft\u202eplan.md", "x".repeat(4096) + ".md")) {
      assertThatThrownBy(() -> RunDocument.read(root, List.of(root), path)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("relative path");
    }
    Files.createDirectory(root.resolve("directory.md"));
    for (String path : List.of("missing.md", "directory.md")) {
      assertThatThrownBy(() -> RunDocument.read(root, List.of(root), path)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("still exists");
    }
  }

  @Test
  void onlyReadsMembersOfAMultiRepositoryWorkspace() throws Exception {
    Path root = temp.toRealPath();
    Path first = Files.createDirectory(root.resolve("1-shop"));
    Path second = Files.createDirectory(root.resolve("2-web"));
    Files.writeString(second.resolve("plan.md"), "Web plan");
    Files.writeString(root.resolve("loose.md"), "Outside both repositories");
    assertThat(RunDocument.read(root, List.of(first, second), "2-web/plan.md")).isEqualTo("Web plan");
    assertThatThrownBy(() -> RunDocument.read(root, List.of(first, second), "loose.md"))
        .isInstanceOf(ProblemException.class).hasMessageContaining("relative path");
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void refusesAHardLinkAndANamedPipeWithoutWaitingForAWriter() throws Exception {
    Path base = temp.toRealPath();
    Path root = Files.createDirectory(base.resolve("run"));
    Path file = Files.writeString(base.resolve("notes"), "outside");
    Files.createLink(root.resolve("linked.md"), file);
    assertThat(new ProcessBuilder("mkfifo", root.resolve("pipe.md").toString()).start().waitFor()).isZero();
    for (String path : List.of("linked.md", "pipe.md")) {
      assertThatThrownBy(() -> RunDocument.read(root, List.of(root), path)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("hard or symbolic links");
    }
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void followsNoLinksAtTheFileAtItsParentOrOnTheWayToTheRunRoot() throws Exception {
    Path base = temp.toRealPath();
    Path root = Files.createDirectory(base.resolve("run"));
    Path elsewhere = Files.createDirectory(base.resolve("elsewhere"));
    Path file = Files.writeString(elsewhere.resolve("plan.md"), "outside");
    Files.createSymbolicLink(root.resolve("plan.md"), file);
    Files.createSymbolicLink(root.resolve("notes"), elsewhere);
    Files.createSymbolicLink(base.resolve("linked-run"), elsewhere);
    for (String path : List.of("plan.md", "notes/plan.md")) {
      assertThatThrownBy(() -> RunDocument.read(root, List.of(root), path)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("symbolic links");
    }
    assertThatThrownBy(() -> RunDocument.read(base, List.of(base.resolve("linked-run")), "linked-run/plan.md"))
        .isInstanceOf(ProblemException.class).hasMessageContaining("symbolic links");
  }
}
