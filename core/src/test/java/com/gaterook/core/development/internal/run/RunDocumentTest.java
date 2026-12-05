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
    assertThat(RunDocument.read(root, List.of(root), null, "ai/Plan ①.MD")).isEqualTo("# Plan\n");
    Files.writeString(plan, "A".repeat(RunDocument.MAX_BYTES));
    assertThat(RunDocument.read(root, List.of(root), null, "ai/Plan ①.MD")).hasSize(RunDocument.MAX_BYTES);
    Files.writeString(plan, "A".repeat(RunDocument.MAX_BYTES + 1));
    assertThatThrownBy(() -> RunDocument.read(root, List.of(root), null, "ai/Plan ①.MD")).isInstanceOf(ProblemException.class)
        .hasMessageContaining("256 KiB");
    for (byte[] bytes : List.of(new byte[] {0x41, 0x00}, new byte[] {(byte) 0xff})) {
      Files.write(plan, bytes);
      assertThatThrownBy(() -> RunDocument.read(root, List.of(root), null, "ai/Plan ①.MD")).isInstanceOf(ProblemException.class)
          .hasMessageContaining("UTF-8");
    }
  }

  @Test
  void readsPicturesUpTo10MiBByTheirNamesOnly() throws Exception {
    Path root = temp.toRealPath();
    Path shots = Files.createDirectories(root.resolve("2-web/ai/screenshots"));
    byte[] png = {(byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10, 0, 0x7f, (byte) 0xff};
    Files.write(shots.resolve("01 Settings.PNG"), png);
    List<Path> repositories = List.of(root.resolve("2-web"));
    assertThat(RunDocument.picture(root, repositories, null, "2-web/ai/screenshots/01 Settings.PNG")).isEqualTo(png);
    Files.write(shots.resolve("big.webp"), new byte[RunDocument.MAX_PICTURE_BYTES + 1]);
    assertThatThrownBy(() -> RunDocument.picture(root, repositories, null, "2-web/ai/screenshots/big.webp"))
        .isInstanceOf(ProblemException.class).hasMessageContaining("10 MiB");
    Files.writeString(shots.resolve("plan.md"), "# Plan");
    for (String path : List.of("2-web/ai/screenshots/plan.md", "2-web/ai/screenshots/logo.svg", "loose.png",
        "2-web/.cache/shot.png", "2-web/../2-web/ai/screenshots/01 Settings.PNG")) {
      assertThatThrownBy(() -> RunDocument.picture(root, repositories, null, path)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("PNG, JPEG, GIF or WebP picture");
    }
    assertThatThrownBy(() -> RunDocument.read(root, repositories, null, "2-web/ai/screenshots/01 Settings.PNG"))
        .isInstanceOf(ProblemException.class).hasMessageContaining("Markdown file");
  }

  @Test
  void acceptsOnlyPortableRelativeDocumentNames() throws Exception {
    Path root = temp.toRealPath();
    for (String path : List.of("/outside.md", "C:/file.md", "a\\plan.md", "file.txt", "ai/../outside.md",
        ".git/info/plan.md", "a//b.md", "a./b.md", "AUX .md", "COM¹.md", "doc:stream.md", "%2e%2e/plan.md",
        "draft\nplan.md", "draft\u202eplan.md", "x".repeat(4096) + ".md")) {
      assertThatThrownBy(() -> RunDocument.read(root, List.of(root), null, path)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("worktree or scratchpad");
    }
    Files.createDirectory(root.resolve("directory.md"));
    for (String path : List.of("missing.md", "directory.md")) {
      assertThatThrownBy(() -> RunDocument.read(root, List.of(root), null, path)).isInstanceOf(ProblemException.class)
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
    assertThat(RunDocument.read(root, List.of(first, second), null, "2-web/plan.md")).isEqualTo("Web plan");
    assertThatThrownBy(() -> RunDocument.read(root, List.of(first, second), null, "loose.md"))
        .isInstanceOf(ProblemException.class).hasMessageContaining("worktree or scratchpad");
  }

  @Test
  void readsByAnAbsolutePathInTheScratchpadOrTheWorktreeOnly() throws Exception {
    Path base = temp.toRealPath();
    Path root = Files.createDirectory(base.resolve("run"));
    Path scratch = Files.createDirectory(base.resolve("scratch"));
    byte[] jpeg = {(byte) 0xff, (byte) 0xd8, (byte) 0xff, 1};
    Files.write(Files.createDirectory(scratch.resolve("shots")).resolve("screenshot-1.jpg"), jpeg);
    Files.writeString(scratch.resolve("notes.md"), "Notes");
    Files.write(root.resolve("logo.png"), jpeg);
    Files.write(base.resolve("other.png"), jpeg);
    String shot = slashes(scratch.resolve("shots").resolve("screenshot-1.jpg"));
    assertThat(RunDocument.picture(root, List.of(root), scratch, shot)).isEqualTo(jpeg);
    assertThat(RunDocument.read(root, List.of(root), scratch, slashes(scratch.resolve("notes.md")))).isEqualTo("Notes");
    assertThat(RunDocument.picture(root, List.of(root), scratch, slashes(root.resolve("logo.png")))).isEqualTo(jpeg);
    for (String path : List.of(slashes(base.resolve("other.png")), slashes(scratch) + "/../run/logo.png",
        slashes(scratch) + "/.cache/shot.png")) {
      assertThatThrownBy(() -> RunDocument.picture(root, List.of(root), scratch, path))
          .isInstanceOf(ProblemException.class).hasMessageContaining("worktree or scratchpad");
    }
    // A run without a scratchpad reads nothing outside its worktree.
    assertThatThrownBy(() -> RunDocument.picture(root, List.of(root), null, shot))
        .isInstanceOf(ProblemException.class).hasMessageContaining("worktree or scratchpad");
  }

  private static String slashes(Path path) {
    return path.toString().replace('\\', '/');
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
      assertThatThrownBy(() -> RunDocument.read(root, List.of(root), null, path)).isInstanceOf(ProblemException.class)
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
    Files.createSymbolicLink(root.resolve("shot.png"), Files.write(elsewhere.resolve("shot.png"), new byte[] {1}));
    Files.createSymbolicLink(root.resolve("notes"), elsewhere);
    Files.createSymbolicLink(base.resolve("linked-run"), elsewhere);
    for (String path : List.of("plan.md", "notes/plan.md")) {
      assertThatThrownBy(() -> RunDocument.read(root, List.of(root), null, path)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("symbolic links");
    }
    for (String path : List.of("shot.png", "notes/shot.png")) {
      assertThatThrownBy(() -> RunDocument.picture(root, List.of(root), null, path)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("symbolic links");
    }
    assertThatThrownBy(() -> RunDocument.read(base, List.of(base.resolve("linked-run")), null, "linked-run/plan.md"))
        .isInstanceOf(ProblemException.class).hasMessageContaining("symbolic links");
    // The same in a scratchpad, named by its absolute path.
    for (String name : List.of("shot.png", "notes/shot.png")) {
      assertThatThrownBy(() -> RunDocument.picture(elsewhere, List.of(), root, root.resolve(name).toString()))
          .isInstanceOf(ProblemException.class).hasMessageContaining("symbolic links");
    }
  }
}
