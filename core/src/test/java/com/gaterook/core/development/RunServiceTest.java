package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.after;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.agents.AgentAccounts;
import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.broker.PathPolicy;
import com.gaterook.core.development.internal.broker.PermissionBroker;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.persistence.DevelopmentRunMemoryRepository;
import com.gaterook.core.development.internal.persistence.DevelopmentRunRepository;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.ItemWriter;
import com.gaterook.core.development.internal.run.RunEvents;
import com.gaterook.core.development.internal.run.RunPrograms;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.development.internal.session.SessionSink;
import com.gaterook.core.development.internal.tracker.RunOptions;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
import com.gaterook.core.platform.SettingStore;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Consumer;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.mockito.ArgumentCaptor;
import org.springframework.transaction.CannotCreateTransactionException;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.TransactionStatus;
import org.springframework.transaction.support.SimpleTransactionStatus;
import tools.jackson.databind.node.JsonNodeFactory;

/**
 * What the run service decides without a core: sessions for every agent, attachment names and pictures, the order of
 * its locks, and the warning about protected places an agent changed without asking.
 */
class RunServiceTest {

  private static final Duration WINDOW = Duration.ofSeconds(5);

  @TempDir
  Path dir;

  private static AgentSession.Factory factory(String protocol) {
    return new AgentSession.Factory() {
      @Override
      public String protocol() {
        return protocol;
      }

      @Override
      public AgentSession create(AgentSession.Spec spec, SessionSink sink) {
        throw new UnsupportedOperationException();
      }
    };
  }

  private static RunService service(List<AgentSession.Factory> factories) {
    return service(factories, null);
  }

  private static RunService service(List<AgentSession.Factory> factories, SettingStore settings) {
    return new RunService(null, null, null, null, null, null, factories, null, null, null, null, null, null,
        settings, null, null, null, null, null, null, null, null, null, WINDOW, null, null, null);
  }

  private static final List<AgentSession.Factory> SESSIONS = List.of(
      factory("claude-stream"), factory("acp"), factory("codex-app-server"));

  private static AgentAccounts.Account account(String id, String name) {
    return new AgentAccounts.Account(id, "claude-code", name, Path.of("/accounts", id), false, false,
        null, null, null, Instant.EPOCH, 1, true);
  }

  private static RunService openRuns(SettingStore.Setting development) {
    SettingStore settings = mock(SettingStore.class);
    when(settings.find("development")).thenReturn(Optional.ofNullable(development));
    return service(SESSIONS, settings);
  }

  /** Holds {@code n} places for {@code name} and returns that account. */
  private static AgentAccounts.Account hold(RunService runs, String name, int n) {
    AgentAccounts.Account account = account("acct-" + name, name);
    for (int i = 0; i < n; i++) runs.reserve(name + "-" + i, account);
    return account;
  }

  @Test
  void aLargeSkillSelectionLeavesRoomForHistoryAndListsOnlyCompleteIds() {
    List<String> ids = IntStream.range(0, 100).mapToObj(i -> "/ecc:" + "s".repeat(60) + i).toList();
    String memory = "Original request\n" + "x".repeat(5_980);
    String tail = "Latest decision\n" + "y".repeat(4_000);
    String summary = RunService.summaryWithSkills(ids, memory, tail);
    String line = summary.lines().skip(1).findFirst().orElseThrow();
    int omitted = line.indexOf(" (");
    List<String> shown = List.of(line.substring(0, omitted).split(", "));
    assertThat(shown).containsExactlyElementsOf(ids.subList(0, shown.size()));
    assertThat(line.substring(omitted)).isEqualTo(" (" + (ids.size() - shown.size()) + " more)");
    assertThat(summary).contains("Original request", "Latest decision").hasSize(RunContextCompressor.MAX_MEMORY_CHARS);
    assertThat(RunService.summaryWithSkills(List.of(), "Earlier request", "")).isEqualTo("Earlier request");
  }

  @Test
  void anIssueReadServesAPreviewForAnotherChoiceOnlyWhileNothingItDependsOnChanged() {
    Instant at = Instant.parse("2026-12-11T10:00:00Z");
    Issue issue = new Issue("tc_1", "PAY-311", "Refunds round down", "Open", null, null, null, null, "Half a cent.");
    Set<String> parts = Set.of(RunOptions.COMMENTS);
    RunService.IssueRead read = new RunService.IssueRead("tc_1", issue, "PAY", IssueContext.NONE, parts, 7, 2, at, true);
    ConnectionView connection = connection(7, "connected");
    Instant soon = at.plus(RunService.ISSUE_REUSE).minusSeconds(1);

    assertThat(read.servesAgain("pay-311", connection, 2, parts, soon)).as("the same issue, its key in any case").isTrue();
    assertThat(read.servesAgain("PAY-311", connection, 2, parts, at.plus(RunService.ISSUE_REUSE))).as("too old").isFalse();
    assertThat(read.servesAgain("PAY-311", connection, 2, parts, at.minusSeconds(1))).as("a clock set back").isFalse();
    assertThat(read.servesAgain("PAY-312", connection, 2, parts, soon)).as("another issue").isFalse();
    assertThat(read.servesAgain("PAY-311", new ConnectionView("tc_2", "jira", "Jira", "other", "https://jira.example",
        "server", "ada", "Ada", false, Map.of(), null, 7, "token", "connected"), 2, parts, soon)).as("another connection")
        .isFalse();
    assertThat(read.servesAgain("PAY-311", connection, 3, parts, soon)).as("GateRook changed the issue").isFalse();
    assertThat(read.servesAgain("PAY-311", connection(8, "connected"), 2, parts, soon)).as("the connection changed")
        .isFalse();
    assertThat(read.servesAgain("PAY-311", connection(7, "disconnected"), 2, parts, soon)).as("disconnected").isFalse();
    assertThat(read.servesAgain("PAY-311", connection, 2, Set.of(RunOptions.COMMENTS, RunOptions.IMAGES), soon))
        .as("the run settings want more of the issue").isFalse();
    assertThat(new RunService.IssueRead("tc_1", issue, "PAY", IssueContext.NONE, parts, 7, 2, at, false)
        .servesAgain("PAY-311", connection, 2, parts, soon)).as("a read that missed part of the issue").isFalse();
  }

