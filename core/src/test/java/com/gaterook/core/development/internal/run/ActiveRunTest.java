package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowable;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.broker.PathPolicy;
import com.gaterook.core.development.internal.broker.PermissionBroker;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.RunItem;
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
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.transaction.PlatformTransactionManager;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** A run's sink: only one-time answers reach the page, and the program's end always reaches the run's host. */
class ActiveRunTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  @TempDir
  Path dir;

  private final Map<DevelopmentRunItemEntity.Key, DevelopmentRunItemEntity> rows = new ConcurrentHashMap<>();
  private final AtomicInteger ended = new AtomicInteger();
  private DevelopmentRunItemRepository repository;
  private PermissionBroker broker;
  private ActiveRun run;
  private boolean closing;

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
      public void changed(ActiveRun r) {}

      @Override
      public void ended(ActiveRun r) {
        ended.incrementAndGet();
      }
    });
  }

  private JsonNode stored(String itemId) {
    return JSON.readTree(rows.get(new DevelopmentRunItemEntity.Key("dr_1", itemId)).getPayload());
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
    broker.answer("perm:toolu_5", "deny", "Keep a", chosen -> {});
    assertThat(decided.get(5, TimeUnit.SECONDS).message()).endsWith("Keep a");
    JsonNode ended = stored("perm:toolu_5");
    assertThat(ended.get("message").asString()).isEqualTo("Keep a");
    assertThat(ended.get("state").asString()).isEqualTo("denied");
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
    run.answer(itemId, "Lint\nTests");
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
    run.interruptForShutdown();
    assertThat(run.state()).isEqualTo(ActiveRun.INTERRUPTED);
    assertThat(run.error()).isNull();
    assertThat(rows).hasSize(1);
    JsonNode notice = JSON.readTree(rows.values().iterator().next().getPayload());
    assertThat(notice.path("level").asString()).isEqualTo("warning");
    assertThat(notice.path("text").asString()).contains("GateRook stopped");
    assertThat(ended).hasValue(1);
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
}
