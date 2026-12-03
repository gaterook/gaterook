package com.gaterook.core.platform;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** A grant names what its path is for: a file to read or write, or a folder, and only that. */
class FileGrantsTest {

  @TempDir
  Path dir;

  private final FileGrants grants = new FileGrants(Clock.systemUTC());

  @Test
  void aFolderPurposeTakesAnExistingFolderAndNothingElse() throws Exception {
    Path folder = Files.createDirectory(dir.resolve("project"));
    Path file = Files.writeString(dir.resolve("notes.txt"), "x");

    for (FileGrants.Purpose purpose : new FileGrants.Purpose[] {FileGrants.Purpose.PROJECT_FOLDER,
        FileGrants.Purpose.AGENT_FOLDER}) {
      assertThat(purpose.directory()).isTrue();
      assertThat(grants.take(grants.grant(folder, purpose), purpose))
          .isEqualTo(purpose == FileGrants.Purpose.PROJECT_FOLDER ? folder.toRealPath() : folder);
      assertThatThrownBy(() -> grants.grant(file, purpose)).isInstanceOf(IllegalArgumentException.class)
          .hasMessageContaining("not a folder");
      assertThatThrownBy(() -> grants.grant(dir.resolve("missing"), purpose))
          .isInstanceOf(IllegalArgumentException.class);
    }
  }

  @Test
  void anAgentFileIsARegularFileNeverAFolder() throws Exception {
    Path folder = Files.createDirectory(dir.resolve("folder"));
    Path file = Files.writeString(dir.resolve("screenshot.png"), "x");

    assertThat(FileGrants.Purpose.AGENT_FILE.directory()).isFalse();
    assertThat(FileGrants.Purpose.of("agent-file")).isEqualTo(FileGrants.Purpose.AGENT_FILE);
    assertThat(grants.take(grants.grant(file, FileGrants.Purpose.AGENT_FILE), FileGrants.Purpose.AGENT_FILE))
        .isEqualTo(file);
    assertThatThrownBy(() -> grants.grant(folder, FileGrants.Purpose.AGENT_FILE))
        .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("not a file");
  }

  @Test
  void aTokenServesItsOwnPurposeOnceAndTheOldPurposesStillTakeFilesOnly() throws Exception {
    Path folder = Files.createDirectory(dir.resolve("project"));
    String token = grants.grant(folder, FileGrants.Purpose.PROJECT_FOLDER);

    assertThatThrownBy(() -> grants.take(token, FileGrants.Purpose.AGENT_FOLDER))
        .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("something else");
    assertThatThrownBy(() -> grants.take(token, FileGrants.Purpose.PROJECT_FOLDER))
        .as("a token is redeemed once, even by a wrong purpose").isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> grants.grant(folder, FileGrants.Purpose.VAULT_TOKEN))
        .isInstanceOf(IllegalArgumentException.class);
    assertThat(FileGrants.Purpose.of("project-folder")).isEqualTo(FileGrants.Purpose.PROJECT_FOLDER);
    assertThat(FileGrants.Purpose.of("agent-folder")).isEqualTo(FileGrants.Purpose.AGENT_FOLDER);
  }
}
