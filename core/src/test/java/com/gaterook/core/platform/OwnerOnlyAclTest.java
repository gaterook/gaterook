package com.gaterook.core.platform;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.IOException;
import java.nio.file.AccessDeniedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.AclEntry;
import java.nio.file.attribute.AclEntryFlag;
import java.nio.file.attribute.AclEntryPermission;
import java.nio.file.attribute.AclEntryType;
import java.nio.file.attribute.AclFileAttributeView;
import java.nio.file.attribute.UserPrincipal;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;

/**
 * Which access control list makes a path private where there are no POSIX permissions, and when a list is changed:
 * the decisions of {@link OwnerOnlyAcl}, on lists and a view made here, so they are tested on every system. What
 * Windows then does with such a list is the part {@link OwnerOnlyAclOnWindowsTest} checks, there only.
 */
class OwnerOnlyAclTest {

  private record Account(String name) implements UserPrincipal {
    @Override
    public String getName() {
      return name;
    }
  }

  private static final UserPrincipal SYSTEM = new Account("NT AUTHORITY\\SYSTEM");
  private static final UserPrincipal ADMINISTRATORS = new Account("BUILTIN\\Administrators");
  private static final UserPrincipal ANN = new Account("DESKTOP-7\\ann");
  private static final UserPrincipal USERS = new Account("BUILTIN\\Users");
  private static final UserPrincipal AUTHENTICATED = new Account("NT AUTHORITY\\Authenticated Users");
  private static final UserPrincipal CREATOR_OWNER = new Account("CREATOR OWNER");

  private static final Set<AclEntryPermission> ALL = EnumSet.allOf(AclEntryPermission.class);
  private static final Set<AclEntryPermission> READ = EnumSet.of(AclEntryPermission.READ_DATA,
      AclEntryPermission.READ_ATTRIBUTES, AclEntryPermission.READ_ACL, AclEntryPermission.EXECUTE,
      AclEntryPermission.SYNCHRONIZE);
  private static final Set<AclEntryFlag> HANDED_DOWN = EnumSet.of(AclEntryFlag.FILE_INHERIT,
      AclEntryFlag.DIRECTORY_INHERIT);

  /** The list of a user's profile folder on a stock Windows: the user, SYSTEM and Administrators, in full. */
  private static final List<AclEntry> PROFILE = List.of(allow(SYSTEM, ALL, HANDED_DOWN),
      allow(ADMINISTRATORS, ALL, HANDED_DOWN), allow(ANN, ALL, HANDED_DOWN));

  /** What a folder made on {@code D:\} is handed down: every account of the computer reads it, most may write. */
  private static final List<AclEntry> ON_ANOTHER_DISK = List.of(allow(ADMINISTRATORS, ALL, HANDED_DOWN),
      allow(SYSTEM, ALL, HANDED_DOWN), allow(AUTHENTICATED, ALL, HANDED_DOWN), allow(USERS, READ, HANDED_DOWN),
      allow(ANN, ALL, Set.of()));

  private static AclEntry allow(UserPrincipal who, Set<AclEntryPermission> permissions, Set<AclEntryFlag> flags) {
    return AclEntry.newBuilder().setType(AclEntryType.ALLOW).setPrincipal(who).setPermissions(permissions)
        .setFlags(flags).build();
  }

  /**
   * A view over a list kept here; {@code stuck} ignores changes, as a file system that silently refuses them, and
   * {@code refusedAfter} writes the next one fails, as for an account that lost the right to change the list.
   */
  private static final class ListView implements AclFileAttributeView {
    private List<AclEntry> acl;
    private final boolean stuck;
    private final List<List<AclEntry>> written = new ArrayList<>();
    private int refusedAfter = Integer.MAX_VALUE;

    ListView(List<AclEntry> acl, boolean stuck) {
      this.acl = List.copyOf(acl);
      this.stuck = stuck;
    }

    @Override
    public String name() {
      return "acl";
    }

    @Override
    public UserPrincipal getOwner() {
      return ANN;
    }

    @Override
    public void setOwner(UserPrincipal owner) {
      throw new UnsupportedOperationException();
    }

    @Override
    public List<AclEntry> getAcl() {
      return acl;
    }

    @Override
    public void setAcl(List<AclEntry> entries) throws IOException {
      if (written.size() >= refusedAfter) {
        throw new AccessDeniedException("D:\\gaterook");
      }
      written.add(List.copyOf(entries));
      if (!stuck) {
        acl = List.copyOf(entries);
      }
    }
  }

