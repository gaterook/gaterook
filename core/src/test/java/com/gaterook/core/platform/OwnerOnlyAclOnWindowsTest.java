package com.gaterook.core.platform;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import com.gaterook.core.secrets.internal.crypto.KeysetFile;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.AclEntry;
import java.nio.file.attribute.AclEntryFlag;
import java.nio.file.attribute.AclEntryPermission;
import java.nio.file.attribute.AclEntryType;
import java.nio.file.attribute.AclFileAttributeView;
import java.nio.file.attribute.UserPrincipal;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Set;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * {@link OwnerOnlyAcl} on a real NTFS volume: what Windows does with the lists {@link OwnerOnlyAclTest} decides on.
 * It runs on Windows only and is skipped elsewhere; it passed on Windows 11.
 *
 * <p>It works in a folder under {@code target} that is open to an account the user's profile doesn't name, the way a
 * folder on another disk is: when the build folder isn't open like that already, the test adds an account from the
 * list of the system drive's root to its own folder's list. Nothing outside the build folder is changed.
 */
class OwnerOnlyAclOnWindowsTest {

  private Path dir;
  private UserPrincipal stranger;

  @BeforeEach
  void aFolderOpenToAnAccountOutsideTheProfile() throws Exception {
    assumeTrue(NativeOs.isWindows(), "Windows only");
    dir = Files.createTempDirectory(Path.of("target").toAbsolutePath(), "owner-only-acl-");
    assumeTrue(Files.getFileStore(dir).supportsFileAttributeView(AclFileAttributeView.class),
        "a file store with access control lists");
    Set<UserPrincipal> trusted = OwnerOnlyAcl.trusted(acl(Path.of(System.getProperty("user.home"))));
    assumeTrue(!trusted.isEmpty(), "a profile folder with a list");
    AclFileAttributeView view = Files.getFileAttributeView(dir, AclFileAttributeView.class);
    stranger = Stream.concat(view.getAcl().stream(), acl(Path.of(System.getenv("SystemRoot")).getRoot()).stream())
        .filter(entry -> entry.type() == AclEntryType.ALLOW).map(AclEntry::principal)
        .filter(principal -> !trusted.contains(principal)).findFirst().orElse(null);
    assumeTrue(stranger != null, "an account that the profile's list doesn't name");
    if (!OwnerOnlyAcl.openToOthers(dir)) {
      List<AclEntry> opened = new ArrayList<>(view.getAcl());
      opened.add(AclEntry.newBuilder().setType(AclEntryType.ALLOW).setPrincipal(stranger)
          .setPermissions(AclEntryPermission.READ_DATA, AclEntryPermission.READ_ATTRIBUTES,
              AclEntryPermission.READ_ACL, AclEntryPermission.EXECUTE, AclEntryPermission.SYNCHRONIZE)
          .setFlags(AclEntryFlag.FILE_INHERIT, AclEntryFlag.DIRECTORY_INHERIT).build());
      view.setAcl(opened);
    }
  }

  @AfterEach
  void remove() throws IOException {
    if (dir == null || !Files.exists(dir)) {
      return;
    }
    try (Stream<Path> tree = Files.walk(dir)) {
      for (Path path : tree.sorted(Comparator.reverseOrder()).toList()) {
        Files.deleteIfExists(path);
      }
    }
  }

  @Test
  void aFolderOpenToOthersBecomesPrivateAndHandsThatDown() throws Exception {
    Path before = Files.writeString(dir.resolve("before.txt"), "made before");
    assertThat(OwnerOnlyAcl.openToOthers(dir)).isTrue();
    assertThat(OwnerOnlyAcl.openToOthers(before)).as("handed down when it was created").isTrue();

    GatewayPaths.ownerOnlyDirectory(dir);

    assertThat(OwnerOnlyAcl.openToOthers(dir)).isFalse();
    assertThat(acl(dir)).extracting(AclEntry::principal).doesNotContain(stranger);
    // Exactly the accounts a file in the profile is open to: not one the profile folder names for itself alone.
    assertThat(acl(dir)).extracting(AclEntry::principal).containsExactlyInAnyOrderElementsOf(
        OwnerOnlyAcl.trusted(acl(Path.of(System.getProperty("user.home")))));
    Path inProfile = Files.createTempFile(Path.of(System.getProperty("user.home")), "owner-only-acl-", ".txt");
    try {
      assertThat(acl(dir)).extracting(AclEntry::principal).containsExactlyInAnyOrderElementsOf(
          acl(inProfile).stream().map(AclEntry::principal).distinct().toList());
    } finally {
      Files.deleteIfExists(inProfile);
    }
    assertThat(Files.isReadable(dir) && Files.isWritable(dir)).as("the core is still in").isTrue();
    Path after = Files.writeString(dir.resolve("after.txt"), "made after");
    assertThat(OwnerOnlyAcl.openToOthers(after)).as("what is created now is private too").isFalse();
    assertThat(Files.readString(after)).isEqualTo("made after");
    Path folder = Files.createDirectory(dir.resolve("logs"));
    assertThat(OwnerOnlyAcl.openToOthers(Files.writeString(folder.resolve("core.log"), "line"))).isFalse();

    // What was there before keeps the list it had, until it is made private itself.
    assertThat(OwnerOnlyAcl.openToOthers(before)).isTrue();
    GatewayPaths.ownerOnlyFile(before);
    assertThat(OwnerOnlyAcl.openToOthers(before)).isFalse();
    assertThat(Files.readString(before)).isEqualTo("made before");
    // A second pass changes nothing and reports nothing.
    assertThat(OwnerOnlyAcl.restrict(dir)).isNull();
  }

