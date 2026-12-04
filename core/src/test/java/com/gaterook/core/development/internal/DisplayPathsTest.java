package com.gaterook.core.development.internal;

import static org.assertj.core.api.Assertions.assertThat;

import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;

/** A path under the home folder is shown from {@code ~}; any other as it is. */
@DisabledOnOs(OS.WINDOWS)
class DisplayPathsTest {

  private static final Path HOME = Path.of("/home/ada");

  @Test
  void aPathUnderTheHomeFolderStartsFromTildeAndAnyOtherIsShownWhole() {
    assertThat(DisplayPaths.display(HOME.resolve(".claude"), HOME)).isEqualTo("~/.claude");
    assertThat(DisplayPaths.display(HOME.resolve(".local/bin/claude"), HOME)).isEqualTo("~/.local/bin/claude");
    assertThat(DisplayPaths.display(HOME, HOME)).isEqualTo("~");
    assertThat(DisplayPaths.display(Path.of("/opt/homebrew/bin/codex"), HOME)).isEqualTo("/opt/homebrew/bin/codex");
    // A sibling whose name only starts like the home folder isn't under it, and dots are resolved first.
    assertThat(DisplayPaths.display(Path.of("/home/adam/.codex"), HOME)).isEqualTo("/home/adam/.codex");
    assertThat(DisplayPaths.display(Path.of("/home/ada/../bob/.codex"), HOME)).isEqualTo("/home/bob/.codex");
    assertThat(DisplayPaths.display(null, HOME)).isNull();
  }

  @Test
  void aTextNamesEachPathUnderTheHomeFolderFromTildeAndLeavesEveryOtherAlone() {
    assertThat(DisplayPaths.inText("/home/ada/code/api is not a git repository.", HOME))
        .isEqualTo("~/code/api is not a git repository.");
    assertThat(DisplayPaths.inText("Cannot run program \"/home/ada/.local/bin/claude\" (in directory "
        + "\"/home/ada/code/api/.worktrees/pay-311\"): error=2", HOME))
        .isEqualTo("Cannot run program \"~/.local/bin/claude\" (in directory \"~/code/api/.worktrees/pay-311\"): "
            + "error=2");
    // Only the home folder itself: not a sibling that starts like it, not a folder that ends like it.
    assertThat(DisplayPaths.inText("/home/adam/x, /srv/home/ada/x and /opt/x", HOME))
        .isEqualTo("/home/adam/x, /srv/home/ada/x and /opt/x");
    assertThat(DisplayPaths.inText("$1 \\ /home/ada/x", HOME)).isEqualTo("$1 \\ ~/x");
    assertThat(DisplayPaths.inText("/x/y", Path.of("/"))).isEqualTo("/x/y");
    assertThat(DisplayPaths.inText(null, HOME)).isNull();
  }
}