  private static ConnectionView connection(long version, String state) {
    return new ConnectionView("tc_1", "jira", "Jira", "work-jira", "https://jira.example", "server", "ada", "Ada", false,
        Map.of(), null, version, "token", state);
  }

  @Test
  void everyAgentGateRookKnowsHasASessionOfItsProtocol() {
    // Without one the core doesn't start: no run can meet an agent it can't talk to ("not supported yet").
    assertThatThrownBy(() -> service(List.of(factory("claude-stream"), factory("acp"))))
        .isInstanceOf(IllegalStateException.class).hasMessageContaining("Codex").hasMessageContaining(
            "codex-app-server");
    assertThatThrownBy(() -> service(List.of(factory("claude-stream"), factory("codex-app-server"))))
        .isInstanceOf(IllegalStateException.class).hasMessageContaining("acp");
    assertThatCode(() -> service(List.of(factory("claude-stream"), factory("acp"), factory("codex-app-server"))))
        .doesNotThrowAnyException();
  }

  @Test
  void anAccountRunsTenTasksAndEveryIdeCanDoThatAtOnce() {
    assertThat(AgentCatalog.all()).hasSize(5);
    assertThat(RunService.RUNS_PER_ACCOUNT).isEqualTo(10);
    assertThat(RunService.MAX_ACTIVE).isEqualTo(50);

    RunService runs = openRuns(null);
    AgentAccounts.Account claude = hold(runs, "Claude Code", 10);
    String full = "10 runs of Claude Code are active, the most it runs at once. Stop one to start another.";
    assertThat(runs.capProblem(claude)).isEqualTo(full);
    assertThatThrownBy(() -> runs.reserve("claude-extra", claude))
        .isInstanceOf(ProblemException.class)
        .hasMessage(full)
        .extracting(ex -> ((ProblemException) ex).title())
        .isEqualTo("Too many runs");

    for (String ide : List.of("Codex", "Cursor", "GitHub Copilot", "Antigravity")) hold(runs, ide, 10);
    AgentAccounts.Account another = account("acct-another", "Another account");
    String overall = "50 runs are active, the most GateRook runs at once. Stop one to start another.";
    assertThat(runs.capProblem(another)).isEqualTo(overall);
    assertThatThrownBy(() -> runs.reserve("over-the-cap", another)).hasMessage(overall);
  }

  @Test
  void aStoredPerAccountLimitInsideTheOverallCapWinsAndOnePastItDoesNot() {
    var four = new SettingStore.Setting("development",
        JsonNodeFactory.instance.objectNode().put("runsPerAccount", 4), 1, Instant.EPOCH);
    RunService limited = openRuns(four);
    AgentAccounts.Account claude = hold(limited, "Claude Code", 4);
    assertThatThrownBy(() -> limited.reserve("fifth", claude))
        .hasMessage("4 runs of Claude Code are active, the most it runs at once. Stop one to start another.");

    var pastTheCap = new SettingStore.Setting("development",
        JsonNodeFactory.instance.objectNode().put("runsPerAccount", 51), 1, Instant.EPOCH);
    RunService ignored = openRuns(pastTheCap);
    AgentAccounts.Account cursor = hold(ignored, "Cursor", 10);
    assertThatThrownBy(() -> ignored.reserve("eleventh", cursor))
        .hasMessage("10 runs of Cursor are active, the most it runs at once. Stop one to start another.");
  }

  @Test
  void runsThatWaitIdleForThePersonMakeRoomTheOneIdleLongestFirst() {
    // GR-47: one run of the account works and two finished their turns; a start must not count those two.
    RunRows rows = mock(RunRows.class);
    RunService runs = limited(rows, 3);
    AgentAccounts.Account usual = account("aa_1", "Usual");
    ActiveRun idleLater = open(runs, rows, ActiveRun.WORKING);
    ActiveRun idleLongest = open(runs, rows, ActiveRun.IDLE);
    idleLater.state(ActiveRun.IDLE, null);
    ActiveRun working = open(runs, rows, ActiveRun.WORKING);

    assertThat(runs.capProblem(usual)).isNull();
    runs.reserve("start:first", usual);
    verify(idleLongest.session()).close();
    assertThat(idleLongest.state()).isEqualTo(ActiveRun.READY);
    assertThat(idleLater.ending()).isFalse();

    runs.reserve("start:second", usual);
    verify(idleLater.session()).close();
    assertThat(idleLater.state()).isEqualTo(ActiveRun.READY);

    // Every place is busy now: the run that works and the two starts. None of them gives up its place.
    String full = "3 runs of Usual are active, the most it runs at once. Stop one to start another.";
    assertThat(runs.capProblem(usual)).isEqualTo(full);
    assertThatThrownBy(() -> runs.reserve("start:third", usual)).hasMessage(full);
    verify(working.session(), never()).close();
    assertThat(working.ending()).isFalse();
  }