  @Test
  void aHomeThatWasOpenIsClosedWithTheFilesThatWereInIt() throws Exception {
    Path home = Files.createDirectory(dir.resolve("home"));
    Path backups = Files.createDirectory(home.resolve("backups"));
    Path plugin = Files.createDirectories(home.resolve("plugins").resolve("acme"));
    Path key = Files.writeString(home.resolve("master.keyset"), "{\"cnry\":\"not a key\"}");
    Path backup = Files.writeString(backups.resolve("gateway-2026-11-01.db"), "not a database");
    Path deeper = Files.writeString(plugin.resolve("plugin.jar"), "not a jar");
    assertThat(List.of(home, backups, key, backup, deeper)).allMatch(OwnerOnlyAcl::openToOthers);

    try (GatewayPaths opened = GatewayPaths.open(home)) {
      assertThat(opened.home()).isEqualTo(home);
      assertThat(List.of(home, backups, key, backup, home.resolve("core.lock"), home.resolve("logs")))
          .noneMatch(OwnerOnlyAcl::openToOthers);
      assertThat(Files.readString(key)).isEqualTo("{\"cnry\":\"not a key\"}");
      assertThat(OwnerOnlyAcl.openToOthers(Files.writeString(backups.resolve("gateway-2026-11-08.db"), "new")))
          .isFalse();
      // What lay deeper keeps its list: a plugin's folder is closed where the core opens it.
      assertThat(OwnerOnlyAcl.openToOthers(deeper)).isTrue();
    }
    // The next start finds a private home and writes nothing.
    assertThat(OwnerOnlyAcl.restrictFilesIn(home)).isZero();
    assertThat(OwnerOnlyAcl.restrict(home)).isNull();
  }

  @Test
  void aKeyWrittenIntoAnOpenFolderIsPrivateAndTheFolderStaysAsItWas() throws Exception {
    Path backup = dir.resolve("key-backup.json");

    KeysetFile.writeAtomically(backup, "{\"cnry\":\"not a key\"}".getBytes(StandardCharsets.UTF_8), false);

    assertThat(Files.readString(backup)).isEqualTo("{\"cnry\":\"not a key\"}");
    assertThat(OwnerOnlyAcl.openToOthers(backup)).isFalse();
    assertThat(OwnerOnlyAcl.openToOthers(dir)).as("the folder a person chose is theirs to share").isTrue();
    try (Stream<Path> listing = Files.list(dir)) {
      assertThat(listing).as("no temporary file left").containsExactly(backup);
    }
  }

  @Test
  void aKeyFileOpenToOthersIsAProblemThatFixPermissionsRemoves() throws Exception {
    KeysetFile file = new KeysetFile(dir);
    Files.writeString(file.path(), "{\"cnry\":\"not a key\"}");
    assertThat(file.problems()).contains("perms");

    file.fixPermissions();

    assertThat(file.problems()).doesNotContain("perms");
    assertThat(OwnerOnlyAcl.openToOthers(file.path())).isFalse();
    assertThat(OwnerOnlyAcl.openToOthers(dir)).as("its folder with it").isFalse();
    assertThat(Files.readString(file.path())).isEqualTo("{\"cnry\":\"not a key\"}");
  }

  private static List<AclEntry> acl(Path path) throws IOException {
    return Files.getFileAttributeView(path, AclFileAttributeView.class).getAcl();
  }
}
