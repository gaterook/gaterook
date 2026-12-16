package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowable;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.broker.PathPolicy;
import com.gaterook.core.development.internal.broker.PermissionBroker;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.development.internal.session.SessionSink;
import com.gaterook.core.development.internal.session.SessionSink.PermissionAsk;
import com.gaterook.core.development.internal.session.SessionSink.PermissionDecision;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption.Kind;
import com.gaterook.core.development.internal.session.SessionSink.Question;
import com.gaterook.core.development.internal.session.SessionSink.TurnEnd;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import com.gaterook.core.development.internal.session.WorktreeGit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.transaction.PlatformTransactionManager;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * A run's sink: only one-time answers reach the page, the program's end always reaches the run's host, and the end of
 * a turn sends the person's waiting message or leaves the run idle.
 */
class ActiveRunTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final Duration WINDOW = Duration.ofSeconds(5);
  private static final Instant START = Instant.parse("2026-12-05T10:00:00Z");
  private static final WorktreeGit REVIEWED_GIT = new WorktreeGit(Path.of("/workspace/shop"),
      "git -C /workspace/shop merge --ff-only refs/heads/develop", "develop");

  @TempDir
  Path dir;

  private final Map<DevelopmentRunItemEntity.Key, DevelopmentRunItemEntity> rows = new ConcurrentHashMap<>();
  private final AtomicInteger ended = new AtomicInteger();
  private final AtomicInteger backgroundChanges = new AtomicInteger();
  private final List<ActiveRun.Queued> sent = new ArrayList<>();
  /** What each turn the run started sent to the agent. */
  private final List<AgentSession.Prompt> turns = new ArrayList<>();
  private final LinkedBlockingQueue<Boolean> queueChanges = new LinkedBlockingQueue<>();
  private DevelopmentRunItemRepository repository;
  private PermissionBroker broker;
  private ActiveRun run;
  private boolean closing;
  private volatile String gitRevision = "old";
  private volatile boolean targetsCurrent;

  @BeforeEach
  void run() {
    repository = mock(DevelopmentRunItemRepository.class);
    when(repository.save(any())).thenAnswer(a -> {
      DevelopmentRunItemEntity e = a.getArgument(0);
      rows.put(new DevelopmentRunItemEntity.Key(e.getRunId(), e.getItemId()), e);
      return e;
    });
    when(repository.findById(any())).thenAnswer(a -> Optional.ofNullable(rows.get(a.getArgument(0))));
    ItemWriter items = new ItemWriter("dr_1", 0, repository, mock(PlatformTransactionManager.class),
        Masker.standard(), Clock.systemUTC());
    broker = new PermissionBroker(Mode.ASK, new PathPolicy(dir, List.of()));
    run = new ActiveRun("dr_1", items, broker, new ActiveRun.Host() {
      @Override
      public boolean coreStopping() { return closing; }

      @Override
      public String gitRevision(ActiveRun r, WorktreeGit git) { return gitRevision; }

      @Override
      public boolean reviewedTargetsCurrent(ActiveRun r) { return targetsCurrent; }

      @Override
      public WorktreeGit reviewedGit(ActiveRun r, PermissionAsk ask) {
        return REVIEWED_GIT.matches(ask.command()) ? REVIEWED_GIT : null;
      }

      @Override
      public void changed(ActiveRun r) {}

      @Override
      public void ended(ActiveRun r) {
        ended.incrementAndGet();
      }

      @Override
      public void send(ActiveRun r, List<ActiveRun.Queued> messages) {
        sent.addAll(messages);
        turns.add(ActiveRun.Queued.prompt(messages));
        r.state(ActiveRun.WORKING, null);
      }

      @Override
      public boolean steer(ActiveRun r, ActiveRun.Queued message) throws AgentSession.SessionException {
        return r.session().steer(message.prompt());
      }

      @Override
      public void queueChanged(ActiveRun r) {
        queueChanges.add(true);
      }

      @Override
      public void backgroundChanged(ActiveRun r) {
        backgroundChanges.incrementAndGet();
      }
    });
  }

  private ActiveRun.Queued waiting(String text) {
    return waiting(text, false);
  }

  private ActiveRun.Queued waiting(String text, boolean later) {
    ActiveRun.Queued message = new ActiveRun.Queued(run.nextId("user"), text, List.of(), Instant.EPOCH,
        run.items().seq(), later);
    run.enqueue(message);
    return message;
  }

  private static SessionSink.TurnEnd end(String stopReason) {
    return new SessionSink.TurnEnd(stopReason, "error".equals(stopReason) ? "boom" : null, null);
  }

  private JsonNode stored(String itemId) {
    return JSON.readTree(rows.get(new DevelopmentRunItemEntity.Key("dr_1", itemId)).getPayload());
  }

  @Test
  void anExplicitTokenStopMarksTheRunWhileErrorTextDoesNot() {
    run.turnEnded(new TurnEnd("error", "The test output says token limit reached.", null));
    assertThat(rows.values()).noneMatch(r -> r.getKind().equals("usage"));

    run.turnEnded(new TurnEnd("max_tokens", null, null));
    assertThat(rows.values()).filteredOn(r -> r.getKind().equals("usage")).singleElement()
        .satisfies(r -> {
          JsonNode usage = stored(r.getItemId());
          assertThat(usage.path("limitReached").asBoolean()).isTrue();
          assertThat(usage.path("limitScope").asString()).isEqualTo("turn");
        });
    assertThat(run.state()).isEqualTo(ActiveRun.IDLE);
  }

  @Test
  void staleGitApprovalsCannotReleaseANativeCommand() throws Exception {
    WorktreeGit git = WorktreeGit.commands(dir, List.of("develop")).getFirst();
    PermissionAsk ask = new PermissionAsk("git", RunItem.ToolKind.EXECUTE, "Run Git", git.command(),
        List.of(dir.toString()), List.of(new PermissionOption("allow", "Allow", Kind.ALLOW_ONCE),
        new PermissionOption("deny", "Deny", Kind.REJECT_ONCE)));
    broker.mode(Mode.EDIT);
    CompletableFuture<PermissionDecision> decided = CompletableFuture.supplyAsync(() -> run.gitPermission(git, ask));
    for (int i = 0; i < 500 && !broker.waiting("perm:git"); i++) Thread.sleep(10);
    gitRevision = "new";
    broker.answer("perm:git", "allow");
    assertThat(decided.get(5, TimeUnit.SECONDS).allowed()).isFalse();
    assertThat(stored("perm:git").get("state").asString()).isEqualTo("denied");
    gitRevision = "";
    assertThat(run.gitPermission(git, ask).allowed()).isFalse();
    gitRevision = "unchanged";
    broker.mode(Mode.ASK);
    assertThat(run.gitPermission(git, ask).allowed()).isFalse();
  }

  @Test
  void aReviewedGitCommandNeedsCurrentTargetsOnBothSidesOfApproval() throws Exception {
    PermissionAsk ask = new PermissionAsk("merge", RunItem.ToolKind.EXECUTE, "Merge", "git merge --ff-only task",
        List.of("/workspace/shop"), List.of(new PermissionOption("allow", "Allow", Kind.ALLOW_ONCE)));
    assertThat(run.reviewedCommand(ask).allowed()).isFalse();
    targetsCurrent = true;
    var result = CompletableFuture.supplyAsync(() -> run.reviewedCommand(ask));
    for (int i = 0; i < 500 && !broker.waiting("perm:merge"); i++) Thread.sleep(10);
    assertThat(broker.waiting("perm:merge")).isTrue();
    targetsCurrent = false;
    broker.answer("perm:merge", "allow");
    assertThat(result.get(5, TimeUnit.SECONDS).allowed()).isFalse();
  }

  @Test
  void confirmedBypassChecksTheReviewedTargetForEveryCommandWithoutWaiting() throws Exception {
    String command = "/bin/bash -lc 'git -C /workspace/shop merge --ff-only refs/heads/develop'";
    PermissionAsk ask = new PermissionAsk("merge", RunItem.ToolKind.EXECUTE, "Merge", command,
        List.of("/workspace/shop"), List.of(new PermissionOption("allow", "Allow once", Kind.ALLOW_ONCE)));
    targetsCurrent = true;
    broker.mode(Mode.BYPASS);
    var result = CompletableFuture.supplyAsync(() -> run.reviewedCommand(ask));
    assertThat(result.get(2, TimeUnit.SECONDS)).isEqualTo(PermissionDecision.allow("allow"));
    targetsCurrent = false;
    assertThat(run.reviewedCommand(ask).allowed()).isFalse();
    assertThat(broker.anyWaiting()).isFalse();
    assertThat(rows.values()).noneMatch(row -> row.getKind().equals("permission"));
  }

  @Test
  void confirmedBypassRunsOtherReviewedCommandsWithoutAskingWhileTheTargetsAreCurrent() throws Exception {
    broker.mode(Mode.BYPASS);
    int id = 0;
    for (String command : List.of("git -C /workspace/shop status --short",
        "git -C /workspace/other merge --ff-only refs/heads/develop",
        "/bin/bash -lc 'git -C /workspace/shop merge --ff-only refs/heads/develop && make'")) {
      PermissionAsk ask = new PermissionAsk("bypass-" + id++, RunItem.ToolKind.EXECUTE, "Run command", command,
          List.of("/workspace/shop"), List.of(new PermissionOption("deny", "Deny", Kind.REJECT_ONCE),
              new PermissionOption("allow", "Allow once", Kind.ALLOW_ONCE)));
      targetsCurrent = true;
      var result = CompletableFuture.supplyAsync(() -> run.reviewedCommand(ask));
      assertThat(result.get(2, TimeUnit.SECONDS)).isEqualTo(PermissionDecision.allow("allow"));
      targetsCurrent = false;
      assertThat(run.reviewedCommand(ask).allowed()).isFalse();
    }
    assertThat(broker.anyWaiting()).isFalse();
  }

  @Test
  void selectingBypassReleasesAnyReviewedCommandWaitingForThePerson() throws Exception {
    targetsCurrent = true;
    PermissionAsk ask = new PermissionAsk("other", RunItem.ToolKind.EXECUTE, "Run command",
        "git -C /workspace/shop log --oneline -5", List.of("/workspace/shop"),
        List.of(new PermissionOption("deny", "Deny", Kind.REJECT_ONCE),
            new PermissionOption("allow", "Allow once", Kind.ALLOW_ONCE)));
    var result = CompletableFuture.supplyAsync(() -> run.reviewedCommand(ask));
    for (int i = 0; i < 500 && !broker.waiting("perm:other"); i++) Thread.sleep(10);
    assertThat(broker.waiting("perm:other")).isTrue();
    broker.mode(Mode.BYPASS);
    assertThat(result.get(2, TimeUnit.SECONDS).allowed()).isTrue();
    assertThat(stored("perm:other").path("by").asString()).isEqualTo("mode");
  }

  @Test
  void otherReviewedCommandsStillWaitInEdit() throws Exception {
    targetsCurrent = true;
    broker.mode(Mode.EDIT);
    PermissionAsk ask = new PermissionAsk("edit", RunItem.ToolKind.EXECUTE, "Run command",
        "git -C /workspace/shop status", List.of("/workspace/shop"),
        List.of(new PermissionOption("deny", "Deny", Kind.REJECT_ONCE),
            new PermissionOption("allow", "Allow once", Kind.ALLOW_ONCE)));
    var result = CompletableFuture.supplyAsync(() -> run.reviewedCommand(ask));
    for (int i = 0; i < 500 && !broker.waiting("perm:edit"); i++) Thread.sleep(10);
    assertThat(broker.waiting("perm:edit")).isTrue();
    broker.answer("perm:edit", "deny");
    assertThat(result.get(2, TimeUnit.SECONDS).allowed()).isFalse();
  }

  @Test
  void selectingBypassWhileGitWaitsKeepsTheCheckoutCheckAndRecordsTheDecision() throws Exception {
    WorktreeGit git = REVIEWED_GIT;
    broker.mode(Mode.EDIT);
    for (boolean stale : List.of(false, true)) {
      String id = "git-" + stale;
      PermissionAsk ask = new PermissionAsk(id, RunItem.ToolKind.EXECUTE, "Run Git", git.command(),
          List.of(git.tree().toString()), List.of(new PermissionOption("allow", "Allow once", Kind.ALLOW_ONCE)));
      var result = CompletableFuture.supplyAsync(() -> run.gitPermission(git, ask));
      for (int i = 0; i < 500 && !broker.waiting("perm:" + id); i++) Thread.sleep(10);
      assertThat(broker.waiting("perm:" + id)).isTrue();
      if (stale) gitRevision = "changed";
      broker.mode(Mode.BYPASS);
      assertThat(result.get(2, TimeUnit.SECONDS).allowed()).isEqualTo(!stale);
      assertThat(stored("perm:" + id).path("state").asString()).isEqualTo(stale ? "denied" : "allowed");
      assertThat(stored("perm:" + id).path("by").asString()).isEqualTo(stale ? "run" : "mode");
      broker.mode(Mode.EDIT);
    }
  }

  @Test
  void thePageIsOfferedOnlyTheOneTimeAnswers() throws Exception {
    PermissionAsk ask = new PermissionAsk("toolu_1", RunItem.ToolKind.EDIT, "Edit app.js", null, List.of("app.js"),
        List.of(new PermissionOption("allow", "Allow", Kind.ALLOW_ONCE),
            new PermissionOption("always", "Always allow", Kind.ALLOW_ALWAYS),
            new PermissionOption("deny", "Reject", Kind.REJECT_ONCE),
            new PermissionOption("never", "Always reject", Kind.REJECT_ALWAYS)));
    CompletableFuture<PermissionDecision> decided = CompletableFuture.supplyAsync(() -> run.permission(ask));
    for (int i = 0; i < 500 && !rows.containsKey(
        new DevelopmentRunItemEntity.Key("dr_1", "perm:toolu_1")); i++) {
      Thread.sleep(10);
    }

    List<String> offered = new ArrayList<>();
    stored("perm:toolu_1").get("options").forEach(o -> offered.add(o.get("id").asString()));
    assertThat(offered).containsExactly("allow", "deny");
    assertThatThrownBy(() -> broker.answer("perm:toolu_1", "always")).as("an always answer can't be sent either")
        .isInstanceOfSatisfying(ProblemException.class,
            e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.UNPROCESSABLE));
    broker.answer("perm:toolu_1", "allow");
    assertThat(decided.get(5, TimeUnit.SECONDS)).isEqualTo(PermissionDecision.allow("allow"));
  }

  @Test
  void aRequestShowsTheChangeItAsksForAndKeepsThePersonsNote() throws Exception {
    PermissionAsk ask = new PermissionAsk("toolu_5", RunItem.ToolKind.EDIT, "Edit app.js", null, List.of("app.js"),
        List.of(new PermissionOption("allow", "Allow", Kind.ALLOW_ONCE),
            new PermissionOption("deny", "Deny", Kind.REJECT_ONCE)), false, "@@ -1 +1 @@\n-a\n+b");
    CompletableFuture<PermissionDecision> decided = CompletableFuture.supplyAsync(() -> run.permission(ask));
    for (int i = 0; i < 500 && !broker.waiting("perm:toolu_5"); i++) {
      Thread.sleep(10);
    }

    assertThat(stored("perm:toolu_5").get("detail").asString()).isEqualTo("@@ -1 +1 @@\n-a\n+b");
    broker.answer("perm:toolu_5", "deny", "Keep a");
    assertThat(decided.get(5, TimeUnit.SECONDS).message()).endsWith("Keep a");
    JsonNode ended = stored("perm:toolu_5");
    assertThat(ended.get("message").asString()).isEqualTo("Keep a");
    assertThat(ended.get("state").asString()).isEqualTo("denied");
  }

  @Test
  void answersAreDurableBeforeTheProviderResumesAndUnofferedChoicesKeepTheQuestionOpen() throws Exception {
    ActiveRun.Host host = mock(ActiveRun.Host.class);
    var live = new ActiveRun("dr_1", run.items(), broker, host);
    var visible = new CompletableFuture<Void>();
    var resumeProvider = new CompletableFuture<Void>();
    doAnswer(call -> {
      if ("question".equals(live.waiting())) {
        visible.complete(null);
        resumeProvider.get(5, TimeUnit.SECONDS);
      }
      return null;
    }).when(host).changed(live);
    Question question = new Question("native-q", "Choose a branch", List.of("develop", "main"), false, "Branch",
        List.of(), 1, 1, false);
    var answered = CompletableFuture.supplyAsync(() -> live.question(question));
    String id = ItemWriter.storedId("question:native-q");
    try {
      visible.get(5, TimeUnit.SECONDS);
      assertThat(stored(id).get("allowOther").asBoolean()).isFalse();
      assertThat(live.questionForDraft(id)).isNull();
      assertThatThrownBy(() -> live.answer(id, "another-branch")).isInstanceOf(ProblemException.class);
      assertThat(live.waiting()).isEqualTo("question");
      live.answer(id, "develop");
      assertThat(live.waiting()).isNull();
      assertThat(stored(id).get("state").asString()).isEqualTo("answered");
      assertThat(stored(id).get("answer").asString()).isEqualTo("develop");
      assertThatThrownBy(() -> live.answer(id, "main")).isInstanceOfSatisfying(ProblemException.class,
          e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.CONFLICT));
      assertThat(answered).isNotDone();
    } finally {
      resumeProvider.complete(null);
    }
    assertThat(answered.get(5, TimeUnit.SECONDS)).isEqualTo("develop");
  }

  @Test
  void aQuestionShowsItsHeaderDescriptionsAndPlaceAndWaitsForTheAnswer() throws Exception {
    Question asked = new Question("toolu_9:q1", "Which checks?", List.of("Lint", "Tests"), true, "Checks",
        List.of("", "Unit and integration"), 2, 3);
    CompletableFuture<String> answered = CompletableFuture.supplyAsync(() -> run.question(asked));
    String itemId = ItemWriter.storedId("question:toolu_9:q1");
    for (int i = 0; i < 500 && !rows.containsKey(new DevelopmentRunItemEntity.Key("dr_1", itemId)); i++) {
      Thread.sleep(10);
    }

    JsonNode stored = stored(itemId);
    assertThat(stored.get("header").asString()).isEqualTo("Checks");
    assertThat(stored.get("multiple").asBoolean()).isTrue();
    assertThat(stored.get("descriptions")).extracting(JsonNode::asString).containsExactly("", "Unit and integration");
    assertThat(List.of(stored.get("position").asInt(), stored.get("count").asInt())).containsExactly(2, 3);
    assertThat(run.questionForDraft(itemId)).isEqualTo(asked);
    run.answer(itemId, "Lint\nTests");
    assertThat(run.questionForDraft(itemId)).isNull();
    assertThat(answered.get(5, TimeUnit.SECONDS)).isEqualTo("Lint\nTests");
  }

  @Test
  void aRequestOfferingOnlyAlwaysAnswersIsRefusedWithoutWaiting() throws Exception {
    PermissionAsk ask = new PermissionAsk("toolu_2", RunItem.ToolKind.EDIT, "Edit app.js", null, List.of("app.js"),
        List.of(new PermissionOption("always", "Always allow", Kind.ALLOW_ALWAYS),
            new PermissionOption("never", "Always reject", Kind.REJECT_ALWAYS)));

    PermissionDecision d = CompletableFuture.supplyAsync(() -> run.permission(ask)).get(5, TimeUnit.SECONDS);

    assertThat(d.allowed()).isFalse();
    assertThat(d.optionId()).isNull();
    assertThat(broker.anyWaiting()).isFalse();
    run.items().flush();
    assertThat(stored("perm:toolu_2").get("state").asString()).isEqualTo("denied");
  }

  @Test
  void anExitDuringCoreShutdownIsAnInterruptionEvenBeforeTheSessionIsClosed() {
    closing = true;
    run.turnEnded(new TurnEnd("error", "lost agent", null));
    run.exited(130, List.of("earlier diagnostic"));
    run.endForShutdown();
    assertThat(run.state()).isEqualTo(ActiveRun.INTERRUPTED);
    assertThat(run.error()).isNull();
    assertThat(rows).hasSize(1);
    JsonNode notice = JSON.readTree(rows.values().iterator().next().getPayload());
    assertThat(notice.path("level").asString()).isEqualTo("warning");
    assertThat(notice.path("text").asString()).contains("GateRook stopped");
    assertThat(ended).hasValue(1);
  }

  @Test
  void aProcessInterruptedDuringShutdownBetweenTurnsLeavesTheConversationReady() {
    run.state(ActiveRun.IDLE, null);
    closing = true;
    run.exited(130, List.of("earlier diagnostic"));
    assertThat(run.state()).isEqualTo(ActiveRun.READY);
    assertThat(run.error()).isNull();
    assertThat(rows).isEmpty();
  }

  @Test
  void anInterruptReportsTheExitSeparatelyFromEarlierTerminalOutput() {
    run.exited(130, List.of("\033[2mEarlier MCP failure\033[0m", "\033[0m"));
    assertThat(run.error()).isEqualTo("The agent was interrupted (exit code 130).");
    assertThat(run.state()).isEqualTo(ActiveRun.FAILED);
    JsonNode notice = JSON.readTree(rows.values().iterator().next().getPayload());
    assertThat(notice.path("text").asString()).isEqualTo(run.error());
    assertThat(notice.path("detail").asString()).isEqualTo("Earlier MCP failure");
  }

  @Test
  void theHostHearsTheProgramsEndEvenWhenTheLastItemsCantBeStored() {
    run.item(new RunItem.AgentText("msg_1:0", "half a sentence", false));
    doThrow(new IllegalStateException("The disk is full")).when(repository).save(any());

    catchThrowable(() -> run.exited(3, List.of("fatal: boom")));

    assertThat(ended).hasValue(1);
  }

  @Test
  void aZeroExitDuringAnUnfinishedTurnIsStillAFailure() {
    run.state(ActiveRun.WORKING, null);
    run.turnEnded(new TurnEnd("error", "The agent stopped during the turn.", null));
    run.exited(0, List.of());

    assertThat(run.state()).isEqualTo(ActiveRun.FAILED);
  }

  @Test
  void aNonzeroExitAfterAFinishedTurnIsStillAFailure() {
    run.turnEnded(end("end_turn"));
    run.exited(3, List.of("fatal: boom"));

    assertThat(run.state()).isEqualTo(ActiveRun.FAILED);
    assertThat(run.error()).isEqualTo("The agent's program ended with exit code 3.");
    assertThat(rows.values()).anySatisfy(row ->
        assertThat(JSON.readTree(row.getPayload()).path("detail").asString("")).isEqualTo("fatal: boom"));
  }

  @Test
  void aTurnTheAgentTakesByItselfMakesTheRunWorkUntilItEndsAsAnyTurn() {
    run.state(ActiveRun.IDLE, null);

    assertThat(run.turnStarted()).isTrue();

    // Its requests and questions wait for the person as in any turn, and the person's message waits for its end.
    assertThat(run.state()).isEqualTo(ActiveRun.WORKING);
    assertThat(run.allowsPersonalControl()).isTrue();
    ActiveRun.Queued next = waiting("Then commit it");
    assertThat(sent).isEmpty();
    run.turnEnded(end("end_turn"));
    assertThat(sent).containsExactly(next);
    run.turnEnded(end("end_turn"));
    assertThat(run.state()).isEqualTo(ActiveRun.IDLE);
  }

  @Test
  void whatAnInterruptTookBackStaysTakenInATurnTheAgentTakesByItself() {
    run.working(START);
    long interrupted = run.workerEpoch();
    run.revokeWorkerGrants();
    run.turnEnded(end("cancelled"));

    assertThat(run.turnStarted()).isTrue();

    assertThat(run.state()).isEqualTo(ActiveRun.WORKING);
    assertThat(run.allowsPersonalControl()).isFalse();
    assertThat(run.acceptsWorkerGrant(run.workerEpoch())).isFalse();
    run.turnEnded(end("end_turn"));
    // The person's next message gives them back, never the grants of the interrupted turn.
    run.working(START.plusSeconds(60));
    assertThat(run.allowsPersonalControl()).isTrue();
    assertThat(run.acceptsWorkerGrant(run.workerEpoch())).isTrue();
    assertThat(run.acceptsWorkerGrant(interrupted)).isFalse();
  }

  @Test
  void anIdleRunWhoseAgentWorksInTheBackgroundKeepsItsProgramUntilThatWorkEnds() {
    run.state(ActiveRun.IDLE, null);
    assertThat(run.vacant()).isTrue();

    // The agent's turn ended with a command of its still running: it goes on by itself when the command ends.
    run.background(1);
    assertThat(run.background()).isEqualTo(1);
    assertThat(run.state()).isEqualTo(ActiveRun.IDLE);
    assertThat(run.vacant()).isFalse();
    assertThat(run.makeRoom()).as("closing it would end the command it waits for").isFalse();
    assertThat(run.ending()).isFalse();
    run.background(1);
    assertThat(backgroundChanges).as("the pages hear of changes only").hasValue(1);

    run.background(0);
    assertThat(run.vacant()).isTrue();
    assertThat(backgroundChanges).hasValue(2);

    // Its program's end ends that work too.
    run.background(2);
    run.exited(0, List.of());
    assertThat(run.background()).isZero();
    run.background(1);
    assertThat(run.background()).isZero();
    assertThat(backgroundChanges).hasValue(3);
  }

  @Test
  void aRunInATurnOfItsOwnOrEndingDoesntTakeATurnTheAgentBeginsByItself() {
    run.state(ActiveRun.WORKING, null);
    assertThat(run.turnStarted()).as("the run's own message is on its way to the agent").isFalse();
    run.state(ActiveRun.IDLE, null);
    run.end(ActiveRun.STOPPED);

    assertThat(run.turnStarted()).isFalse();
    assertThat(run.state()).isEqualTo(ActiveRun.IDLE);
  }

  @Test
  void aTurnThatEndsOnItsOwnSendsEveryWaitingMessageAsOne() {
    run.state(ActiveRun.WORKING, null);
    ActiveRun.Queued first = waiting("Also add a test");
    ActiveRun.Queued second = waiting("And update the README", true);

    run.turnEnded(end("end_turn"));

    assertThat(sent).as("each keeps its own conversation item").containsExactly(first, second);
    assertThat(turns).singleElement().satisfies(p -> {
      assertThat(p.text()).isEqualTo("Also add a test\n\nAnd update the README");
      assertThat(p.itemId()).isEqualTo(first.id());
    });
    assertThat(run.state()).as("the next turn starts with them: the run never waits for the person in between")
        .isEqualTo(ActiveRun.WORKING);
    assertThat(run.queue()).isEmpty();

    run.turnEnded(end("end_turn"));

    assertThat(turns).hasSize(1);
    assertThat(run.state()).isEqualTo(ActiveRun.IDLE);
  }

  @Test
  void aSlashCommandStartsATurnOfItsOwn() {
    run.state(ActiveRun.WORKING, null);
    ActiveRun.Queued note = waiting("Keep the old API");
    ActiveRun.Queued command = waiting("  /review");
    ActiveRun.Queued after = waiting("Then fix what it finds", true);
    ActiveRun.Queued last = waiting("And add a test", true);

    run.turnEnded(end("end_turn"));
    run.turnEnded(end("end_turn"));
    run.turnEnded(end("end_turn"));

    assertThat(turns).extracting(AgentSession.Prompt::text).containsExactly("Keep the old API", "  /review",
        "Then fix what it finds\n\nAnd add a test");
    assertThat(sent).containsExactly(note, command, after, last);
  }

  @Test
  void aTurnThatWasInterruptedOrFailedLeavesTheWaitingMessagesToThePerson() {
    for (String reason : List.of("cancelled", "error", "max_tokens", "refusal")) {
      run.state(ActiveRun.WORKING, null);
      ActiveRun.Queued message = waiting("Also add a test");

      run.turnEnded(end(reason));

      assertThat(sent).as(reason).isEmpty();
      assertThat(run.state()).as(reason).isEqualTo(ActiveRun.IDLE);
      assertThat(run.queue()).as(reason).containsExactly(message);
      assertThat(run.unqueue(message.id())).isEqualTo(message);
    }
  }

  @Test
  void aMessageAskedForNowGoesFirstAndIsSentHoweverTheTurnEnds() {
    run.state(ActiveRun.WORKING, null);
    ActiveRun.Queued first = waiting("Also add a test");
    ActiveRun.Queued second = waiting("Stop: the wrong file");

    run.sendNow(run.unqueue(second.id()));
    assertThat(run.queue()).containsExactly(second, first);
    run.turnEnded(end("cancelled"));

    assertThat(sent).containsExactly(second);
    assertThat(run.queue()).containsExactly(first);

    run.turnEnded(end("cancelled"));

    assertThat(sent).as("only the message asked for now passes an interrupted turn").containsExactly(second);
    assertThat(run.state()).isEqualTo(ActiveRun.IDLE);
  }

  @Test
  void aMessageForAfterTheTurnIsNeverOfferedToIt() throws Exception {
    AgentSession session = steeringSession();
    when(session.steer(any())).thenReturn(true);
    ActiveRun.Queued later = waiting("When you are done, update the changelog", true);
    ActiveRun.Queued now = waiting("Use the existing helper");
    awaitQueueChange();
    awaitQueueChange();

    assertThat(run.queue()).as("a message for now passes one that waits for the turn's end").containsExactly(later);
    verify(session).steer(now.prompt());
    run.steerable();
    verify(session, times(1)).steer(any());

    run.turnEnded(end("end_turn"));
    assertThat(sent).containsExactly(later);
  }

  @Test
  void aMessageAskedForNowJoinsATurnThatTakesInput() throws Exception {
    AgentSession session = steeringSession();
    when(session.steer(any())).thenReturn(true);
    ActiveRun.Queued later = waiting("Also check the docs", true);

    assertThat(run.promote(run.unqueue(later.id()))).isTrue();
    awaitQueueChange();
    awaitQueueChange();

    assertThat(run.queue()).isEmpty();
    verify(session).steer(later.prompt());
    assertThat(stored(later.id()).path("steered").asBoolean()).isTrue();
  }

  @Test
  void aTurnWithoutAnInputWindowRefusesAPromotion() {
    run.state(ActiveRun.WORKING, null);
    ActiveRun.Queued later = waiting("Also check the docs", true);
    ActiveRun.Queued message = run.unqueue(later.id());

    assertThat(run.takesInput()).isFalse();
    assertThat(run.promote(message)).isFalse();
    assertThat(run.queue()).isEmpty();
  }

  @Test
  void aRunThatEndsGivesBackWhatStillWaited() {
    ActiveRun.Queued message = waiting("Also add a test");

    assertThat(run.unqueue("queued-none")).isNull();
    assertThat(run.dropQueue()).containsExactly(message);
    assertThat(run.queue()).isEmpty();
  }

  @Test
  void aMessageRestartsATurnUntilTheAgentAnswersOrForItsFirstSeconds() {
    steeringSession();
    run.working(START);
    assertThat(run.restartsFor(START.plusSeconds(60), WINDOW)).as("the agent hasn't answered").isTrue();

    run.item(new RunItem.Thinking("msg_1:0", "Reading the task", false));
    assertThat(run.restartsFor(START.plusMillis(4_999), WINDOW)).as("a young turn").isTrue();
    assertThat(run.restartsFor(START.plus(WINDOW), WINDOW)).as("an answered turn as old as the window").isFalse();

    run.working(START.plusSeconds(60));
    assertThat(run.restartsFor(START.plusSeconds(120), WINDOW)).as("the next turn hasn't answered").isTrue();
  }

  @Test
  void aMessageNeverRestartsATurnThatWaitsForThePersonDeliversAnotherOrCantTakeMessages() throws Exception {
    run.working(START);
    assertThat(run.restartsFor(START, WINDOW)).as("no session that takes messages").isFalse();

    AgentSession session = steeringSession();
    run.working(START);
    Question asked = new Question("toolu_9:q1", "Which checks?", List.of("Lint", "Tests"), true, "Checks",
        List.of("", "Unit and integration"), 1, 1);
    CompletableFuture<String> answered = CompletableFuture.supplyAsync(() -> run.question(asked));
    for (int i = 0; i < 500 && run.waiting() == null; i++) {
      Thread.sleep(10);
    }
    assertThat(run.restartsFor(START, WINDOW)).as("a question waits for the person").isFalse();
    run.answer(ItemWriter.storedId("question:toolu_9:q1"), "Lint");
    answered.get(5, TimeUnit.SECONDS);
    assertThat(run.restartsFor(START, WINDOW)).as("the young turn after the answer").isTrue();

    CompletableFuture<Boolean> receipt = new CompletableFuture<>();
    when(session.steer(any())).thenAnswer(a -> receipt.get(10, TimeUnit.SECONDS));
    waiting("Add tests");
    awaitQueueChange();
    assertThat(run.restartsFor(START, WINDOW)).as("another message is on its way to the agent").isFalse();
    receipt.complete(true);
    awaitQueueChange();
  }

  private AgentSession steeringSession() {
    AgentSession session = mock(AgentSession.class);
    when(session.supportsSteering()).thenReturn(true);
    run.session(session);
    run.state(ActiveRun.WORKING, null);
    return session;
  }

  private void awaitQueueChange() throws InterruptedException {
    assertThat(queueChanges.poll(5, TimeUnit.SECONDS)).as("the queue reports the delivery state change").isTrue();
  }

  @Test
  void anUnavailableSteerRetriesAtTheNextInputWindowDuringTheSameTurn() throws Exception {
    AgentSession session = steeringSession();
    when(session.steer(any())).thenReturn(false, true);
    ActiveRun.Queued message = waiting("Continue with these details");
    awaitQueueChange();
    awaitQueueChange();
    assertThat(run.queue()).containsExactly(message);

    run.steerable();
    awaitQueueChange();
    awaitQueueChange();

    assertThat(run.queue()).isEmpty();
    assertThat(run.state()).isEqualTo(ActiveRun.WORKING);
    assertThat(stored(message.id()).get("text").asString()).isEqualTo(message.text());
    assertThat(stored(message.id()).get("afterSeq").asLong()).isEqualTo(message.afterSeq());
    assertThat(stored(message.id()).path("steered").asBoolean()).isTrue();
    verify(session, times(2)).steer(message.prompt());
    run.turnEnded(end("end_turn"));
    assertThat(sent).isEmpty();
  }

  @Test
  void aTurnEndingDuringDeliverySendsOnlyADefinitelyUnacceptedMessageAgain() throws Exception {
    for (boolean accepted : List.of(false, true)) {
      AgentSession session = steeringSession();
      CompletableFuture<Boolean> receipt = new CompletableFuture<>();
      when(session.steer(any())).thenAnswer(a -> receipt.get(10, TimeUnit.SECONDS));
      ActiveRun.Queued message = waiting("Add tests");
      awaitQueueChange();
      assertThatThrownBy(() -> run.unqueue(message.id())).isInstanceOf(ProblemException.class);

      run.turnEnded(end("end_turn"));
      assertThat(sent).isEmpty();
      receipt.complete(accepted);
      awaitQueueChange();

      assertThat(run.queue()).isEmpty();
      if (accepted) {
        assertThat(sent).isEmpty();
        assertThat(stored(message.id()).get("text").asString()).isEqualTo(message.text());
      } else {
        assertThat(sent).containsExactly(message);
        sent.clear();
      }
    }
  }

  @Test
  void aCleanExitAfterTurnEndKeepsTheChatReadyWhileDeliveryIsUnconfirmed() throws Exception {
    AgentSession session = steeringSession();
    CompletableFuture<Boolean> receipt = new CompletableFuture<>();
    when(session.steer(any())).thenAnswer(a -> receipt.get(10, TimeUnit.SECONDS));
    ActiveRun.Queued message = waiting("Check the result");
    awaitQueueChange();
    try {
      assertThat(run.betweenTurns()).isFalse();
      run.turnEnded(end("end_turn"));
      assertThat(run.betweenTurns()).isTrue();
      run.exited(0, List.of());
      assertThat(run.state()).isEqualTo(ActiveRun.READY);
      assertThat(run.dropQueue()).isEmpty();
      run.items().flush();
      assertThat(stored(message.id()).get("text").asString()).contains("could not confirm delivery", message.text());
      assertThat(sent).isEmpty();
    } finally {
      receipt.complete(false);
    }
  }

  @Test
  void unconfirmedDeliveryIsKeptWithItsTextAndNeverRetried() throws Exception {
    AgentSession session = steeringSession();
    when(session.steer(any())).thenThrow(new AgentSession.SessionException("Timeout"));
    ActiveRun.Queued message = waiting("Work on the new file");
    awaitQueueChange();
    awaitQueueChange();

    assertThat(run.queue()).isEmpty();
    assertThat(stored(message.id()).get("text").asString()).contains("could not confirm delivery", message.text());
    run.steerable();
    run.turnEnded(end("end_turn"));
    verify(session).steer(message.prompt());
    assertThat(sent).isEmpty();
  }
}
