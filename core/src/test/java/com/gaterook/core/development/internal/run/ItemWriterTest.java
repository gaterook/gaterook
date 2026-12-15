package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.platform.Masker;
import java.time.Clock;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.PlatformTransactionManager;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/** One row per item, masked as a whole, with the last word of a streaming text held back. */
class ItemWriterTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final String LEAKED = "ghp_" + "Zq81LmN0pR4sT7uV2wX5yA9bC3dE6fG1hJ4k";

  private final Map<DevelopmentRunItemEntity.Key, DevelopmentRunItemEntity> rows = new ConcurrentHashMap<>();
  private final AtomicInteger inserts = new AtomicInteger();
  private DevelopmentRunItemRepository repository;
  private ItemWriter writer;

  @BeforeEach
  void writer() {
    repository = mock(DevelopmentRunItemRepository.class);
    when(repository.save(any())).thenAnswer(a -> {
      DevelopmentRunItemEntity e = a.getArgument(0);
      inserts.incrementAndGet();
      rows.put(new DevelopmentRunItemEntity.Key(e.getRunId(), e.getItemId()), e);
      return e;
    });
    when(repository.findById(any())).thenAnswer(a -> Optional.ofNullable(rows.get(a.getArgument(0))));
    writer = new ItemWriter("dr_1", 7, repository, mock(PlatformTransactionManager.class), Masker.standard(),
        Clock.systemUTC());
  }

  private JsonNode stored(String itemId) {
    return JSON.readTree(rows.get(new DevelopmentRunItemEntity.Key("dr_1", itemId)).getPayload());
  }

  @Test
  void contextAndPlanHaveIndependentSnapshotsAndReplaceStaleFields() {
    writer.write(new RunItem.Context(100L, 200L));
    writer.write(new RunItem.Usage("rate-limit", null, null, null, null, new RunItem.Limit(false, null),
        new RunItem.Quota("Pro", List.of(new RunItem.Window("Weekly limit", 71, 1900000000L)))));
    writer.flush();
    assertThat(stored("context-usage").path("contextUsed").asLong()).isEqualTo(100L);
    assertThat(stored("context-usage").path("contextWindow").asLong()).isEqualTo(200L);
    assertThat(stored("rate-limit").path("plan").asString()).isEqualTo("Pro");
    assertThat(stored("rate-limit").at("/windows/0/usedPercent").asDouble()).isEqualTo(71);
    assertThat(stored("rate-limit").at("/windows/0/resetsAt").asLong()).isEqualTo(1900000000L);
    writer.write(new RunItem.Context(0L, null));
    writer.write(new RunItem.Usage("rate-limit", null, null, null, null, null, new RunItem.Quota(null, List.of())));
    writer.flush();
    assertThat(stored("context-usage").path("contextWindow").isNull()).isTrue();
    assertThat(stored("rate-limit").path("windows").isEmpty()).isTrue();
    assertThat(stored("rate-limit").path("plan").isNull()).isTrue();
  }

  @Test
  void latestQuotaGetsTheHigherSequenceEvenWhenReusingAnEarlierRowInTheSameFlush() {
    var empty = new RunItem.Quota(null, List.of());
    var live = new RunItem.Usage("rate-limit", null, null, null, null, new RunItem.Limit(false, null), empty);
    var snapshot = new RunItem.Usage("plan-usage", null, null, null, null, null, empty);
    writer.write(snapshot);
    writer.flush();
    writer.write(live);
    writer.write(snapshot);
    writer.flush();
    var plan = rows.get(new DevelopmentRunItemEntity.Key("dr_1", "plan-usage"));
    var rate = rows.get(new DevelopmentRunItemEntity.Key("dr_1", "rate-limit"));
    assertThat(plan.getSeq()).isGreaterThan(rate.getSeq());
    writer.write(snapshot);
    writer.write(live);
    writer.flush();
    assertThat(rate.getSeq()).isGreaterThan(plan.getSeq());
  }

  @Test
  void deltasOfAnItemAreOneRowUpdatedInPlaceWithTheRunsNextSequenceNumbers() {
    assertThat(writer.flush()).isFalse();
    writer.write(new RunItem.AgentText("msg_1:0", "Hello ", false));
    writer.write(new RunItem.AgentText("msg_1:0", "there ", false));
    writer.write(new RunItem.AgentText("msg_1:1", "Second ", false));

    assertThat(writer.flush()).isTrue();
    assertThat(stored("msg_1:0").get("text").asString()).isEqualTo("Hello there ");
    assertThat(rows.get(new DevelopmentRunItemEntity.Key("dr_1", "msg_1:0")).getSeq()).isEqualTo(8);
    assertThat(writer.seq()).isEqualTo(9);

    writer.write(new RunItem.AgentText("msg_1:0", "friend.", true));
    assertThat(writer.flush()).isTrue();
    DevelopmentRunItemEntity row = rows.get(new DevelopmentRunItemEntity.Key("dr_1", "msg_1:0"));
    assertThat(row.getSeq()).isEqualTo(10);
    assertThat(row.getPosition()).isEqualTo(8);
    assertThat(row.isDone()).isTrue();
    assertThat(stored("msg_1:0").get("text").asString()).isEqualTo("Hello there friend.");
    assertThat(inserts).hasValue(2);
    assertThat(writer.flush()).isFalse();
  }

  @Test
  void asyncChoicesStayWithTheirMessageAcrossFlushesAndMaskBothTitlesAndOptions() {
    writer.write(new RunItem.AgentText("call_choices", "Choose a scope. ", false));
    writer.flush();
    assertThat(stored("call_choices").has("questions")).isFalse();

    var questions = List.of(new RunItem.AsyncQuestion("Scope for " + LEAKED + "?",
        List.of("This project", "Other " + LEAKED)), new RunItem.AsyncQuestion("Any notes?", List.of()));
    writer.write(new RunItem.AgentText("call_choices", "", true, questions));
    writer.flush();
    writer.write(new RunItem.AgentText("call_choices", "", true));
    writer.flush();

    JsonNode saved = stored("call_choices");
    assertThat(saved.get("type").asString()).isEqualTo("text");
    assertThat(saved.get("text").asString()).isEqualTo("Choose a scope. ");
    assertThat(saved.at("/questions/0/title").asString()).startsWith("Scope for ");
    assertThat(saved.at("/questions/0/options/0").asString()).isEqualTo("This project");
    assertThat(saved.at("/questions/0/options/1").asString()).startsWith("Other ");
    assertThat(saved.at("/questions/1/title").asString()).isEqualTo("Any notes?");
    assertThat(saved.at("/questions/1/options")).isEmpty();
    assertThat(saved.toString()).doesNotContain(LEAKED);
    assertThat(inserts).hasValue(1);
  }

  @Test
  void anAsyncQuestionCanConsistEntirelyOfStructuredContent() {
    writer.write(new RunItem.AgentText("call_question", "", true,
        List.of(new RunItem.AsyncQuestion("Which option?", List.of("First", "Second")))));
    assertThat(writer.flush()).isTrue();
    assertThat(stored("call_question").at("/questions/0/options/1").asString()).isEqualTo("Second");
  }

  @Test
  void aMessageWrittenInAnotherAppIsStoredAsThePersonsMaskedAndKnownToTheRunsNextStart() {
    when(repository.existsById(any())).thenAnswer(a -> rows.containsKey(a.getArgument(0)));
    writer.write(new RunItem.UserText("01a23c10-ide", "Deploy with " + LEAKED));
    assertThat(writer.has("01a23c10-ide")).isTrue();
    writer.flush();

    JsonNode user = stored("01a23c10-ide");
    assertThat(user.get("type").asString()).isEqualTo("user");
    assertThat(user.get("text").asString()).startsWith("Deploy with ").doesNotContain(LEAKED);
    assertThat(user.get("done").asBoolean()).isTrue();
    ItemWriter next = new ItemWriter("dr_1", writer.seq(), repository, mock(PlatformTransactionManager.class),
        Masker.standard(), Clock.systemUTC());
    assertThat(next.has("01a23c10-ide")).isTrue();
    assertThat(next.has("01a23c10-other")).isFalse();
  }

  @Test
  void aFreshAgentCanReuseProviderItemIdsWhileResumeStillRecognizesItsOwnHistory() {
    when(repository.existsById(any())).thenAnswer(a -> rows.containsKey(a.getArgument(0)));
    writer.write(new RunItem.AgentText("turn-1", "Original agent.", true));
    writer.write(new RunItem.AgentText("1@turn-1", "Provider-supplied id.", true));
    writer.flush();
    ItemWriter switched = new ItemWriter("dr_1", writer.seq(), repository, mock(PlatformTransactionManager.class),
        Masker.standard(), Clock.systemUTC(), 1);
    assertThat(switched.has("turn-1")).isFalse();
    switched.write(new RunItem.AgentText("turn-1", "New agent.", true));
    switched.put("user-123-1", "user", JsonNodeFactory.instance.objectNode().put("text", "Continue."), true);
    switched.flush();
    assertThat(stored("turn-1").path("text").asString()).isEqualTo("Original agent.");
    assertThat(stored(switched.agentId("turn-1")).path("text").asString()).isEqualTo("New agent.");
    assertThat(rows).hasSize(4);

    ItemWriter resumed = new ItemWriter("dr_1", switched.seq(), repository, mock(PlatformTransactionManager.class),
        Masker.standard(), Clock.systemUTC(), 1);
    assertThat(resumed.has("turn-1")).isTrue();
    assertThat(resumed.has("user-123-1")).isTrue();
  }

  @Test
  void itemsAnotherWriterOfTheRunStoredMeanwhileComeBeforeThisOnes() {
    // The run's last start stored its last items as it ended, after this writer read the run's last number.
    when(repository.maxSeq("dr_1")).thenReturn(12L);
    writer.write(new RunItem.AgentText("msg_3:0", "Resumed.", true));

    assertThat(writer.flush()).isTrue();

    assertThat(rows.get(new DevelopmentRunItemEntity.Key("dr_1", "msg_3:0")).getSeq()).isEqualTo(13);
    assertThat(writer.seq()).isEqualTo(13);
  }

  @Test
  void anAccountLimitUpdateReplacesItsEarlierStatusAndResetTime() {
    writer.write(new RunItem.Usage("rate-limit", null, null, null, "100% used",
        new RunItem.Limit(true, 1_900_000_000L)));
    writer.flush();
    assertThat(stored("rate-limit").path("limitReached").asBoolean()).isTrue();
    assertThat(stored("rate-limit").path("limitScope").asString()).isEqualTo("account");
    assertThat(stored("rate-limit").path("limitResetsAt").asLong()).isEqualTo(1_900_000_000L);

    writer.write(new RunItem.Usage("rate-limit", null, null, null, "10% used", new RunItem.Limit(false, null)));
    writer.flush();
    assertThat(stored("rate-limit").get("limitReached").asBoolean()).isFalse();
    assertThat(stored("rate-limit").has("limitResetsAt")).isFalse();
  }

  @Test
  void aSecretCutAcrossDeltasIsNeverStoredInPart() {
    writer.write(new RunItem.AgentText("msg_2:0", "The key is " + LEAKED.substring(0, 20), false));
    writer.flush();
    assertThat(stored("msg_2:0").get("text").asString()).isEqualTo("The key is ");

    writer.write(new RunItem.AgentText("msg_2:0", LEAKED.substring(20) + " for the sandbox", false));
    writer.flush();
    String partial = stored("msg_2:0").get("text").asString();
    assertThat(partial).startsWith("The key is ").endsWith(" for the ").doesNotContain(LEAKED.substring(4, 20),
        LEAKED.substring(20));

    writer.write(new RunItem.Thinking("think-1", "token " + LEAKED, true));
    writer.write(new RunItem.AgentText("msg_2:0", "", true));
    writer.flush();
    assertThat(stored("msg_2:0").get("text").asString()).endsWith(" for the sandbox").doesNotContain(LEAKED);
    assertThat(stored("think-1").get("text").asString()).startsWith("token ").doesNotContain(LEAKED);
  }

  @Test
  void anEmptyThinkingBlockAndAFirstWordStillStreamingAreNotStored() {
    writer.write(new RunItem.Thinking("think-0", "", true));
    writer.write(new RunItem.AgentText("msg_3:0", "Hel", false));
    assertThat(writer.flush()).isFalse();
    assertThat(rows).isEmpty();

    writer.write(new RunItem.AgentText("msg_3:0", "lo there", true));
    assertThat(writer.flush()).isTrue();
    assertThat(stored("msg_3:0").get("text").asString()).isEqualTo("Hello there");
    assertThat(rows).hasSize(1);
    assertThat(writer.seq()).isEqualTo(8);
  }

  @Test
  void textFieldsOfToolsAndOwnItemsAreMaskedAndIdsKindsAndNumbersAreNot() {
    writer.write(new RunItem.ToolCall("toolu_1", RunItem.ToolKind.EXECUTE, "Run curl", RunItem.ToolStatus.COMPLETED,
        "curl -H 'Authorization: token " + LEAKED + "' https://example.test", java.util.List.of("/tmp/" + LEAKED),
        "answered " + LEAKED));
    writer.put("perm:toolu_1", "permission", JsonNodeFactory.instance.objectNode().put("state", "waiting")
        .put("command", "echo " + LEAKED).put("toolItemId", "toolu_1"), false);
    ObjectNode question = JsonNodeFactory.instance.objectNode().put("text", "Use " + LEAKED + "?");
    question.putArray("choices").add("Yes, " + LEAKED).add("No");
    question.putArray("descriptions").add("Sends " + LEAKED).add("");
    writer.put("question:q1", "question", question, false);
    writer.flush();

    JsonNode tool = stored("toolu_1");
    assertThat(tool.toString()).doesNotContain(LEAKED);
    assertThat(tool.get("kind").asString()).isEqualTo("execute");
    assertThat(tool.get("status").asString()).isEqualTo("completed");
    assertThat(tool.get("done").asBoolean()).isTrue();
    JsonNode ask = stored("perm:toolu_1");
    assertThat(ask.toString()).doesNotContain(LEAKED);
    assertThat(ask.get("toolItemId").asString()).isEqualTo("toolu_1");
    assertThat(ask.get("done").asBoolean()).isFalse();
    JsonNode asked = stored("question:q1");
    assertThat(asked.toString()).as("a question's choices and what they mean are masked too").doesNotContain(LEAKED);
    assertThat(asked.get("choices")).hasSize(2);
    assertThat(asked.at("/descriptions/0").asString()).startsWith("Sends ");
    assertThat(asked.at("/descriptions/1").asString()).isEmpty();
  }

  @Test
  void historicalSubagentOutcomesUpdateOnlyMissingOrUnfinishedAgentRowsOfThisGeneration() {
    writer.write(new RunItem.ToolCall("child", RunItem.ToolKind.AGENT, "Original title", RunItem.ToolStatus.IN_PROGRESS,
        null, null, "Partial result"));
    writer.write(new RunItem.ToolCall("other-tool", RunItem.ToolKind.READ, "Read a file", RunItem.ToolStatus.IN_PROGRESS,
        null, null, null));
    writer.write(new RunItem.UserText("user-row", "Continue."));
    writer.flush();
    long originalPosition = rows.get(new DevelopmentRunItemEntity.Key("dr_1", "child")).getPosition();
    ItemWriter resumed = new ItemWriter("dr_1", writer.seq(), repository, mock(PlatformTransactionManager.class),
        Masker.standard(), Clock.systemUTC());
    for (String id : List.of("child", "other-tool", "user-row", "missing")) {
      resumed.restoreSubagentOutcome(outcome(id));
    }
    assertThat(resumed.flush()).isTrue();
    assertThat(rows).hasSize(4);
    assertThat(rows.get(new DevelopmentRunItemEntity.Key("dr_1", "child")).getPosition()).isEqualTo(originalPosition);
    assertThat(stored("child").path("title").asString()).isEqualTo("Original title");
    assertThat(stored("child").path("output").asString()).isEqualTo("Partial result");
    assertThat(stored("child").path("status").asString()).isEqualTo("completed");
    assertThat(stored("other-tool").path("status").asString()).isEqualTo("in_progress");
    assertThat(stored("user-row").path("text").asString()).isEqualTo("Continue.");
    assertThat(stored("missing").path("title").asString()).isEqualTo("Recovered title");
    resumed.restoreSubagentOutcome(outcome("child"));
    assertThat(resumed.flush()).isFalse();
    ItemWriter next = new ItemWriter("dr_1", resumed.seq(), repository, mock(PlatformTransactionManager.class),
        Masker.standard(), Clock.systemUTC());
    next.restoreSubagentOutcome(outcome("missing"));
    assertThat(next.flush()).isFalse();
    ItemWriter switched = new ItemWriter("dr_1", resumed.seq(), repository, mock(PlatformTransactionManager.class),
        Masker.standard(), Clock.systemUTC(), 1);
    switched.restoreSubagentOutcome(outcome("child"));
    assertThat(switched.flush()).isTrue();
    assertThat(stored(switched.agentId("child")).path("title").asString()).isEqualTo("Recovered title");
  }

  private static RunItem.ToolCall outcome(String id) {
    return new RunItem.ToolCall(id, RunItem.ToolKind.AGENT, "Recovered title", RunItem.ToolStatus.COMPLETED,
        null, null, null);
  }

  @Test
  void stoppingTheRunFinishesOnlyItsUnfinishedSubagentCalls() {
    writer.write(new RunItem.ToolCall("working", RunItem.ToolKind.AGENT, "Review the plan",
        RunItem.ToolStatus.IN_PROGRESS, null, null, "Partial result"));
    writer.write(new RunItem.ToolCall("pending", RunItem.ToolKind.AGENT, "Check the tests",
        RunItem.ToolStatus.PENDING, null, null, null));
    writer.write(outcome("finished"));
    writer.write(new RunItem.ToolCall("read", RunItem.ToolKind.READ, "Read the plan",
        RunItem.ToolStatus.IN_PROGRESS, null, null, null));
    writer.flush();
    writer.stopSubagents();
    assertThat(writer.flush()).isTrue();
    for (String id : List.of("working", "pending")) {
      assertThat(stored(id).path("status").asString()).isEqualTo("stopped");
      assertThat(stored(id).path("done").asBoolean()).isTrue();
    }
    assertThat(stored("working").path("output").asString()).isEqualTo("Partial result");
    assertThat(stored("finished").path("status").asString()).isEqualTo("completed");
    assertThat(stored("read").path("status").asString()).isEqualTo("in_progress");
    writer.stopSubagents();
    assertThat(writer.flush()).isFalse();
  }

  @Test
  void aSubagentsCallsKeepItsStoredIdAsTheirParentAndAStoppedSubagentIsDone() {
    writer.write(new RunItem.ToolCall("toolu_2", RunItem.ToolKind.AGENT, "Find the tests",
        RunItem.ToolStatus.IN_PROGRESS, null, null, null));
    writer.write(new RunItem.ToolCall("toolu_3", RunItem.ToolKind.READ, "Read", RunItem.ToolStatus.COMPLETED, null,
        java.util.List.of("a.ts"), null, "toolu_2"));
    writer.write(new RunItem.ToolCall("toolu_4", RunItem.ToolKind.READ, "Read", RunItem.ToolStatus.COMPLETED, null,
        null, null, "../x"));
    writer.write(new RunItem.ToolCall("toolu_2", null, null, RunItem.ToolStatus.STOPPED, null, null, "Stopped"));
    writer.flush();

    assertThat(stored("toolu_3").get("parent").asString()).isEqualTo("toolu_2");
    assertThat(stored("toolu_4").get("parent").asString()).isEqualTo(ItemWriter.storedId("../x"));
    assertThat(stored("toolu_2").has("parent")).isFalse();
    JsonNode agent = stored("toolu_2");
    assertThat(agent.get("kind").asString()).isEqualTo("agent");
    assertThat(agent.get("title").asString()).isEqualTo("Find the tests");
    assertThat(agent.get("status").asString()).isEqualTo("stopped");
    assertThat(agent.get("done").asBoolean()).isTrue();
  }

  @Test
  void headersDescriptionsRequestedChangesAndThePersonsNoteAreMaskedToo() {
    var question = JsonNodeFactory.instance.objectNode().put("text", "Which key?").put("header", "Key " + LEAKED);
    question.putArray("descriptions").add("The token " + LEAKED).add("");
    writer.put("question:toolu_3:q0", "question", question, false);
    writer.put("perm:toolu_4", "permission", JsonNodeFactory.instance.objectNode().put("state", "denied")
        .put("detail", "+token = " + LEAKED).put("message", "Don't print " + LEAKED), true);
    writer.flush();

    JsonNode asked = stored("question:toolu_3:q0");
    assertThat(asked.toString()).doesNotContain(LEAKED);
    assertThat(asked.get("descriptions")).hasSize(2);
    assertThat(stored("perm:toolu_4").toString()).doesNotContain(LEAKED).contains("Don't print");
  }

  @Test
  void anIdThatIsntPlainIsStoredAsAHashAndAReusedIdOfAnotherKindIsAnItemOfItsOwn() {
    assertThat(ItemWriter.storedId("toolu_01AbC:2")).isEqualTo("toolu_01AbC:2");
    assertThat(ItemWriter.storedId("../../etc/passwd")).matches("h[0-9a-f]{24}");
    assertThat(ItemWriter.storedId(null)).matches("h[0-9a-f]{24}");

    writer.write(new RunItem.AgentText("same", "text ", true));
    writer.notice("same", RunItem.Notice.Level.INFO, "a notice");
    writer.flush();

    assertThat(stored("same").get("type").asString()).isEqualTo("text");
    assertThat(rows.values()).extracting(DevelopmentRunItemEntity::getKind).containsExactlyInAnyOrder("text",
        "notice");
  }
}
