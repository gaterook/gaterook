package com.gaterook.core.platform;

import java.io.IOException;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.AclEntry;
import java.nio.file.attribute.AclEntryFlag;
import java.nio.file.attribute.AclEntryPermission;
import java.nio.file.attribute.AclEntryType;
import java.nio.file.attribute.AclFileAttributeView;
import java.nio.file.attribute.DosFileAttributes;
import java.nio.file.attribute.PosixFileAttributeView;
import java.nio.file.attribute.UserPrincipal;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.BooleanSupplier;

/**
 * Owner-only access where a file system has access control lists in place of POSIX permissions (Windows, NTFS): what
 * {@code 0700} and {@code 0600} are elsewhere. A file or folder is created there with the list its folder hands down,
 * so a home, an exported key or a backup outside the user's profile ({@code D:\gaterook}) is open to whoever that
 * folder is open to, often every account of the computer.
 *
 * <p>Private means here: open to the accounts the user's own profile folder hands its files down to, and to nobody
 * else. On a stock Windows those are the user, SYSTEM and Administrators. They are read from the profile folder's
 * list, not looked up by name, for two reasons: Windows translates the names of SYSTEM and Administrators, and the
 * account that runs the core does not own everything it creates (what an elevated process creates belongs to
 * Administrators), so "the owner" could leave that account out. An account the profile folder names for itself only
 * (Windows lets an application capability pass through that one folder) is none of them: nothing created in the
 * profile is open to it. A path that is open to nobody else is left as it is: nothing is ever written for a home
 * inside the profile.
 *
 * <p>What {@link AclFileAttributeView} can do, and what it can't:
 * <ul>
 *   <li>It reads the list and replaces it whole, so the entries a folder handed down are gone after a change. It
 *       cannot mark the list as protected: when someone later changes the list of a folder above, Windows hands the
 *       entries down again. The home's own paths are judged at every start, and the key file's state is a problem
 *       the app shows.</li>
 *   <li>It cannot tell an entry that was handed down from one that was set, so a list is judged by whom it names.</li>
 *   <li>A list given when a file is created is merged with what the folder hands down, so it keeps nobody out.
 *       A new file is therefore made private right after it is created, before anything is written to it.</li>
 *   <li>Changing a folder's list changes nothing below it: what is created there afterwards gets the new entries,
 *       what was there before keeps its own. The files directly in a folder that was open are therefore closed one
 *       by one ({@link #restrictFilesIn}).</li>
 * </ul>
 * Every failure leaves the list as it was and is reported, never thrown, and a change that would shut the core itself
 * out is undone at once. Checked on Windows 11 (NTFS) with {@code OwnerOnlyAclOnWindowsTest}.
 */
public final class OwnerOnlyAcl {

  /**
   * The profile folder's list, read once when first needed. Empty where it can't be read, and where it doesn't let
   * this process read and write the profile folder itself: a list that leaves out the account the core runs as (a
   * process started without its own profile) must never be put on anything.
   */
  private static final class Profile {
    static final List<AclEntry> ACL = read();

    private static List<AclEntry> read() {
      try {
        String home = System.getProperty("user.home");
        if (home == null || home.isBlank()) {
          return List.of();
        }
        Path folder = Path.of(home);
        AclFileAttributeView view = view(folder);
        return view == null || !usable(folder) ? List.of() : List.copyOf(view.getAcl());
      } catch (IOException | RuntimeException | LinkageError e) {
        return List.of();
      }
    }
  }

  private OwnerOnlyAcl() {}

  /**
   * Makes {@code path} private when its list opens it to someone the user's profile folder isn't open to.
   *
   * @return {@code null} when {@code path} is open to nobody else: it was already, it is now, or its file system has
   *         no such lists to judge it by; else why it is still open
   */
  public static String restrict(Path path) {
    try {
      AclFileAttributeView view = view(path);
      return view == null ? null : restrict(view, Profile.ACL, Files.isDirectory(path), () -> usable(path));
    } catch (IOException | RuntimeException | LinkageError e) {
      return "its access list can't be changed (" + e + ")";
    }
  }