  @Test
  void anIdleRunKeepsItsPlaceWhileAMessageASubagentMicroagentsOrBackgroundWorkOfItStillWait() {
    RunRows rows = mock(RunRows.class);
    RunService runs = limited(rows, 4);
    AgentAccounts.Account usual = account("aa_1", "Usual");
    ActiveRun queued = open(runs, rows, ActiveRun.IDLE);
    queued.enqueue(new ActiveRun.Queued("user-1", "After the interrupt", List.of(), Instant.EPOCH, 0));
    ActiveRun delegating = open(runs, rows, ActiveRun.IDLE);
    when(delegating.items().subagentWorking()).thenReturn(true);
    ActiveRun coordinator = open(runs, rows, ActiveRun.IDLE);
    when(rows.workers(coordinator.id(), 0)).thenReturn(List.of(
        JsonNodeFactory.instance.objectNode().put("status", "running")));
    // Its agent's tests run in the background: closing its program would end them, and the agent waits for them.
    ActiveRun testing = open(runs, rows, ActiveRun.IDLE);
    testing.background(1);

    String full = "4 runs of Usual are active, the most it runs at once. Stop one to start another.";
    assertThat(runs.capProblem(usual)).isEqualTo(full);
    assertThatThrownBy(() -> runs.reserve("start:first", usual)).hasMessage(full);
    for (ActiveRun run : List.of(queued, delegating, coordinator, testing)) {
      verify(run.session(), never()).close();
      assertThat(run.ending()).isFalse();
    }

    // Once the tests ended, that run waits for the person with nothing in hand and gives its place up.
    testing.background(0);
    assertThat(runs.capProblem(usual)).isNull();
    runs.reserve("start:first", usual);
    verify(testing.session()).close();
    assertThat(testing.state()).isEqualTo(ActiveRun.READY);
  }

  @Test
  void theAccountPickerCountsIdleRunsUntilTheirDelegatedWorkEnds() {
    RunRows rows = mock(RunRows.class);
    RunService runs = service(rows);
    ActiveRun run = open(runs, rows, ActiveRun.IDLE);
    DevelopmentRunEntity row = rows.get(run.id());
    row.setState(ActiveRun.IDLE);
    when(rows.all()).thenReturn(List.of(row));

    when(run.items().subagentWorking()).thenReturn(true);
    assertThat(runs.list().getFirst().pendingWork()).isTrue();
    when(run.items().subagentWorking()).thenReturn(false);
    assertThat(runs.get(run.id()).pendingWork()).isFalse();
    verify(rows, never()).workers(any(), anyLong());

    row.setTurboConcurrency(2);
    when(rows.maxSeq(run.id())).thenReturn(1L, 1L, 2L, 3L, 3L);
    when(rows.workers(run.id(), row.getAgentGeneration()))
        .thenReturn(List.of(JsonNodeFactory.instance.objectNode().put("status", "running")))
        .thenReturn(List.of(JsonNodeFactory.instance.objectNode().put("status", "processed")))
        .thenThrow(RunRows.changedOutside())
        .thenReturn(List.of());
    assertThat(runs.list().getFirst().pendingWork()).isTrue();
    assertThat(runs.get(run.id()).pendingWork()).isTrue();
    verify(rows).workers(run.id(), row.getAgentGeneration());
    assertThat(runs.list().getFirst().pendingWork()).isFalse();
    assertThat(runs.list().getFirst().pendingWork()).as("unverified work cannot free the account").isTrue();
    assertThat(runs.list().getFirst().pendingWork()).as("verification failures are not cached").isFalse();
    assertThat(run.makeRoom()).isTrue();
    assertThat(runs.get(run.id()).pendingWork()).as("an idle chat is closing").isFalse();
  }

  @Test
  void aMessageForARunThatClosesToMakeRoomReopensItsConversationOnceItHasClosed() throws Exception {
    RunRows rows = mock(RunRows.class);
    RunService runs = limited(rows, 1);
    ActiveRun idle = open(runs, rows, ActiveRun.IDLE);
    DevelopmentRunEntity row = rows.get(idle.id());
    when(rows.update(eq(idle.id()), any())).thenAnswer(call -> {
      call.<Consumer<DevelopmentRunEntity>>getArgument(1).accept(row);
      return row;
    });
    // Another run's start chose it: its program is closing, and the person writes to it meanwhile.
    assertThat(idle.makeRoom()).isTrue();
    CompletableFuture<RunService.Sent> sent = CompletableFuture.supplyAsync(() -> runs.message(idle.id(), "Go on",
        List.of(), 0, false, false, false));
    Thread.sleep(300);
    assertThat(sent).as("the message waits for the close instead of being refused").isNotDone();

    idle.state(ActiveRun.READY, null);
    runs.host().ended(idle);
    // Closed, the conversation reopens for the message: this service has no Git, so the reopening stops there.
    assertThatThrownBy(sent::join).hasRootCauseMessage("Git isn't installed on this computer.");
  }

  @Test
  void whenGateRookRunsAllItMayTheRunIdleLongestOfAnyAccountMakesRoom() {
    RunRows rows = mock(RunRows.class);
    RunService runs = limited(rows, 10);
    ActiveRun idle = open(runs, rows, ActiveRun.IDLE);
    for (String ide : List.of("Codex", "Cursor", "GitHub Copilot", "Antigravity")) hold(runs, ide, 10);
    hold(runs, "Claude Code", 9);
    AgentAccounts.Account another = account("acct-another", "Another account");

    assertThat(runs.capProblem(another)).isNull();
    runs.reserve("start:first", another);
    verify(idle.session()).close();
    assertThat(idle.state()).isEqualTo(ActiveRun.READY);
    String overall = "50 runs are active, the most GateRook runs at once. Stop one to start another.";
    assertThat(runs.capProblem(another)).isEqualTo(overall);
    assertThatThrownBy(() -> runs.reserve("start:second", another)).hasMessage(overall);
  }

