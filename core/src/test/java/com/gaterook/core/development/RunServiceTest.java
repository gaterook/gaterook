package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.after;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.agents.AgentAccounts;
import com.gaterook.core.development.internal.broker.PathPolicy;
import com.gaterook.core.development.internal.broker.PermissionBroker;
import com.gaterook.core.development.internal.git.GitRunner;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.persistence.DevelopmentRunMemoryRepository;
import com.gaterook.core.development.internal.persistence.DevelopmentRunRepository;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.ItemWriter;
import com.gaterook.core.development.internal.run.PipelineRows;
import com.gaterook.core.development.internal.run.RunEvents;
import com.gaterook.core.development.internal.run.RunPrograms;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.run.Stage;
import com.gaterook.core.development.internal.run.StageRows;
import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.development.internal.session.SessionSink;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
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
import java.util.stream.IntStream;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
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
    return new RunService(null, null, null, null, null, null, factories, null, null, null, null, null, null, null, null,
        null, null, null, null, null, null, null, null, null, null, WINDOW, null);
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

  /** Runs as started before stages: none to verify. */
  private static PipelineRows noStages() {
    PipelineRows pipelines = mock(PipelineRows.class);
    when(pipelines.find(any())).thenReturn(new PipelineRows.Found(true, null));
    return pipelines;
  }

  private RunService service(RunRows rows) {
    return service(rows, null);
  }

  private RunService service(RunRows rows, TaskUsageLedger ledger) {
    // No stage results either: a list of runs reads whether each one's task closed.
    return new RunService(null, null, null, null, null, null, List.of(factory("claude-stream"),
        factory("acp"), factory("codex-app-server")), rows, noStages(), mock(StageRows.class), null, null, null, null,
        null, null, null, null, null, Clock.systemUTC(), null, dir, null, null, null, WINDOW, ledger);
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
  void anAgentsMergeOnStagesChangedOutsideGateRookIsRefusedBeforeThePersonIsAsked() {
    RunRows rows = mock(RunRows.class);
    PipelineRows pipelines = mock(PipelineRows.class);
    DevelopmentRunEntity row = row("claude", "ask");
    when(rows.get(row.getId())).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    // The run's row holds, its stages don't: their gate stays shut rather than reading as a run without stages.
    when(pipelines.find(row)).thenReturn(new PipelineRows.Found(false, null));
    RunTickets.Access access = mock(RunTickets.Access.class);
    when(access.runId()).thenReturn(row.getId());
    when(access.verifiedRun()).thenReturn(row);
    RunService service = new RunService(null, null, null, null, null, null, List.of(factory("claude-stream"),
        factory("acp"), factory("codex-app-server")), rows, pipelines, mock(StageRows.class), null, null, null, null,
        null, null, null, null, null, Clock.systemUTC(), null, dir, null, null, null, WINDOW, null);

    for (ThrowingCallable call : List.<ThrowingCallable>of(() -> service.mergeForAgent(access, null, "main"),
        () -> service.bringInForAgent(access, null, "main"))) {
      assertThatThrownBy(call).isInstanceOfSatisfying(ProblemException.class,
          e -> assertThat(e.title()).isEqualTo("Changed outside GateRook"));
    }
  }

  @Test
  void aRunOnCloseWhoseResultsChangedOutsideGateRookDoesntResume() {
    RunRows rows = mock(RunRows.class);
    PipelineRows pipelines = mock(PipelineRows.class);
    StageRows stages = mock(StageRows.class);
    DevelopmentRunEntity row = row("claude", "edit");
    row.setState(RunService.HANDED_OFF);
    when(rows.get(row.getId())).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    when(pipelines.find(row)).thenReturn(new PipelineRows.Found(true,
        new PipelineRows.Pipeline(row.getId(), Set.of(), Stage.CLOSE, "low", 1, 3, null, null)));
    // Close's results don't verify, so nothing shows that the task is still open: it may have closed.
    when(stages.find(row)).thenReturn(new StageRows.Found(false, List.of()));
    RunService service = new RunService(null, null, null, null, mock(GitRunner.class), null,
        List.of(factory("claude-stream"), factory("acp"), factory("codex-app-server")), rows, pipelines, stages, null,
        null, null, null, null, null, null, null, null, Clock.systemUTC(), null, dir, null, null, null, WINDOW, null);

    assertThatThrownBy(() -> service.resume(row.getId())).isInstanceOfSatisfying(ProblemException.class,
        e -> assertThat(e.title()).isEqualTo("Changed outside GateRook"));
  }

  @Test
  void closeReadsATaskThatClosedOrARunThatWasDiscardedOnceUntilGateRookStartsAgain() {
    RunRows rows = mock(RunRows.class);
    PipelineRows pipelines = mock(PipelineRows.class);
    StageRows stages = mock(StageRows.class);
    DevelopmentRunEntity closed = row("claude", "edit");
    closed.setState(RunService.HANDED_OFF);
    DevelopmentRunEntity discarded = row("claude", "edit");
    discarded.setState(RunService.DISCARDED);
    for (DevelopmentRunEntity row : List.of(closed, discarded)) {
      when(rows.get(row.getId())).thenReturn(row);
      when(rows.verified(row)).thenReturn(true);
      when(pipelines.find(row)).thenReturn(new PipelineRows.Found(true,
          new PipelineRows.Pipeline(row.getId(), Set.of(), Stage.CLOSE, "low", 1, 3, null, null)));
    }
    when(pipelines.runsOn(any())).thenReturn(List.of(closed.getId(), discarded.getId()));
    Instant at = Instant.parse("2026-01-02T03:04:05Z");
    // The task closed in its round: Close's own result is done.
    when(stages.find(closed)).thenReturn(new StageRows.Found(true, List.of(new StageRows.Result(Stage.CLOSE, 1, "main",
        "done", JsonNodeFactory.instance.objectNode().put("outcome", "none"), null, at, at))));
    when(stages.find(discarded)).thenReturn(new StageRows.Found(true, List.of()));
    RunService service = new RunService(null, null, null, null, mock(GitRunner.class), null,
        List.of(factory("claude-stream"), factory("acp"), factory("codex-app-server")), rows, pipelines, stages, null,
        null, null, null, null, null, null, null, null, Clock.systemUTC(), null, dir, null, null, null, WINDOW, null);

    service.followClose();
    service.followClose();
    service.followClose();

    // Read in the first pass, to settle what their turns left and to see that Close is done with them; never again.
    verify(rows, times(2)).get(closed.getId());
    verify(rows, times(2)).get(discarded.getId());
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
        mock(IntegrityAlerts.class), db, Clock.systemUTC()), noStages(), null, null, null, null, mock(RunTickets.class), null,
        null, Masker.standard(), mock(RunEvents.class), null, Clock.systemUTC(), db, dir, null, null, null, WINDOW, null);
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
    RunService service = new RunService(null, null, accounts, new RunPrograms(null, Map.of("codex", codex)), null, null,
        List.of(factory("claude-stream"), factory("acp"), codexReads), new RunRows(runs, items,
            mock(DevelopmentRunMemoryRepository.class), mac,
            mock(IntegrityAlerts.class), db, Clock.systemUTC()), noStages(), null, items, null, null, mock(RunTickets.class),
        null, null,
        Masker.standard(), events, paths, Clock.systemUTC(), db, dir, null, null, null, WINDOW, null);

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
        + "diff before you continue the run, open the worktree or hand off.");
    assertThat(RunService.unseenChanges(row("claude-code", "bypass"), List.of("Jenkinsfile"))).isEqualTo(
        "Claude Code changed protected places without asking: Jenkinsfile. With Bypass permissions GateRook can't "
            + "stop that; check them in the diff before you continue the run, open the worktree or hand off.");
  }
}
