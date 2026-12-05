package com.gaterook.core.development;

import com.gaterook.core.platform.NativeOs;
import java.io.IOException;
import java.nio.file.FileSystems;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;

/**
 * Where runs keep their scratchpads, as Claude Code keeps one for each session: a folder of each run's own in the
 * system's temporary folder, {@code /tmp/gaterook-<uid>/<run>}, or {@code %LOCALAPPDATA%\Temp\gaterook\<run>} on
 * Windows. It is outside every repository, so nothing in it is committed: the agent keeps its temporary files there,
 * the browser's pictures included, and the task chat shows pictures from it. Both folders are real paths (no link)
 * and the owner's alone; a parent someone else made, or one that leads elsewhere, gives the run no scratchpad.
 * Discarding the run deletes its folder; the system may clear older files on its own.
 */
final class RunScratch {

  private final Path parent;

  /** @param parent the runs' common folder, a real path whose own folder exists */
  RunScratch(Path parent) {
    this.parent = parent;
  }

  /**
   * The system's temporary folder: {@code /tmp} as on every POSIX system, never the core's own temporary folder, and
   * the account's {@code Temp} folder on Windows, where the core runs with another one.
   *
   * @param home GateRook's home: on POSIX, its owner's uid names the folder
   */
  static RunScratch system(Path home) throws IOException {
    if (NativeOs.isWindows()) {
      String local = System.getenv("LOCALAPPDATA");
      if (local == null || local.isBlank()) {
        throw new IOException("Windows names no local application data folder.");
      }
      return new RunScratch(Path.of(local, "Temp").toRealPath().resolve("gaterook"));
    }
    return new RunScratch(Path.of("/tmp").toRealPath().resolve("gaterook-" + Files.getAttribute(home, "unix:uid")));
  }

  /** {@code path} as the agent and the task chat write it: with forward slashes, also on Windows. */
  static String shown(Path path) {
    return path.toString().replace('\\', '/');
  }

  /** Makes the run's folder, owner only, and gives its real path. */
  Path create(String runId) throws IOException {
    return RunService.checkedPrivateDirectory(RunService.checkedPrivateDirectory(parent, true).resolve(runId), true);
  }

  /** The run's folder when it is there as {@link #create} left it; {@code null} otherwise. */
  Path find(String runId) {
    Path folder = parent.resolve(runId);
    try {
      return own(parent) && own(folder) ? folder : null;
    } catch (IOException e) {
      return null;
    }
  }

  /** Deletes the run's folder and what is in it; links are deleted, never followed. */
  void delete(String runId) {
    RunService.deleteTree(find(runId));
  }

  /**
   * A real folder and, on POSIX, readable by its owner alone: anyone else's such folder can't be read at all, so what
   * is read from one is the account's own.
   */
  private static boolean own(Path folder) throws IOException {
    return Files.isDirectory(folder, LinkOption.NOFOLLOW_LINKS) && folder.toRealPath().equals(folder)
        && (!FileSystems.getDefault().supportedFileAttributeViews().contains("posix")
            || Files.getPosixFilePermissions(folder, LinkOption.NOFOLLOW_LINKS)
                .equals(PosixFilePermissions.fromString("rwx------")));
  }
}
