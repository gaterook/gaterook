package com.gaterook.core.development.internal.agents;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.DevelopmentAgents;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.testfixtures.TestCore;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;

/**
 * The accounts of the coding agents on a whole core: the usual accounts, added accounts with folders of their own under
 * the home, and every way a name, an id or a folder could be made to point somewhere else.
 */
class AgentAccountsIT {

  private static TestCore core;
  private static AgentAccounts accounts;
  private static Path userHome;
  private static Path agents;

  @BeforeAll
  static void start() throws Exception {
    userHome = Files.createTempDirectory("gw-agent-user-");
    core = TestCore.start("agent-accounts", "--gateway.development.user-home=" + userHome);
    accounts = core.bean(AgentAccounts.class);
    agents = core.home().resolve("agents");
  }

  @AfterAll
  static void stop() {
    core.close();
  }

  private static ProblemException.Kind kind(Runnable r) {
    try {
      r.run();
    } catch (ProblemException e) {
      return e.kind();
    }
    return null;
  }

  @Test
  void everyAgentHasAUsualAccountAtTheVendorsFolderThatIsTheDefaultAndNeverDeleted() throws Exception {
    List<AgentAccounts.Account> all = accounts.list();
    List<AgentAccounts.Account> usuals = all.stream().filter(AgentAccounts.Account::usual).toList();

    assertThat(usuals).extracting(AgentAccounts.Account::agent).containsExactly("claude-code", "codex", "cursor",
        "copilot", "antigravity");
    assertThat(all).allSatisfy(a -> assertThat(a.verified()).isTrue());
    for (String agent : usuals.stream().map(AgentAccounts.Account::agent).toList()) {
      assertThat(all.stream().filter(a -> a.agent().equals(agent) && a.isDefault())).as(agent + " has one default")
          .hasSize(1);
    }
    assertThat(accounts.list("claude-code").getFirst().folder()).isEqualTo(userHome.resolve(".claude"));
    assertThat(accounts.list("cursor").getFirst().folder()).isEqualTo(userHome.resolve(".cursor"));
    assertThat(accounts.list("antigravity").getFirst().folder()).isNull();

    Path usual = Files.createDirectories(userHome.resolve(".claude"));
    Files.writeString(usual.resolve("credentials"), "mine");
    AgentAccounts.Account a = accounts.list("claude-code").getFirst();
    assertThat(kind(() -> accounts.remove(a.id(), a.version()))).isEqualTo(ProblemException.Kind.UNPROCESSABLE);
    assertThat(usual.resolve("credentials")).hasContent("mine");
    assertThat(accounts.folderFor(a.id())).isNull();
  }