  @Test
  void aPathOpenOnlyToTheProfilesAccountsIsLeftAsItIs() throws Exception {
    // Inside the profile: the same three accounts, whatever each entry grants and however it is handed down.
    ListView inProfile = new ListView(List.of(allow(SYSTEM, ALL, Set.of()), allow(ANN, READ, HANDED_DOWN),
        allow(ADMINISTRATORS, ALL, EnumSet.of(AclEntryFlag.INHERIT_ONLY, AclEntryFlag.FILE_INHERIT))), false);

    assertThat(OwnerOnlyAcl.opensToOthers(inProfile.getAcl(), OwnerOnlyAcl.trusted(PROFILE))).isFalse();
    assertThat(OwnerOnlyAcl.restrict(inProfile, PROFILE, true, () -> true)).isNull();
    assertThat(inProfile.written).as("nothing is written for a path that is private already").isEmpty();
  }

  @Test
  void anAccountTheProfileDoesNotNameOpensAPath() {
    Set<UserPrincipal> trusted = OwnerOnlyAcl.trusted(PROFILE);

    assertThat(trusted).containsExactly(SYSTEM, ADMINISTRATORS, ANN);
    assertThat(OwnerOnlyAcl.opensToOthers(ON_ANOTHER_DISK, trusted)).isTrue();
    assertThat(OwnerOnlyAcl.opensToOthers(List.of(allow(ANN, ALL, Set.of()), allow(USERS, READ, Set.of())), trusted))
        .isTrue();
    // An entry that only applies to what is created in a folder, even one that grants nothing a list here can
    // say (generic rights), still names an account the profile doesn't.
    assertThat(OwnerOnlyAcl.opensToOthers(List.of(allow(ANN, ALL, Set.of()), allow(CREATOR_OWNER, Set.of(),
        EnumSet.of(AclEntryFlag.INHERIT_ONLY, AclEntryFlag.FILE_INHERIT, AclEntryFlag.DIRECTORY_INHERIT))), trusted))
        .isTrue();
    // A DENY entry keeps someone out: it opens nothing.
    AclEntry denied = AclEntry.newBuilder().setType(AclEntryType.DENY).setPrincipal(USERS).setPermissions(ALL).build();
    assertThat(OwnerOnlyAcl.opensToOthers(List.of(allow(ANN, ALL, Set.of()), denied), trusted)).isFalse();
  }

  @Test
  void anAccountTheProfileFolderNamesOnlyForItselfIsNoneOfItsFilesAccounts() throws Exception {
    // Windows lets an application capability pass through the profile folder: an entry for that folder alone.
    UserPrincipal capability = new Account("S-1-15-3-65536-599108337-2355189375");
    List<AclEntry> profile = new ArrayList<>(PROFILE);
    profile.add(allow(capability, EnumSet.of(AclEntryPermission.EXECUTE, AclEntryPermission.SYNCHRONIZE), Set.of()));

    assertThat(OwnerOnlyAcl.trusted(profile)).containsExactly(SYSTEM, ADMINISTRATORS, ANN);
    assertThat(OwnerOnlyAcl.privateEntries(profile, true)).extracting(AclEntry::principal)
        .containsExactly(SYSTEM, ADMINISTRATORS, ANN);
    // A file in the profile isn't open to it, so a path that names it is open to someone else.
    ListView home = new ListView(List.of(allow(ANN, ALL, HANDED_DOWN), allow(capability,
        EnumSet.of(AclEntryPermission.EXECUTE), HANDED_DOWN)), false);
    assertThat(OwnerOnlyAcl.restrict(home, profile, true, () -> true)).isNull();
    assertThat(home.getAcl()).extracting(AclEntry::principal).containsExactly(SYSTEM, ADMINISTRATORS, ANN);
  }

  @Test
  void aFolderGetsTheProfilesAccountsAndHandsThemDownAFileGetsThemForItself() throws Exception {
    ListView folder = new ListView(ON_ANOTHER_DISK, false);
    ListView file = new ListView(ON_ANOTHER_DISK, false);

    assertThat(OwnerOnlyAcl.restrict(folder, PROFILE, true, () -> true)).isNull();
    assertThat(OwnerOnlyAcl.restrict(file, PROFILE, false, () -> true)).isNull();

    assertThat(folder.getAcl()).containsExactly(allow(SYSTEM, ALL, HANDED_DOWN),
        allow(ADMINISTRATORS, ALL, HANDED_DOWN), allow(ANN, ALL, HANDED_DOWN));
    assertThat(file.getAcl()).containsExactly(allow(SYSTEM, ALL, Set.of()), allow(ADMINISTRATORS, ALL, Set.of()),
        allow(ANN, ALL, Set.of()));
    assertThat(folder.written).hasSize(1);
    assertThat(OwnerOnlyAcl.opensToOthers(folder.getAcl(), OwnerOnlyAcl.trusted(PROFILE))).isFalse();
    // A second pass finds nothing to do.
    assertThat(OwnerOnlyAcl.restrict(folder, PROFILE, true, () -> true)).isNull();
    assertThat(folder.written).hasSize(1);
  }