  /**
   * Makes the files directly in {@code folder} private, each as {@link #restrict} does: what was in a folder before
   * its list changed keeps the list it had, so a folder that was open is closed with its own files. Folders in it
   * and links are left alone.
   *
   * @return how many of its files are still open to other accounts
   */
  public static int restrictFilesIn(Path folder) {
    int open = 0;
    try (DirectoryStream<Path> files = Files.newDirectoryStream(folder)) {
      for (Path file : files) {
        if (Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS) && restrict(file) != null) {
          open++;
        }
      }
    } catch (IOException | RuntimeException e) {
      // A folder that can't be listed has nothing this can close.
    }
    return open;
  }

  /**
   * Whether the list of {@code path} opens it to someone the user's profile folder isn't open to. {@code false} also
   * where that can't be told: no such lists on the file system, or no profile folder to compare with.
   */
  public static boolean openToOthers(Path path) {
    try {
      AclFileAttributeView view = view(path);
      return view != null && opensToOthers(view.getAcl(), trusted(Profile.ACL));
    } catch (IOException | RuntimeException | LinkageError e) {
      return false;
    }
  }

  /**
   * The decision and the change, on a view: nothing when {@code reference} names nobody or the list is private
   * already; else the list is replaced by {@link #privateEntries}, checked, and put back when the change would shut
   * the caller out.
   *
   * @param reference the list of the user's profile folder
   * @param usable    whether the caller can still read and write the path, asked after the change
   * @return {@code null} when the path is open to nobody else, else why it still is
   */
  static String restrict(AclFileAttributeView view, List<AclEntry> reference, boolean directory,
      BooleanSupplier usable) throws IOException {
    Set<UserPrincipal> trusted = trusted(reference);
    List<AclEntry> before = view.getAcl();
    if (!opensToOthers(before, trusted)) {
      return null;
    }
    List<AclEntry> wanted = privateEntries(reference, directory);
    if (wanted.isEmpty()) {
      return "the user's profile folder grants nothing that could be kept";
    }
    view.setAcl(wanted);
    if (!usable.getAsBoolean()) {
      // Whoever runs the core must stay in: the owner of a path can always put its old list back.
      try {
        view.setAcl(before);
      } catch (IOException | RuntimeException e) {
        return "the new access list shut GateRook out, and the old one couldn't be put back (" + e + ")";
      }
      return "the accounts of the user's profile folder don't include the one GateRook runs as";
    }
    return opensToOthers(view.getAcl(), trusted) ? "its access list didn't change" : null;
  }

  /**
   * The accounts a private path may be open to: every one that an ALLOW entry of {@code reference} names for what is
   * created in the folder (an entry handed down to files or folders). An account the folder names only for itself is
   * left out: no file in the profile is open to it.
   */
  static Set<UserPrincipal> trusted(List<AclEntry> reference) {
    Set<UserPrincipal> trusted = new LinkedHashSet<>();
    for (AclEntry entry : reference) {
      if (entry.type() == AclEntryType.ALLOW && (entry.flags().contains(AclEntryFlag.FILE_INHERIT)
          || entry.flags().contains(AclEntryFlag.DIRECTORY_INHERIT))) {
        trusted.add(entry.principal());
      }
    }
    return trusted;
  }

  /**
   * Whether {@code acl} lets in an account that isn't {@code trusted}: an ALLOW entry of another principal, whatever
   * it grants and whether it is for the path itself or for what is created in it. Never when nobody is trusted: then
   * there is nothing to compare with, and a path isn't called open on no evidence.
   */
  static boolean opensToOthers(List<AclEntry> acl, Set<UserPrincipal> trusted) {
    if (trusted.isEmpty()) {
      return false;
    }
    for (AclEntry entry : acl) {
      if (entry.type() == AclEntryType.ALLOW && !trusted.contains(entry.principal())) {
        return true;
      }
    }
    return false;
  }

  /**
   * The list of a private path: one ALLOW entry for each {@link #trusted} account of {@code reference}, with all it
   * grants that account. A folder hands its entries down to the files and folders created in it; a file's entries are
   * its own. DENY entries and accounts that are granted nothing a list can express are left out.
   */
  static List<AclEntry> privateEntries(List<AclEntry> reference, boolean directory) {
    Set<UserPrincipal> trusted = trusted(reference);
    Map<UserPrincipal, Set<AclEntryPermission>> granted = new LinkedHashMap<>();
    for (UserPrincipal account : trusted) {
      granted.put(account, EnumSet.noneOf(AclEntryPermission.class));
    }
    for (AclEntry entry : reference) {
      if (entry.type() == AclEntryType.ALLOW && trusted.contains(entry.principal())) {
        granted.get(entry.principal()).addAll(entry.permissions());
      }
    }
    Set<AclEntryFlag> flags = directory ? EnumSet.of(AclEntryFlag.FILE_INHERIT, AclEntryFlag.DIRECTORY_INHERIT)
        : EnumSet.noneOf(AclEntryFlag.class);
    List<AclEntry> entries = new ArrayList<>();
    granted.forEach((principal, permissions) -> {
      if (!permissions.isEmpty()) {
        entries.add(AclEntry.newBuilder().setType(AclEntryType.ALLOW).setPrincipal(principal)
            .setPermissions(permissions).setFlags(flags).build());
      }
    });
    return entries;
  }

  /**
   * The ACL view of {@code path}, or {@code null} where it isn't how the path is protected: a file store without
   * such lists (FAT, exFAT), or one that has POSIX permissions, which the callers set themselves.
   */
  private static AclFileAttributeView view(Path path) throws IOException {
    var store = Files.getFileStore(path);
    if (!store.supportsFileAttributeView(AclFileAttributeView.class)
        || store.supportsFileAttributeView(PosixFileAttributeView.class)) {
      return null;
    }
    return Files.getFileAttributeView(path, AclFileAttributeView.class);
  }

  /** Whether this process can still read and write {@code path}; a read-only file counts as writable by its list. */
  private static boolean usable(Path path) {
    try {
      if (!Files.isReadable(path)) {
        return false;
      }
      if (Files.isWritable(path)) {
        return true;
      }
      DosFileAttributes dos = Files.readAttributes(path, DosFileAttributes.class);
      return !dos.isDirectory() && dos.isReadOnly();
    } catch (IOException | RuntimeException e) {
      return false;
    }
  }
}
