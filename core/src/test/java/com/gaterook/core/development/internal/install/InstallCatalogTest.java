package com.gaterook.core.development.internal.install;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.install.InstallCatalog.Os;
import java.util.Collections;
import java.util.List;
import org.junit.jupiter.api.Test;

/** What the catalog says of each installer comes from the catalog, per system, never from the page. */
class InstallCatalogTest {

  private static final InstallCatalog CATALOG = InstallCatalog.standard();

  private static boolean adjacent(List<String> args, String... pair) {
    return Collections.indexOfSubList(args, List.of(pair)) >= 0;
  }

  @Test
  void copilotOnWindowsIsWingetsOwnPackageForThisUserOnlyWithoutPromptsAndItsAgreementsAreSaidInWords() {
    for (String id : List.of(InstallCatalog.INSTALL, InstallCatalog.UPDATE)) {
      InstallCatalog.Method m = CATALOG.find("copilot", Os.WINDOWS, id).orElseThrow();
      List<String> args = m.interpreter();

      assertThat(m.script()).as(id).isFalse();
      assertThat(args.subList(0, 2)).as(id).containsExactly("winget", id.equals("install") ? "install" : "upgrade");
      // For this user only: a package without a user-scope installer fails in winget instead of asking for rights.
      assertThat(adjacent(args, "--scope", "user")).as(id).isTrue();
      assertThat(args).as(id).contains("--disable-interactivity");
      // Exactly that package, from the winget source only, whose terms are the ones accepted.
      assertThat(adjacent(args, "--id", "GitHub.Copilot")).as(id).isTrue();
      assertThat(args).as(id).contains("--exact");
      assertThat(adjacent(args, "--source", "winget")).as(id).isTrue();
      assertThat(args).as(id).contains("--accept-package-agreements", "--accept-source-agreements");
      assertThat(m.about().accepts()).as(id).contains("license terms").contains("winget source");
      assertThat(m.about().elevation()).as(id).isFalse();
      assertThat(m.about().installsTo()).as(id).isEqualTo("AppData/Local/Microsoft/WinGet/Packages");
      assertThat(m.about().vendorCommand()).as(id).startsWith("winget ");
    }
  }

  @Test
  void everyMethodSaysWhereItInstallsWhatItsMakerDocumentsAndThatItAsksForNoAdministratorRights() {
    for (String agent : List.of("claude-code", "codex", "cursor", "copilot", "antigravity")) {
      for (Os os : Os.values()) {
        for (String id : List.of(InstallCatalog.INSTALL, InstallCatalog.UPDATE)) {
          InstallCatalog.Method m = CATALOG.find(agent, os, id).orElseThrow();
          String where = agent + " " + os + " " + id;

          assertThat(m.about().vendorCommand()).as(where).isNotBlank();
          assertThat(m.about().installsTo()).as(where).isNotBlank().doesNotStartWith("/").doesNotContain("..");
          assertThat(m.about().elevation()).as(where).isFalse();
          // Only winget accepts agreements for the person; a script accepts none.
          assertThat(m.about().accepts() == null).as(where).isEqualTo(m.script());
        }
      }
    }
    assertThat(CATALOG.find("codex", Os.LINUX, "install").orElseThrow().about().installsTo()).isEqualTo(".local/bin");
    assertThat(CATALOG.find("cursor", Os.WINDOWS, "install").orElseThrow().about().installsTo())
        .isEqualTo("AppData/Local/cursor-agent");
  }
}