  @Test
  @org.junit.jupiter.api.condition.DisabledOnOs(org.junit.jupiter.api.condition.OS.WINDOWS)
  void reviewedGitMatchesOnlyTheExactCommandForTheSelectedCheckoutAndLocalTarget() {
    var repos = List.of(new RunRepository("one", "/repos/app", "/task/app", "task-app", "main", "abc"),
        new RunRepository("two", "/repos/web", "/task/web", "task-web", "main", "def"));
    var selected = new AgentPublication.Repository("app", "task-app", "abc", "head", "tree", "develop", "tip", null);
    String merge = "git -C /task/app merge --ff-only refs/heads/develop";
    String base = "git -C /task/app symbolic-ref refs/worktree/gaterook-base refs/heads/develop";
    for (String command : List.of(merge, "/bin/bash -lc '" + base + "'")) {
      var ask = new SessionSink.PermissionAsk("git", RunItem.ToolKind.EXECUTE, "Run Git", command, List.of("/task"), List.of());
      assertThat(RunService.reviewedGit(repos, List.of(selected), ask).target()).isEqualTo("develop");
      var remote = new AgentPublication.Repository("app", "task-app", "abc", "head", "tree", "develop", "tip",
          new AgentPublication.PullRequestRemote("git.example", "example/app", "digest"));
      assertThat(RunService.reviewedGit(repos, List.of(remote), ask)).isNull();
    }
    for (String command : List.of(merge + " && make", merge.replace("/task/app", "/task/web"),
        merge.replace("develop", "main"), "/bin/bash -lc '" + merge + "' extra")) {
      var ask = new SessionSink.PermissionAsk("git", RunItem.ToolKind.EXECUTE, "Run Git", command, List.of("/task/app"), List.of());
      assertThat(RunService.reviewedGit(repos, List.of(selected), ask)).isNull();
    }
    var outside = new SessionSink.PermissionAsk("git", RunItem.ToolKind.EXECUTE, "Run Git", merge, List.of("/other"), List.of());
    assertThat(RunService.reviewedGit(repos, List.of(selected), outside)).isNull();
  }

  @Test
  void attachedFilesKeepAPlainNameAndPicturesAreKnownByTheirBytes() throws Exception {
    assertThat(RunService.safeName("screen shot (2).png")).isEqualTo("screen_shot__2_.png");
    assertThat(RunService.safeName("../../.ssh/id_rsa")).isEqualTo("_.._.ssh_id_rsa");
    assertThat(RunService.safeName("...")).isEqualTo("attachment");
    assertThat(RunService.safeName("a".repeat(150) + ".txt")).hasSize(100).endsWith(".txt");

    assertThat(RunService.imageType(Files.write(dir.resolve("a"), new byte[] {(byte) 0x89, 'P', 'N', 'G', 13, 10,
        26, 10}))).isEqualTo("image/png");
    assertThat(RunService.imageType(Files.write(dir.resolve("b"), new byte[] {(byte) 0xff, (byte) 0xd8,
        (byte) 0xff, 0}))).isEqualTo("image/jpeg");
    assertThat(RunService.imageType(Files.writeString(dir.resolve("c"), "GIF89a..."))).isEqualTo("image/gif");
    assertThat(RunService.imageType(Files.writeString(dir.resolve("d"), "RIFF\0\0\0\0WEBPVP8 ")))
        .isEqualTo("image/webp");
    // A name says nothing: a text file called .png is a file.
    assertThat(RunService.imageType(Files.writeString(dir.resolve("e.png"), "not a picture"))).isNull();
    assertThat(RunService.imageType(Files.write(dir.resolve("f"), new byte[0]))).isNull();
  }

  @Test
  @org.junit.jupiter.api.condition.DisabledOnOs(org.junit.jupiter.api.condition.OS.WINDOWS)
  void switchedPrivateFoldersRejectLinkedAncestorsAndLeavesBeforeChangingPermissions() throws Exception {
    Path home = Files.createDirectory(dir.resolve("home"));
    Path agents = Files.createDirectory(home.resolve("agents"));
    Path other = Files.createDirectory(dir.resolve("other")).toRealPath();
    var permissions = java.nio.file.attribute.PosixFilePermissions.fromString("rwxr-xr-x");
    Files.setPosixFilePermissions(other, permissions);

    Path parent = Files.createSymbolicLink(agents.resolve("runs"), other);
    assertThatThrownBy(() -> RunService.privateParent(home, "runs", true)).isInstanceOf(java.io.IOException.class);
    assertThatThrownBy(() -> RunService.privateParent(home, "runs", false)).isInstanceOf(java.io.IOException.class);
    assertThat(Files.getPosixFilePermissions(other)).isEqualTo(permissions);
    Files.delete(parent);

    Path safeParent = RunService.privateParent(home, "runs", true);
    Path leaf = Files.createSymbolicLink(safeParent.resolve("dr_1-1"), other);
    assertThatThrownBy(() -> RunService.checkedPrivateDirectory(leaf, true)).isInstanceOf(java.io.IOException.class);
    assertThat(Files.getPosixFilePermissions(other)).isEqualTo(permissions);
  }

  /** The database's only writer, as SQLite has it: one transaction at a time, given up after a short wait. */
  private static final class OneWriter implements PlatformTransactionManager {

    final ReentrantLock writer = new ReentrantLock();

    @Override
    public TransactionStatus getTransaction(TransactionDefinition definition) {
      try {
        if (writer.tryLock(2, TimeUnit.SECONDS)) {
          return new SimpleTransactionStatus();
        }
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
      throw new CannotCreateTransactionException("The database is locked");
    }

    @Override
    public void commit(TransactionStatus status) {
      writer.unlock();
    }

    @Override
    public void rollback(TransactionStatus status) {
      writer.unlock();
    }
  }

  private static DevelopmentRunEntity row(String agent, String mode) {
    return new DevelopmentRunEntity("tc_1", "jira", "PAY-311", "https://example.atlassian.net/browse/PAY-311",
        "Refunds round the wrong way", "PAY", "/work/shop", agent, "aa_1", mode, null, null, "gaterook/pay-311",
        "main", "[]", Instant.now());
  }

  private RunService service(RunRows rows) {
    return service(rows, null);
  }

  private RunService service(RunRows rows, TaskUsageLedger ledger) {
    return new RunService(null, null, null, null, null, null, List.of(factory("claude-stream"),
        factory("acp"), factory("codex-app-server")), rows, null, null, null, mock(RunTickets.class),
        null, null, null, mock(RunEvents.class), null, Clock.systemUTC(), null, dir, null, null, null, WINDOW, ledger, null,
        null);
  }

