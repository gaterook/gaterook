package com.gaterook.core.platform;

import com.gaterook.core.platform.boot.GatewayStartupException;
import com.gaterook.core.platform.boot.StartupReason;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.channels.OverlappingFileLockException;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileSystems;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermission;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The gateway home ({@code ~/.gaterook}) and its layout. Opening it creates the directories owner-only (0700),
 * prepares {@code gateway.db} as 0600 before SQLite creates it (SQLite gives {@code -wal} and {@code -shm} the
 * database's permissions) and takes {@code core.lock}: one core per home, a second one fails with {@code DB_LOCKED}
 * instead of sharing the database with it.
 *
 * <p>On file systems without POSIX permissions (Windows) the access control lists stand for them. Inside the user's
 * profile a folder hands down a list that is open to the user, SYSTEM and Administrators only, and nothing is
 * changed. A home somewhere else ({@code D:\gaterook}) is handed down whatever its folder is open to, so its folders,
 * {@code core.lock} and {@code gateway.db} get the profile folder's accounts instead ({@link OwnerOnlyAcl}), at every
 * start; what is created in them afterwards is handed that down, and the files that were directly in the home, its
 * logs, backups, {@code tmp} and {@code run} before are closed at the start that finds the folder open. What
 * {@code AclFileAttributeView} can't do stays open: the list isn't protected against entries a folder above hands
 * down later, and what lay deeper in such a home before (a plugin's or a server's folder) keeps the list it had
 * (checked on Windows 11, report 12 §6). On Windows the home also gets a medium
 * mandatory label with no-read-up, no-write-up and no-execute-up, inherited by everything in it
 * ({@link NativeOs#closeToLowIntegrity}): plugin hosts and MCP servers run at low integrity there, and read in it
 * only the folders labelled low (a server's work folder, a plugin's data folder: each keeps its label, so they are
 * open to one another too).
 */
public final class GatewayPaths implements AutoCloseable {

  private static final Logger log = LoggerFactory.getLogger(GatewayPaths.class);

  private static final Set<PosixFilePermission> OWNER_DIR = PosixFilePermissions.fromString("rwx------");
  private static final Set<PosixFilePermission> OWNER_FILE = PosixFilePermissions.fromString("rw-------");

  private final Path home;
  private final boolean databaseExisted;
  private final FileChannel lockChannel;
  private final FileLock lock;

  private GatewayPaths(Path home, boolean databaseExisted, FileChannel lockChannel, FileLock lock) {
    this.home = home;
    this.databaseExisted = databaseExisted;
    this.lockChannel = lockChannel;
    this.lock = lock;
  }

  /**
   * Opens {@code home}: creates the layout and takes the home lock.
   *
   * @throws GatewayStartupException {@code DB_LOCKED} when another core holds the home
   */
  public static GatewayPaths open(Path home) {
    Path root = home.toAbsolutePath().normalize();
    try {
      int stillOpen = 0;
      for (Path dir : new Path[] {root, root.resolve("logs"), root.resolve("backups"), root.resolve("tmp"),
          root.resolve("run")}) {
        // Asked before the folder is closed: what was in an open folder keeps the list it was created with.
        boolean wasOpen = OwnerOnlyAcl.openToOthers(dir);
        ownerOnlyDirectory(dir);
        if (wasOpen) {
          stillOpen += OwnerOnlyAcl.restrictFilesIn(dir);
        }
      }
      String open = OwnerOnlyAcl.restrict(root);
      if (open != null) {
        log.warn("GateRook's home {} stays open to other accounts of this computer: {}", root, open);
      } else if (stillOpen > 0) {
        log.warn("{} file(s) in GateRook's home {} stay open to other accounts of this computer: their access lists "
            + "couldn't be changed", stillOpen, root);
      }
      if (NativeOs.isWindows()) {
        String why = NativeOs.closeToLowIntegrity(root);
        if (why != null) {
          log.warn("GateRook's home isn't closed to low integrity ({}): plugins and MCP servers sandboxed at low "
              + "integrity can read it", why);
        }
      }
      Path lockFile = root.resolve("core.lock");
      FileChannel channel = FileChannel.open(lockFile, StandardOpenOption.CREATE, StandardOpenOption.WRITE);
      FileLock lock;
      try {
        lock = channel.tryLock();
      } catch (OverlappingFileLockException e) {
        lock = null;
      }
      if (lock == null) {
        channel.close();
        throw new GatewayStartupException(StartupReason.DB_LOCKED,
            "Another GateRook core is using " + root + " (" + lockFile.getFileName() + " is locked)");
      }
      channel.truncate(0);
      channel.write(ByteBuffer.wrap((ProcessHandle.current().pid() + "\n").getBytes(StandardCharsets.US_ASCII)));
      ownerOnlyFile(lockFile);

      Path database = root.resolve("gateway.db");
      boolean existed = Files.exists(database) && Files.size(database) > 0;
      if (!Files.exists(database)) {
        Files.createFile(database);
      }
      ownerOnlyFile(database);
      return new GatewayPaths(root, existed, channel, lock);
    } catch (IOException e) {
      throw new UncheckedIOException("Can't prepare the gateway home " + root, e);
    }
  }

  public Path home() {
    return home;
  }

  /** {@code gateway.db}, the SQLite database. */
  public Path database() {
    return home.resolve("gateway.db");
  }

  /** Whether {@code gateway.db} had content before this start: no means first run. */
  public boolean databaseExisted() {
    return databaseExisted;
  }

  public Path logs() {
    return home.resolve("logs");
  }

  /** Database backups, weekly and pre-migration (never the master key). */
  public Path backups() {
    return home.resolve("backups");
  }

  /** {@code java.io.tmpdir} of the core and its children. */
  public Path tmp() {
    return home.resolve("tmp");
  }

  /** Runtime files: broker socket names, pid files of child processes. */
  public Path run() {
    return home.resolve("run");
  }

  /** Releases the home lock. */
  @Override
  public void close() {
    try {
      if (lock.isValid()) {
        lock.release();
      }
      lockChannel.close();
    } catch (IOException e) {
      // The lock goes away with the process anyway.
    }
  }

  /**
   * Creates {@code dir} if needed and makes it 0700. Without POSIX permissions, a folder whose access control list
   * opens it to accounts the user's profile isn't open to gets the profile's accounts instead ({@link OwnerOnlyAcl});
   * that is best effort, and a list that can't be changed stays as it is.
   */
  public static void ownerOnlyDirectory(Path dir) throws IOException {
    if (posix()) {
      if (!Files.isDirectory(dir)) {
        Files.createDirectories(dir, PosixFilePermissions.asFileAttribute(OWNER_DIR));
      }
      Files.setPosixFilePermissions(dir, OWNER_DIR);
    } else {
      Files.createDirectories(dir);
      OwnerOnlyAcl.restrict(dir);
    }
  }

  /** Makes an existing file 0600; without POSIX permissions, private the way {@link #ownerOnlyDirectory} does. */
  public static void ownerOnlyFile(Path file) throws IOException {
    if (posix()) {
      Files.setPosixFilePermissions(file, OWNER_FILE);
    } else {
      OwnerOnlyAcl.restrict(file);
    }
  }

  private static boolean posix() {
    return FileSystems.getDefault().supportedFileAttributeViews().contains("posix");
  }

  @Override
  public String toString() {
    return "GatewayPaths[" + home + "]";
  }
}
