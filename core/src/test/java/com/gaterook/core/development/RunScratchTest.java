package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

@DisabledOnOs(OS.WINDOWS)
class RunScratchTest {

  private static final String PRIVATE = "rwx------";

  @TempDir
  Path temp;

  @Test
  void aRunsFolderIsTheAccountsAloneAndFoundAgainUntilItIsDeleted() throws Exception {
    Path parent = temp.toRealPath().resolve("gaterook-501");
    RunScratch scratches = new RunScratch(parent);
    assertThat(scratches.find("dr_1")).isNull();
    Path folder = scratches.create("dr_1");
    assertThat(folder).isEqualTo(parent.resolve("dr_1")).isDirectory();
    assertThat(PosixFilePermissions.toString(Files.getPosixFilePermissions(parent))).isEqualTo(PRIVATE);
    assertThat(PosixFilePermissions.toString(Files.getPosixFilePermissions(folder))).isEqualTo(PRIVATE);
    Files.writeString(folder.resolve("screenshot-1.jpg"), "x");
    assertThat(scratches.create("dr_1")).as("made again, as it is").isEqualTo(folder);
    assertThat(folder.resolve("screenshot-1.jpg")).exists();
    assertThat(scratches.find("dr_1")).isEqualTo(folder);

    // A folder others may read isn't taken as the account's own until it is made private again.
    Files.setPosixFilePermissions(parent, PosixFilePermissions.fromString("rwxr-xr-x"));
    assertThat(scratches.find("dr_1")).isNull();
    scratches.create("dr_2");
    assertThat(scratches.find("dr_1")).isEqualTo(folder);

    scratches.delete("dr_1");
    assertThat(folder).doesNotExist();
    assertThat(parent.resolve("dr_2")).isDirectory();
  }

  @Test
  void aFolderThatIsALinkOrAFileGivesNoScratchpad() throws Exception {
    Path base = temp.toRealPath();
    Path elsewhere = Files.createDirectory(base.resolve("elsewhere"));
    Path linked = Files.createSymbolicLink(base.resolve("gaterook-501"), elsewhere);
    assertThatThrownBy(() -> new RunScratch(linked).create("dr_1")).isInstanceOf(IOException.class);
    assertThat(new RunScratch(linked).find("dr_1")).isNull();
    Path file = Files.writeString(base.resolve("gaterook-502"), "x");
    assertThatThrownBy(() -> new RunScratch(file).create("dr_1")).isInstanceOf(IOException.class);

    RunScratch scratches = new RunScratch(base.resolve("gaterook-503"));
    Path run = Files.createSymbolicLink(scratches.create("dr_0").resolveSibling("dr_1"), elsewhere);
    assertThatThrownBy(() -> scratches.create("dr_1")).isInstanceOf(IOException.class);
    assertThat(scratches.find("dr_1")).isNull();
    scratches.delete("dr_1");
    assertThat(run).isSymbolicLink();
    try (var files = Files.list(elsewhere)) {
      assertThat(files).isEmpty();
    }
  }
}