  /** A service whose accounts run at most {@code perAccount} runs at once. */
  private RunService limited(RunRows rows, int perAccount) {
    SettingStore settings = mock(SettingStore.class);
    when(settings.find("development")).thenReturn(Optional.of(new SettingStore.Setting("development",
        JsonNodeFactory.instance.objectNode().put("runsPerAccount", perAccount), 1, Instant.EPOCH)));
    return new RunService(null, null, null, null, null, null, SESSIONS, rows, null, null, null, mock(RunTickets.class),
        null, settings, Masker.standard(), mock(RunEvents.class), null, Clock.systemUTC(), null, dir, null, null, null,
        WINDOW, null, null, null);
  }

  /** A run of account {@code aa_1} whose agent's program is open, in {@code state}: it holds a place. */
  private ActiveRun open(RunService service, RunRows rows, String state) {
    DevelopmentRunEntity row = row("cursor", "edit");
    when(rows.get(row.getId())).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    ActiveRun run = new ActiveRun(row.getId(), mock(ItemWriter.class),
        new PermissionBroker(AgentSession.Mode.EDIT, new PathPolicy(dir, List.of())), service.host());
    run.session(mock(AgentSession.class));
    service.adopt(run, row.getId(), row.getAccountId(), List.of());
    if (ActiveRun.WORKING.equals(state)) {
      run.working(Instant.now());
    } else {
      run.state(state, null);
    }
    return run;
  }

  @Test
  void aFailedSignedWriteCannotExposeBypassToTheProviderOrPendingRequests() {
    DevelopmentRunEntity row = row("codex", "edit");
    RunRows rows = mock(RunRows.class);
    when(rows.get(row.getId())).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    when(rows.update(eq(row.getId()), any())).thenThrow(new CannotCreateTransactionException("writer unavailable"));
    RunService service = service(rows);
    ActiveRun run = new ActiveRun(row.getId(), mock(ItemWriter.class),
        new PermissionBroker(AgentSession.Mode.EDIT, new PathPolicy(dir, List.of())), service.host());
    AgentSession session = mock(AgentSession.class);
    run.session(session);
    service.adopt(run, row.getId(), row.getAccountId(), List.of());

    assertThatThrownBy(() -> service.configure(row.getId(), "bypass", null, null, null, null, "bypass-permissions", 0))
        .isInstanceOf(CannotCreateTransactionException.class);
    verify(session, never()).configure(any());
    assertThat(run.broker().mode()).isEqualTo(AgentSession.Mode.EDIT);
    assertThat(run.ending()).isFalse();
  }

  @Test
  void aRejectedModeSwitchStopsTheProviderAndKeepsTheNarrowerGrant() {
    for (AgentSession.Mode initial : List.of(AgentSession.Mode.EDIT, AgentSession.Mode.BYPASS)) {
      boolean widening = initial == AgentSession.Mode.EDIT;
      AgentSession.Mode requested = widening ? AgentSession.Mode.BYPASS : AgentSession.Mode.EDIT;
      DevelopmentRunEntity row = row("codex", initial.id());
      RunRows rows = mock(RunRows.class);
      when(rows.get(row.getId())).thenReturn(row);
      when(rows.verified(row)).thenReturn(true);
      when(rows.update(eq(row.getId()), any())).thenAnswer(call -> {
        call.<Consumer<DevelopmentRunEntity>>getArgument(1).accept(row);
        return row;
      });
      RunService service = service(rows);
      ActiveRun run = new ActiveRun(row.getId(), mock(ItemWriter.class),
          new PermissionBroker(initial, new PathPolicy(dir, List.of())), service.host());
      AgentSession session = mock(AgentSession.class);
      run.session(session);
      service.adopt(run, row.getId(), row.getAccountId(), List.of());
      when(session.configure(any())).thenAnswer(call -> {
        if (widening) assertThat(row.getMode()).isEqualTo("bypass");
        assertThat(run.broker().mode()).isEqualTo(AgentSession.Mode.EDIT);
        return false;
      });

      assertThatThrownBy(() -> service.configure(row.getId(), requested.id(), null, null, null, null, "bypass-permissions", 0))
          .hasMessageContaining("can't take that change");
      verify(session).close();
      assertThat(run.ending()).isTrue();
      assertThat(row.getMode()).isEqualTo("edit");
      assertThat(run.broker().mode()).isEqualTo(AgentSession.Mode.EDIT);
    }
  }

  @Test
  void aFailedDowngradeWriteStopsTheBypassTurnWithoutRestoringItsGrant() {
    DevelopmentRunEntity row = row("codex", "bypass");
    RunRows rows = mock(RunRows.class);
    when(rows.get(row.getId())).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    when(rows.update(eq(row.getId()), any())).thenThrow(new CannotCreateTransactionException("writer unavailable"));
    RunService service = service(rows);
    ActiveRun run = new ActiveRun(row.getId(), mock(ItemWriter.class),
        new PermissionBroker(AgentSession.Mode.BYPASS, new PathPolicy(dir, List.of())), service.host());
    AgentSession session = mock(AgentSession.class);
    when(session.configure(any())).thenReturn(true);
    run.session(session);
    service.adopt(run, row.getId(), row.getAccountId(), List.of());

    assertThatThrownBy(() -> service.configure(row.getId(), "ask", null, null, null, null, null, 0))
        .isInstanceOf(CannotCreateTransactionException.class);
    verify(session).configure(new AgentSession.Settings(AgentSession.Mode.ASK, null, null));
    verify(session, never()).configure(new AgentSession.Settings(AgentSession.Mode.BYPASS, null, null));
    verify(session).close();
    assertThat(run.broker().mode()).isEqualTo(AgentSession.Mode.ASK);
    assertThat(run.ending()).isTrue();
  }