  @Test
  void anAccountKeepsAllTheProfileGrantsItAndDenyEntriesAreLeftOut() {
    AclEntry denied = AclEntry.newBuilder().setType(AclEntryType.DENY).setPrincipal(USERS).setPermissions(ALL).build();
    List<AclEntry> profile = List.of(
        allow(ANN, EnumSet.of(AclEntryPermission.READ_DATA), Set.of()),
        allow(ANN, EnumSet.of(AclEntryPermission.WRITE_DATA), EnumSet.of(AclEntryFlag.INHERIT_ONLY,
            AclEntryFlag.FILE_INHERIT)),
        denied,
        allow(CREATOR_OWNER, Set.of(), HANDED_DOWN),
        allow(SYSTEM, ALL, HANDED_DOWN));

    assertThat(OwnerOnlyAcl.privateEntries(profile, false)).containsExactly(
        allow(ANN, EnumSet.of(AclEntryPermission.READ_DATA, AclEntryPermission.WRITE_DATA), Set.of()),
        allow(SYSTEM, ALL, Set.of()));
    // Who is granted nothing a list can say gets no entry, yet is no stranger where the profile names it.
    assertThat(OwnerOnlyAcl.trusted(profile)).containsExactly(ANN, CREATOR_OWNER, SYSTEM);
  }

  @Test
  void aChangeThatWouldShutTheCoreOutIsUndone() throws Exception {
    ListView folder = new ListView(ON_ANOTHER_DISK, false);

    String why = OwnerOnlyAcl.restrict(folder, PROFILE, true, () -> false);

    assertThat(why).contains("don't include the one GateRook runs as");
    assertThat(folder.getAcl()).as("the list it had").isEqualTo(ON_ANOTHER_DISK);
    assertThat(folder.written).hasSize(2);
  }

  @Test
  void aListThatCannotBeChangedOrPutBackIsReportedWithTheReason() throws Exception {
    ListView readOnly = new ListView(ON_ANOTHER_DISK, false);
    readOnly.refusedAfter = 0;

    // The change itself is refused: the caller of the view hears it, and the list is what it was.
    assertThatThrownBy(() -> OwnerOnlyAcl.restrict(readOnly, PROFILE, true, () -> true))
        .isInstanceOf(AccessDeniedException.class);
    assertThat(readOnly.getAcl()).isEqualTo(ON_ANOTHER_DISK);

    // The change shut the core out and the old list can't be put back: said as it is, not thrown.
    ListView lost = new ListView(ON_ANOTHER_DISK, false);
    lost.refusedAfter = 1;
    assertThat(OwnerOnlyAcl.restrict(lost, PROFILE, true, () -> false)).contains("shut GateRook out",
        "couldn't be put back", "AccessDeniedException");
  }

  @Test
  void aListThatDoesNotChangeIsReportedAsStillOpen() throws Exception {
    ListView folder = new ListView(ON_ANOTHER_DISK, true);

    assertThat(OwnerOnlyAcl.restrict(folder, PROFILE, true, () -> true)).isEqualTo("its access list didn't change");
  }

  @Test
  void withoutAProfileToCompareWithNothingIsJudgedOrChanged() throws Exception {
    ListView folder = new ListView(ON_ANOTHER_DISK, false);

    assertThat(OwnerOnlyAcl.opensToOthers(ON_ANOTHER_DISK, Set.of())).isFalse();
    assertThat(OwnerOnlyAcl.restrict(folder, List.of(), true, () -> true)).isNull();
    assertThat(folder.written).isEmpty();
    // A profile whose list grants nothing that can be kept changes nothing either, and says so.
    ListView other = new ListView(ON_ANOTHER_DISK, false);
    assertThat(OwnerOnlyAcl.restrict(other, List.of(allow(CREATOR_OWNER, Set.of(), HANDED_DOWN)), true, () -> true))
        .contains("grants nothing");
    assertThat(other.written).isEmpty();
  }

  /** On a file store whose paths are protected otherwise (POSIX permissions here), no list is read or written. */
  @Test
  void aPathOfAFileStoreWithoutSuchListsIsNeverTouched() throws Exception {
    Path dir = Files.createTempDirectory(Path.of("target").toAbsolutePath(), "owner-only-acl-");
    org.junit.jupiter.api.Assumptions.assumeTrue(Files.getFileStore(dir).supportsFileAttributeView("posix"),
        "a file store with POSIX permissions");

    assertThat(OwnerOnlyAcl.restrict(dir)).isNull();
    assertThat(OwnerOnlyAcl.openToOthers(dir)).isFalse();
    assertThat(OwnerOnlyAcl.restrict(dir.resolve("missing"))).as("a path that can't be judged is reported")
        .contains("can't be changed");
  }
}