  @Test
  void modelHistoryStartsFromIntactOpenedRunsAndKeepsTheLatestThreeDistinctChoicesPerAccount() {
    var account = accounts.add("cursor", "Model history");
    var other = accounts.add("cursor", "Separate history");
    try {
      RunRows runs = core.bean(RunRows.class);
      for (int i = 0; i < 5; i++) {
        String model = List.of("alpha", "beta", "alpha", "unopened", "changed").get(i);
        var run = new DevelopmentRunEntity("tracker", "jira", "BUG-1", null, "Example", "BUG", userHome.toString(),
            "cursor", account.id(), "edit", model, null, "work", "main", "[]", Instant.ofEpochSecond(i + 1));
        if (!model.equals("unopened")) run.setSessionId("session");
        runs.insert(run);
        if (model.equals("changed")) {
          core.jdbc().update("UPDATE development_run SET model='forged' WHERE id=?", run.getId());
        }
      }
      assertThat(accounts.recentModels(account.id())).containsExactly("alpha", "beta");
      accounts.rememberSelection(account.id(), "gamma", "high");
      accounts.rememberSelection(account.id(), null, "low");
      assertThat(accounts.lastSelection(account.id())).isEqualTo(new AgentAccounts.Selection(null, "low"));
      accounts.rememberSelection(account.id(), "alpha", "max");
      accounts.rememberSelection(account.id(), "sk-proj-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", "low");
      assertThat(accounts.lastUsed().map(AgentAccounts.Account::id)).contains(account.id());
      assertThat(accounts.recentModels(account.id())).containsExactly("alpha", "", "gamma");
      assertThat(accounts.lastSelection(account.id())).isEqualTo(new AgentAccounts.Selection("alpha", "max"));
      assertThat(accounts.get(account.id()).version()).isEqualTo(account.version());
      assertThat(accounts.recentModels(other.id())).isEmpty();
      assertThat(accounts.lastSelection(other.id())).isEqualTo(new AgentAccounts.Selection(null, null));
      core.jdbc().update("UPDATE agent_account SET recent_effort='low' WHERE id=?", account.id());
      assertThat(kind(() -> accounts.lastSelection(account.id()))).isEqualTo(ProblemException.Kind.CONFLICT);
      assertThat(accounts.lastUsed()).isEmpty();
      core.jdbc().update("UPDATE agent_account SET recent_effort='max' WHERE id=?", account.id());
      core.jdbc().update("UPDATE agent_account SET recent_models=? WHERE id=?", "forged", account.id());
      assertThat(kind(() -> accounts.recentModels(account.id()))).isEqualTo(ProblemException.Kind.CONFLICT);
    } finally {
      core.jdbc().update("DELETE FROM development_run WHERE account_id=?", account.id());
      accounts.remove(account.id(), account.version());
      accounts.remove(other.id(), other.version());
    }
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void anAddedAccountGetsAnOwnerOnlyFolderNamedByASlugOfItsNameUniquePerAgent() throws Exception {
    AgentAccounts.Account work = accounts.add("codex", "Work");
    AgentAccounts.Account again = accounts.add("codex", "work!");
    AgentAccounts.Account other = accounts.add("copilot", "Work");

    assertThat(work.folder()).isEqualTo(agents.resolve("codex").resolve("work"));
    assertThat(again.folder()).isEqualTo(agents.resolve("codex").resolve("work-2"));
    assertThat(other.folder()).isEqualTo(agents.resolve("copilot").resolve("work"));
    for (Path p : List.of(agents, agents.resolve("codex"), work.folder(), again.folder())) {
      assertThat(PosixFilePermissions.toString(Files.getPosixFilePermissions(p))).as(p.toString())
          .isEqualTo("rwx------");
    }
    assertThat(work.usual()).isFalse();
    assertThat(work.isDefault()).isFalse();
    assertThat(accounts.folderFor(work.id())).isEqualTo(work.folder());
    assertThat(kind(() -> accounts.add("codex", "WORK"))).isEqualTo(ProblemException.Kind.UNPROCESSABLE);
  }

  @Test
  void aNameNeverBecomesAPathTheSlugIsMadeHereFromLettersAndDigitsOnly() {
    for (String hostile : List.of("../../etc/passwd", "..", "/abs/olute", "a/b\\c", "C:\\Windows", "name\u0000x",
        "ünï cödé", "💥", "x".repeat(40))) {
      AgentAccounts.Account a = hostile.contains("\u0000") ? null : accounts.add("cursor", hostile);
      if (a == null) {
        assertThat(kind(() -> accounts.add("cursor", hostile))).isEqualTo(ProblemException.Kind.UNPROCESSABLE);
        continue;
      }
      assertThat(a.folder().getParent()).as(hostile).isEqualTo(agents.resolve("cursor"));
      assertThat(a.folder().getFileName().toString()).as(hostile).matches("[a-z0-9-]{1,32}");
    }
    for (String bad : new String[] {null, "", "   ", "line\nbreak", "tab\there", "y".repeat(41)}) {
      assertThat(kind(() -> accounts.add("cursor", bad))).as(String.valueOf(bad))
          .isEqualTo(ProblemException.Kind.UNPROCESSABLE);
    }
    assertThat(kind(() -> accounts.add("../claude-code", "x"))).isEqualTo(ProblemException.Kind.NOT_FOUND);
    assertThat(kind(() -> accounts.add(null, "x"))).isEqualTo(ProblemException.Kind.NOT_FOUND);
    assertThat(kind(() -> accounts.get("aa_nothingtofind"))).isEqualTo(ProblemException.Kind.NOT_FOUND);
    assertThat(kind(() -> accounts.get("../../x"))).isEqualTo(ProblemException.Kind.NOT_FOUND);
  }

  @Test
  void antigravityKeepsOneAccountOnly() {
    assertThat(accounts.list("antigravity")).hasSize(1);
    assertThat(kind(() -> accounts.add("antigravity", "Second"))).isEqualTo(ProblemException.Kind.UNPROCESSABLE);
    assertThat(accounts.list("antigravity")).hasSize(1);
  }

  @Test
  void renameAndRemoveNeedTheVersionThePersonSawAndAStaleOneIsA409() {
    AgentAccounts.Account a = accounts.add("claude-code", "Rename me");

    assertThat(kind(() -> accounts.rename(a.id(), "Renamed", a.version() + 5))).isEqualTo(ProblemException.Kind.CONFLICT);
    AgentAccounts.Account renamed = accounts.rename(a.id(), "Renamed", a.version());
    assertThat(renamed.name()).isEqualTo("Renamed");
    assertThat(renamed.version()).isGreaterThan(a.version());
    assertThat(renamed.verified()).isTrue();
    assertThat(renamed.folder()).isEqualTo(a.folder());
    // The old version is stale now.
    assertThat(kind(() -> accounts.rename(a.id(), "Again", a.version()))).isEqualTo(ProblemException.Kind.CONFLICT);
    assertThat(kind(() -> accounts.remove(a.id(), a.version()))).isEqualTo(ProblemException.Kind.CONFLICT);
    assertThat(kind(() -> accounts.rename(a.id(), "Usual", renamed.version()))).isEqualTo(
        ProblemException.Kind.UNPROCESSABLE);
    assertThat(a.folder()).exists();
    accounts.remove(a.id(), renamed.version());
    assertThat(a.folder()).doesNotExist();
  }

  @Test
  void makeDefaultLeavesExactlyOneDefaultPerAgentAndRemovingTheDefaultHandsItBackToTheUsualOne() {
    AgentAccounts.Account usual = accounts.list("codex").stream().filter(AgentAccounts.Account::usual).findFirst()
        .orElseThrow();
    AgentAccounts.Account one = accounts.add("codex", "Default one");
    AgentAccounts.Account two = accounts.add("codex", "Default two");

    accounts.makeDefault(two.id());
    assertThat(accounts.list("codex").stream().filter(AgentAccounts.Account::isDefault)).extracting(
        AgentAccounts.Account::id).containsExactly(two.id());
    accounts.makeDefault(one.id());
    assertThat(accounts.list("codex").stream().filter(AgentAccounts.Account::isDefault)).extracting(
        AgentAccounts.Account::id).containsExactly(one.id());
    assertThat(accounts.list("codex")).allSatisfy(a -> assertThat(a.verified()).isTrue());

    accounts.remove(one.id(), accounts.get(one.id()).version());
    assertThat(accounts.list("codex").stream().filter(AgentAccounts.Account::isDefault)).extracting(
        AgentAccounts.Account::id).containsExactly(usual.id());
    accounts.remove(two.id(), accounts.get(two.id()).version());
  }

  @Test
  void removeDeletesOnlyTheAccountsOwnFolderAndNeverFollowsALinkInsideIt() throws Exception {
    AgentAccounts.Account mine = accounts.add("copilot", "Mine");
    AgentAccounts.Account sibling = accounts.add("copilot", "Sibling");
    Path outside = Files.createDirectories(Files.createTempDirectory("gw-agent-outside-").resolve("keep"));
    Files.writeString(outside.resolve("precious"), "do not delete");
    Files.createDirectories(mine.folder().resolve("sub/deeper"));
    Files.writeString(mine.folder().resolve("sub/deeper/token"), "x");
    Files.writeString(sibling.folder().resolve("token"), "sibling");
    if (!System.getProperty("os.name").toLowerCase().contains("windows")) {
      Files.createSymbolicLink(mine.folder().resolve("sub/link"), outside);
      Files.createSymbolicLink(mine.folder().resolve("filelink"), outside.resolve("precious"));
    }

    accounts.remove(mine.id(), mine.version());

    assertThat(mine.folder()).doesNotExist();
    assertThat(outside.resolve("precious")).hasContent("do not delete");
    assertThat(sibling.folder().resolve("token")).hasContent("sibling");
    assertThat(agents.resolve("copilot")).exists();
    assertThat(kind(() -> accounts.get(mine.id()))).isEqualTo(ProblemException.Kind.NOT_FOUND);
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void aFolderThatTurnedIntoALinkOutOfTheAgentsFolderIsNeitherUsedNorRemoved() throws Exception {
    AgentAccounts.Account a = accounts.add("cursor", "Linked");
    Path outside = Files.createDirectories(Files.createTempDirectory("gw-agent-outside-").resolve("target"));
    Files.writeString(outside.resolve("precious"), "do not delete");
    Files.delete(a.folder());
    Files.createSymbolicLink(a.folder(), outside);

    assertThat(kind(() -> accounts.folderFor(a.id()))).isEqualTo(ProblemException.Kind.UNPROCESSABLE);
    assertThat(kind(() -> accounts.remove(a.id(), a.version()))).isEqualTo(ProblemException.Kind.UNPROCESSABLE);
    assertThat(outside.resolve("precious")).hasContent("do not delete");
    assertThat(accounts.get(a.id()).id()).isEqualTo(a.id());

    // A link to a sibling account's folder inside the agents folder is no better.
    AgentAccounts.Account sibling = accounts.add("cursor", "Sibling target");
    Files.delete(a.folder());
    Files.createSymbolicLink(a.folder(), sibling.folder());
    assertThat(kind(() -> accounts.remove(a.id(), a.version()))).isEqualTo(ProblemException.Kind.UNPROCESSABLE);
    assertThat(sibling.folder()).exists();
    Files.delete(a.folder());
    accounts.remove(a.id(), a.version());
    accounts.remove(sibling.id(), sibling.version());
  }

  @Test
  void aRowEditedOutsideTheCoreIsRefusedAndRemovingItNeverTouchesTheFolderItNames() throws Exception {
    AgentAccounts.Account a = accounts.add("claude-code", "Tampered");
    Path outside = Files.createDirectories(Files.createTempDirectory("gw-agent-outside-").resolve("victim"));
    Files.writeString(outside.resolve("precious"), "do not delete");

    core.jdbc().update("update agent_account set folder = ? where id = ?", outside.toString(), a.id());

    assertThat(accounts.get(a.id()).verified()).isFalse();
    assertThat(kind(() -> core.bean(DevelopmentAgents.class).models(a.id()))).isEqualTo(ProblemException.Kind.CONFLICT);
    assertThat(kind(() -> accounts.folderFor(a.id()))).isEqualTo(ProblemException.Kind.CONFLICT);
    assertThat(kind(() -> accounts.rename(a.id(), "Other", a.version()))).isEqualTo(ProblemException.Kind.CONFLICT);
    assertThat(kind(() -> accounts.makeDefault(a.id()))).isEqualTo(ProblemException.Kind.CONFLICT);
    assertThat(kind(() -> accounts.reportSignedIn(a.id(), "x@example.test"))).isEqualTo(ProblemException.Kind.CONFLICT);
    // The other accounts of the agent can't be re-signed while one doesn't verify.
    AgentAccounts.Account usual = accounts.list("claude-code").stream().filter(AgentAccounts.Account::usual)
        .findFirst().orElseThrow();
    assertThat(kind(() -> accounts.makeDefault(usual.id()))).isEqualTo(ProblemException.Kind.CONFLICT);

    accounts.remove(a.id(), a.version());

    assertThat(outside.resolve("precious")).hasContent("do not delete");
    assertThat(kind(() -> accounts.get(a.id()))).isEqualTo(ProblemException.Kind.NOT_FOUND);
    assertThat(kind(() -> core.bean(DevelopmentAgents.class).models(a.id()))).isEqualTo(ProblemException.Kind.NOT_FOUND);
    // The original folder GateRook made stays: an unverified row isn't trusted to say what to delete.
    assertThat(a.folder()).exists();
  }

  @Test
  void aRowWhoseDefaultOrUsualFlagWasFlippedOrWhoseFolderLeavesTheAgentsFolderIsRefused() throws Exception {
    AgentAccounts.Account a = accounts.add("claude-code", "Flags");
    core.jdbc().update("update agent_account set is_default = 1 where id = ?", a.id());
    assertThat(accounts.get(a.id()).verified()).isFalse();
    core.jdbc().update("update agent_account set is_default = 0 where id = ?", a.id());
    assertThat(accounts.get(a.id()).verified()).isTrue();

    // A row inserted by anything but the core carries no valid MAC at all.
    core.jdbc().update("insert into agent_account (id, agent, name, folder, usual, is_default, created_at, version) "
        + "values ('aa_forgedforged', 'codex', 'Forged', '/etc', 0, 0, 1, 0)");
    AgentAccounts.Account forged = accounts.get("aa_forgedforged");
    assertThat(forged.verified()).isFalse();
    assertThat(kind(() -> accounts.folderFor("aa_forgedforged"))).isEqualTo(ProblemException.Kind.CONFLICT);
    accounts.remove("aa_forgedforged", forged.version());
    assertThat(Path.of("/etc")).exists();
    accounts.remove(a.id(), accounts.get(a.id()).version());
  }

  @Test
  void signedInAsIsKeptAsTheProgramReportedItAndSurvivesTheRowsMac() {
    AgentAccounts.Account a = accounts.add("cursor", "Reported");

    accounts.reportSignedIn(a.id(), "dev@example.test");

    AgentAccounts.Account after = accounts.get(a.id());
    assertThat(after.signedInAs()).isEqualTo("dev@example.test");
    assertThat(after.verified()).isTrue();
    accounts.reportSignedIn(a.id(), null);
    assertThat(accounts.get(a.id()).signedInAs()).isNull();
    accounts.remove(a.id(), accounts.get(a.id()).version());
  }
}