  @Test
  void aFailedMeteringTransactionDoesNotDiscardThePaidSummary() {
    RunRows rows = mock(RunRows.class);
    TaskUsageLedger ledger = mock(TaskUsageLedger.class);
    DevelopmentRunEntity owner = row("codex", "edit");
    when(rows.get(owner.getId())).thenReturn(owner);
    when(rows.verified(owner)).thenReturn(true);
    when(rows.memory(owner)).thenReturn(new RunRows.Memory(0, 0, ""));
    var work = new RunService.ContextWork(owner.getId(), "codex", "aa_1", 0, null, 0, 2, "", List.of("chunk"));
    var usage = new RunItem.ModelUsage("model-a", 10L, 2L, null, 1L, null);
    doThrow(new CannotCreateTransactionException("writer unavailable")).when(ledger)
        .record(owner.getId(), 0, "codex", "memory", "request/model-a", usage, false, false);

    assertThatCode(() -> service(rows, ledger).recordContextUsage(work, "request", usage)).doesNotThrowAnyException();
    verify(ledger).record(owner.getId(), 0, "codex", "memory", "request/model-a", usage, false, false);
  }

  @Test
  void theFirstAcceptedOrdinaryFollowupCarriesTheRestoredReviewReminder() throws Exception {
    DevelopmentRunEntity row = row("codex", "edit");
    RunRows rows = mock(RunRows.class);
    when(rows.get(row.getId())).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    RunService service = service(rows);
    ActiveRun run = new ActiveRun(row.getId(), mock(ItemWriter.class),
        new PermissionBroker(AgentSession.Mode.EDIT, new PathPolicy(dir, List.of())), service.host());
    AgentSession session = mock(AgentSession.class);
    run.session(session);
    service.adopt(run, row.getId(), row.getAccountId(), List.of());
    run.requestReviewReminder();
    var slash = new ActiveRun.Queued("user-1", "/status", List.of(), Instant.EPOCH, 0);
    var ordinary = new ActiveRun.Queued("user-2", "Continue", List.of(), Instant.EPOCH, 0);
    var reminder = FirstMessage.continuation(ordinary.prompt(), null);
    when(session.steer(slash.prompt())).thenReturn(true);
    when(session.steer(reminder)).thenReturn(false, true);
    when(session.steer(ordinary.prompt())).thenReturn(true);

    assertThat(service.host().steer(run, slash)).isTrue();
    assertThat(service.host().steer(run, ordinary)).isFalse();
    assertThat(run.reviewReminderPending()).isTrue();
    assertThat(service.host().steer(run, ordinary)).isTrue();
    assertThat(run.reviewReminderPending()).isFalse();
    assertThat(service.host().steer(run, ordinary)).isTrue();
    verify(session).steer(ordinary.prompt());
  }

  @Test
  void theReminderAfterGateRooksStopSaysOnceThatTheLastTurnWasCutShort() throws Exception {
    DevelopmentRunEntity row = row("codex", "edit");
    RunRows rows = mock(RunRows.class);
    when(rows.get(row.getId())).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    RunService service = service(rows);
    ActiveRun run = new ActiveRun(row.getId(), mock(ItemWriter.class),
        new PermissionBroker(AgentSession.Mode.EDIT, new PathPolicy(dir, List.of())), service.host());
    AgentSession session = mock(AgentSession.class);
    run.session(session);
    service.adopt(run, row.getId(), row.getAccountId(), List.of());
    run.requestReviewReminder();
    run.noteTurnCutShort();
    var ordinary = new ActiveRun.Queued("user-1", "Continue", List.of(), Instant.EPOCH, 0);
    var told = FirstMessage.continuation(ordinary.prompt(), null, true);
    when(session.steer(told)).thenReturn(false, true);
    when(session.steer(ordinary.prompt())).thenReturn(true);

    assertThat(service.host().steer(run, ordinary)).isFalse();
    assertThat(run.turnCutShort()).isTrue();
    assertThat(service.host().steer(run, ordinary)).isTrue();
    assertThat(run.turnCutShort()).isFalse();
    assertThat(run.reviewReminderPending()).isFalse();
    assertThat(service.host().steer(run, ordinary)).isTrue();
    verify(session, times(2)).steer(told);
    verify(session).steer(ordinary.prompt());
  }

  @Test
  void aNewConversationGetsTheTaskContextAndTheSummaryOnceAfterASlashCommand() throws Exception {
    DevelopmentRunEntity row = row("codex", "edit");
    row.setWorktree("/work/shop/.worktrees/pay-311");
    RunRows rows = mock(RunRows.class);
    when(rows.get(row.getId())).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    RunService service = service(rows);
    ActiveRun run = new ActiveRun(row.getId(), mock(ItemWriter.class),
        new PermissionBroker(AgentSession.Mode.EDIT, new PathPolicy(dir, List.of())), service.host());
    AgentSession session = mock(AgentSession.class);
    run.session(session);
    service.adopt(run, row.getId(), row.getAccountId(), List.of());
    run.requestConversationContext("Original user request\n> Round refunds up.\n\nEarlier agent reports\n"
        + "> The helper rounds down.");
    run.noteTurnCutShort();
    var slash = new ActiveRun.Queued("user-1", "/status", List.of(), Instant.EPOCH, 0);
    var ordinary = new ActiveRun.Queued("user-2", "Continue", List.of(), Instant.EPOCH, 0);
    when(session.steer(any())).thenReturn(true);

    assertThat(service.host().steer(run, slash)).isTrue();
    assertThat(run.conversationContextPending()).isTrue();
    assertThat(service.host().steer(run, ordinary)).isTrue();
    assertThat(run.conversationContextPending()).isFalse();
    assertThat(run.turnCutShort()).isFalse();
    assertThat(service.host().steer(run, ordinary)).isTrue();

    ArgumentCaptor<AgentSession.Prompt> sent = ArgumentCaptor.forClass(AgentSession.Prompt.class);
    verify(session, times(3)).steer(sent.capture());
    assertThat(sent.getAllValues().getFirst()).isEqualTo(slash.prompt());
    assertThat(sent.getAllValues().get(1).text()).contains("PAY-311", "/work/shop/.worktrees/pay-311",
            "couldn't be reopened", "GateRook stopped while its last turn was in progress",
            "Original user request\n> Round refunds up.", "> The helper rounds down.")
        .doesNotContain(FirstMessage.TURN_CUT_SHORT).endsWith("\n\nContinue");
    assertThat(sent.getAllValues().getLast()).isEqualTo(ordinary.prompt());
    // The summary was read when the conversation opened: the steer reads nothing more.
    verify(rows, never()).readSignedHistory(any(), anyLong(), any(), any(), any());
    verify(rows, never()).readHistory(any(), anyLong(), any(), any(), any());
  }

  @Test
  void aRunSnapshotCannotShowAnotherAgentGenerationsWaitingMessages() {
    DevelopmentRunEntity old = row("codex", "edit");
    old.setState(ActiveRun.STOPPED);
    RunRows rows = mock(RunRows.class);
    when(rows.get(old.getId())).thenReturn(old);
    when(rows.all()).thenReturn(List.of(old));
    when(rows.verified(old)).thenReturn(true);
    RunService service = service(rows);
    ItemWriter items = mock(ItemWriter.class);
    when(items.generation()).thenReturn(old.getAgentGeneration() + 1);
    ActiveRun next = new ActiveRun(old.getId(), items, new PermissionBroker(AgentSession.Mode.EDIT,
        new PathPolicy(dir, List.of())), service.host());
    next.enqueue(new ActiveRun.Queued("user-new", "For the new agent", List.of(), Instant.EPOCH, 10));
    service.adopt(next, old.getId(), "aa_2", List.of());

    assertThat(List.of(service.get(old.getId()), service.list().getFirst())).allSatisfy(view -> {
      assertThat(view.queue()).isEmpty();
      assertThat(view.pendingWork()).isFalse();
      assertThat(view.state()).isEqualTo(ActiveRun.STOPPED);
      assertThat(view.agentGeneration()).isEqualTo(old.getAgentGeneration());
    });
  }

  @Test
  void aRunsStateIsStoredWithoutWaitingForItsItemsInsideATransaction() throws Exception {
    OneWriter db = new OneWriter();
    DevelopmentRunEntity row = row("claude-code", "edit");
    DevelopmentRunRepository runs = mock(DevelopmentRunRepository.class);
    CountDownLatch inTransaction = new CountDownLatch(1);
    when(runs.findById(row.getId())).thenAnswer(a -> {
      if (inTransaction.getCount() > 0) {
        // The first change holds the database until the item writer waits for it.
        inTransaction.countDown();
        for (int i = 0; i < 500 && !db.writer.hasQueuedThreads(); i++) {
          Thread.sleep(10);
        }
      }
      return Optional.of(row);
    });
    when(runs.saveAndFlush(any())).thenAnswer(a -> a.getArgument(0));
    RowMac mac = mock(RowMac.class);
    when(mac.fields()).thenAnswer(a -> JsonNodeFactory.instance.objectNode());
    when(mac.verify(any(), any(), anyLong(), any(), any())).thenReturn(true);
    RunService service = new RunService(null, null, null, null, null, null, List.of(factory("claude-stream"),
        factory("acp"), factory("codex-app-server")), new RunRows(runs, mock(DevelopmentRunItemRepository.class),
        mock(DevelopmentRunMemoryRepository.class), mac,
        mock(IntegrityAlerts.class), db, Clock.systemUTC()), null, null, null, mock(RunTickets.class), null,
        null, Masker.standard(), mock(RunEvents.class), null, Clock.systemUTC(), db, dir, null, null, null, WINDOW, null, null,
        null);
    ItemWriter items = new ItemWriter(row.getId(), 0, mock(DevelopmentRunItemRepository.class), db,
        Masker.standard(), Clock.systemUTC());
    ActiveRun run = new ActiveRun(row.getId(), items, new PermissionBroker(AgentSession.Mode.EDIT,
        new PathPolicy(dir, List.of())), service.host());
    service.adopt(run, row.getId(), "aa_1", List.of());
    ExecutorService threads = Executors.newFixedThreadPool(2);
    try {
      CompletableFuture<Void> changed = CompletableFuture.runAsync(() -> service.host().changed(run), threads);
      assertThat(inTransaction.await(5, TimeUnit.SECONDS)).isTrue();
      CompletableFuture<Boolean> flushed = CompletableFuture.supplyAsync(() -> {
        items.notice("n_0", RunItem.Notice.Level.INFO, "Working");
        return items.flush();
      }, threads);

      assertThat(flushed.get(10, TimeUnit.SECONDS)).as("the items, stored while the state waited").isTrue();
      changed.get(10, TimeUnit.SECONDS);

      // And many times over, both at once.
      CompletableFuture<Void> states = CompletableFuture.runAsync(() -> IntStream.range(0, 200).forEach(i -> service
          .host().changed(run)), threads);
      CompletableFuture<Void> writes = CompletableFuture.runAsync(() -> IntStream.range(1, 201).forEach(i -> {
        items.notice("n_" + i, RunItem.Notice.Level.INFO, "Step " + i);
        items.flush();
      }), threads);
      CompletableFuture.allOf(states, writes).get(60, TimeUnit.SECONDS);
      assertThat(items.seq()).isEqualTo(201);
    } finally {
      threads.shutdownNow();
    }
  }

  @Test
  void aStoppedCodexRunReadsWhatAnotherAppAddedOnceAndARunningOneIsLeftAlone() throws Exception {
    OneWriter db = new OneWriter();
    DevelopmentRunEntity row = row("codex", "edit");
    row.setSessionId("th-old");
    row.setState(ActiveRun.IDLE);
    DevelopmentRunRepository runs = mock(DevelopmentRunRepository.class);
    when(runs.findById(row.getId())).thenReturn(Optional.of(row));
    when(runs.saveAndFlush(any())).thenAnswer(a -> a.getArgument(0));
    RowMac mac = mock(RowMac.class);
    when(mac.fields()).thenAnswer(a -> JsonNodeFactory.instance.objectNode());
    when(mac.verify(any(), any(), anyLong(), any(), any())).thenReturn(true);
    Map<DevelopmentRunItemEntity.Key, DevelopmentRunItemEntity> stored = new ConcurrentHashMap<>();
    DevelopmentRunItemRepository items = mock(DevelopmentRunItemRepository.class);
    when(items.save(any())).thenAnswer(a -> {
      DevelopmentRunItemEntity e = a.getArgument(0);
      stored.put(new DevelopmentRunItemEntity.Key(e.getRunId(), e.getItemId()), e);
      return e;
    });
    when(items.findById(any())).thenAnswer(a -> Optional.ofNullable(stored.get(a.getArgument(0))));
    when(items.existsById(any())).thenAnswer(a -> stored.containsKey(a.getArgument(0)));
    Path codexHome = dir.resolve("codex-home");
    AgentAccounts accounts = mock(AgentAccounts.class);
    when(accounts.get("aa_1")).thenReturn(new AgentAccounts.Account("aa_1", "codex", "Usual", codexHome, true, true,
        null, null, null, Instant.now(), 1, true));
    when(accounts.folderFor("aa_1")).thenReturn(codexHome);
    Path codex = Files.createFile(dir.resolve("codex"));
    assertThat(codex.toFile().setExecutable(true)).isTrue();
    GatewayPaths paths = mock(GatewayPaths.class);
    when(paths.home()).thenReturn(Files.createDirectory(dir.resolve("home")));
    RunEvents events = mock(RunEvents.class);
    List<AgentSession.Spec> reads = new CopyOnWriteArrayList<>();
    AgentSession.Factory codexReads = new AgentSession.Factory() {
      @Override
      public String protocol() {
        return "codex-app-server";
      }

      @Override
      public AgentSession create(AgentSession.Spec spec, SessionSink sink) {
        reads.add(spec);
        return new AgentSession() {
          @Override
          public String open() {
            throw new UnsupportedOperationException();
          }

          @Override
          public void catchUp() {
            if (!sink.known("u-ide")) {
              sink.item(new RunItem.UserText("u-ide", "Which tools do you have?"));
            }
          }

          @Override
          public void prompt(Prompt prompt) {
            throw new UnsupportedOperationException();
          }

          @Override
          public void cancel() {}

          @Override
          public boolean configure(Settings settings) {
            return false;
          }

          @Override
          public boolean alive() {
            return false;
          }

          @Override
          public void close() {}
        };
      }
    };
    RunService service = new RunService(null, null, accounts, null, new RunPrograms(null, Map.of("codex", codex)), null,
        List.of(factory("claude-stream"), factory("acp"), codexReads), new RunRows(runs, items,
            mock(DevelopmentRunMemoryRepository.class), mac,
            mock(IntegrityAlerts.class), db, Clock.systemUTC()), items, null, null, mock(RunTickets.class),
        null, null,
        Masker.standard(), events, paths, Clock.systemUTC(), db, dir, null, null, null, WINDOW, null, null, null);

    // Running, its program holds the conversation: nothing to read.
    service.catchUp(row.getId());
    verify(events, after(200).never()).changed(any(), any(), any(), anyLong());
    assertThat(reads).isEmpty();

    row.setState(ActiveRun.STOPPED);
    service.catchUp(row.getId());
    verify(events, timeout(5_000)).changed(row.getId(), ActiveRun.STOPPED, null, 1L);
    assertThat(reads).singleElement().satisfies(spec -> {
      assertThat(spec.resumeId()).isEqualTo("th-old");
      assertThat(spec.endpoints()).isEmpty();
      assertThat(spec.accountEnv()).containsEntry("CODEX_HOME", codexHome.toString());
      assertThat(spec.worktree()).isEqualTo(dir.resolve("home/agents/runs").resolve(row.getId()));
    });
    assertThat(stored.values()).singleElement().satisfies(i -> assertThat(i.getKind()).isEqualTo("user"));
    assertThat(row.getLastSeq()).isEqualTo(1);

    // Read again, it brings nothing in twice.
    service.catchUp(row.getId());
    verify(events, after(300).times(1)).changed(any(), any(), any(), anyLong());
    assertThat(reads).hasSize(2);
    assertThat(stored).hasSize(1);
  }

  @Test
  void protectedPlacesThatChangedInATurnGateRookDoesntSeeAreNamedTenAtMost() {
    assertThat(RunService.unseen(row("codex", "edit"))).as("Codex applies its changes in its sandbox").isTrue();
    assertThat(RunService.unseen(row("claude-code", "edit")))
        .as("Claude Code's sandbox runs commands without asking and guards exact names only").isTrue();
    assertThat(RunService.unseen(row("claude-code", "bypass"))).isTrue();
    assertThat(RunService.unseen(row("codex", "bypass"))).isTrue();
    assertThat(RunService.unseen(row("cursor", "edit"))).as("its changes and commands all reach GateRook").isFalse();
    assertThat(RunService.unseen(row("claude-code", "ask"))).isFalse();
    assertThat(RunService.unseen(row("codex", "plan"))).isFalse();
    assertThat(RunService.unseen(row("gemini", "ask"))).isFalse();

    List<String> changed = IntStream.range(0, 12).mapToObj(i -> ".github/workflows/job" + i + ".yml").toList();
    assertThat(RunService.unseenChanges(row("codex", "edit"), changed)).isEqualTo("Codex changed protected places "
        + "in this turn: .github/workflows/job0.yml, .github/workflows/job1.yml, .github/workflows/job2.yml, "
        + ".github/workflows/job3.yml, .github/workflows/job4.yml, .github/workflows/job5.yml, "
        + ".github/workflows/job6.yml, .github/workflows/job7.yml, .github/workflows/job8.yml, "
        + ".github/workflows/job9.yml and 2 more. Not every such change asks you in this mode; check them in the "
        + "diff before you continue the run, open the worktree or publish changes.");
    assertThat(RunService.unseenChanges(row("claude-code", "bypass"), List.of("Jenkinsfile"))).isEqualTo(
        "Claude Code changed protected places without asking: Jenkinsfile. With Bypass permissions GateRook can't "
            + "stop that; check them in the diff before you continue the run, open the worktree or publish changes.");
  }
}
