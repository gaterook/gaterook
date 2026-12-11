package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.function.UnaryOperator;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** What an agent reads again of its run's conversation with read_conversation. */
class RunConversationTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final Instant AT = Instant.parse("2026-12-10T05:41:55Z");
  private static final String SECRET = "ghp_" + "Zq81LmN0pR4sT7uV2wX5yA9bC3dE6fG1hJ4k";
  private static final UnaryOperator<String> MASK = text -> text.replace(SECRET, "‹masked›");

  private final List<DevelopmentRunItemEntity> stored = new ArrayList<>();

  private void item(long position, String kind, ObjectNode payload, boolean done) {
    payload.put("type", kind).put("done", done);
    stored.add(new DevelopmentRunItemEntity("dr_1", kind + "-" + position, position, kind,
        JSON.writeValueAsString(payload), done, AT.plusSeconds(position)));
  }

  private void say(long position, String kind, String text) {
    item(position, kind, JSON.createObjectNode().put("text", text), true);
  }

  /** Newest first before a position, at most {@code limit}, as RunRows answers. */
  private List<DevelopmentRunItemEntity> before(long position, int limit) {
    return stored.stream().filter(i -> i.getPosition() < position)
        .sorted(Comparator.comparingLong(DevelopmentRunItemEntity::getPosition).reversed()).limit(limit).toList();
  }

  private RunConversation.Page read(String query, Long before, String summary) {
    return RunConversation.read(this::before, query, before, summary, MASK);
  }

  @Test
  void itShowsThePersonsMessagesTheFinishedRepliesPlansAndQuestionsInConversationOrder() {
    say(1, "user", "Round refunds up.");
    say(2, "text", "I'll check the rounding helper.");
    ObjectNode plan = JSON.createObjectNode();
    plan.putArray("steps").add(JSON.createObjectNode().put("text", "Read the helper").put("status", "completed"))
        .add(JSON.createObjectNode().put("text", "Fix it").put("status", "in_progress"));
    item(3, "plan", plan, false);
    item(4, "question", JSON.createObjectNode().put("text", "Which base?").put("state", "answered")
        .put("answer", "develop"), true);
    item(5, "question", JSON.createObjectNode().put("text", "Push now?").put("state", "ended"), true);
    item(6, "text", JSON.createObjectNode().put("text", "Still writi"), false);
    ObjectNode continued = JSON.createObjectNode().put("text", "Continue.");
    continued.putArray("attachments").add(JSON.createObjectNode().put("kind", "image").put("name", "Screenshot.png"));
    item(7, "user", continued, true);
    // A message of an older run that held the skill manuals with the request has nothing to show.
    say(8, "user", "Use the selected task skills for the applicable parts of this issue. Long manuals follow.");

    RunConversation.Page page = read(null, null, null);

    assertThat(page.entries()).extracting(RunConversation.Entry::position).containsExactly(1L, 2L, 3L, 4L, 5L, 7L);
    assertThat(page.entries()).extracting(RunConversation.Entry::role)
        .containsExactly("person", "agent", "plan", "question", "question", "person");
    assertThat(page.entries().get(2).text()).isEqualTo("[completed] Read the helper\n[in_progress] Fix it");
    assertThat(page.entries().get(3).answer()).isEqualTo("develop");
    assertThat(page.entries().get(4).answer()).isNull();
    assertThat(page.entries().get(5).attachments()).containsExactly("Screenshot.png");
    assertThat(page.entries().getFirst().at()).isEqualTo(AT.plusSeconds(1));
    assertThat(page.earlier()).isNull();
    assertThat(page.summary()).isNull();
  }

  @Test
  void pagesGoBackFromTheNewestAndTheOneThatReachesTheStartHasTheSavedSummary() {
    int count = RunConversation.MAX_ENTRIES + 5;
    for (int i = 1; i <= count; i++) say(i, i % 2 == 1 ? "user" : "text", "Message " + i);

    RunConversation.Page latest = read(null, null, "The person wants refunds rounded up.");
    assertThat(latest.entries()).hasSize(RunConversation.MAX_ENTRIES);
    assertThat(latest.entries().getLast().text()).isEqualTo("Message " + count);
    assertThat(latest.entries().getFirst().position()).isEqualTo(6);
    assertThat(latest.earlier()).isEqualTo(6);
    assertThat(latest.summary()).isNull();

    RunConversation.Page first = read(null, latest.earlier(), "The person wants refunds rounded up.");
    assertThat(first.entries()).extracting(RunConversation.Entry::text)
        .containsExactly("Message 1", "Message 2", "Message 3", "Message 4", "Message 5");
    assertThat(first.earlier()).isNull();
    assertThat(first.summary()).isEqualTo("The person wants refunds rounded up.");
  }

  @Test
  void aPageHoldsABoundedNumberOfCharactersAndALongEntryIsCut() {
    say(1, "user", "a".repeat(RunConversation.MAX_ENTRY_CHARS + 500));
    say(2, "text", "b".repeat(12_000));
    say(3, "text", "c".repeat(12_000));
    say(4, "text", "d".repeat(12_000));

    RunConversation.Page latest = read(null, null, null);
    assertThat(latest.entries()).extracting(RunConversation.Entry::position).containsExactly(3L, 4L);
    assertThat(latest.earlier()).isEqualTo(3);

    RunConversation.Page earlier = read(null, latest.earlier(), null);
    assertThat(earlier.entries()).extracting(RunConversation.Entry::position).containsExactly(1L, 2L);
    RunConversation.Entry cut = earlier.entries().getFirst();
    assertThat(cut.truncated()).isTrue();
    assertThat(cut.text()).hasSize(RunConversation.MAX_ENTRY_CHARS + 1).endsWith("a…");
    assertThat(earlier.entries().getLast().truncated()).isFalse();
    assertThat(earlier.earlier()).isNull();
  }

  @Test
  void aSearchMatchesTheMaskedTextOfMessagesAnswersAndAttachmentsWhateverTheCase() {
    say(1, "user", "Use the sandbox key " + SECRET + " for the demo.");
    say(2, "text", "The ROUNDING helper rounds down.");
    item(3, "question", JSON.createObjectNode().put("text", "Which base?").put("state", "answered")
        .put("answer", "Rounding goes in develop"), true);
    ObjectNode shot = JSON.createObjectNode().put("text", "Here.");
    shot.putArray("attachments").add(JSON.createObjectNode().put("kind", "image").put("name", "rounding.png"));
    item(4, "user", shot, true);
    say(5, "text", "Unrelated.");

    assertThat(read("rounding", null, null).entries()).extracting(RunConversation.Entry::position)
        .containsExactly(2L, 3L, 4L);
    // A secret can't be found by its value, in the messages or in the summary.
    assertThat(read(SECRET, null, null).entries()).isEmpty();
    assertThat(read("Zq81LmN0", null, "Summary with " + SECRET).summary()).isNull();
    RunConversation.Page masked = read("sandbox key", null, "Summary with " + SECRET);
    assertThat(masked.entries()).singleElement().satisfies(e ->
        assertThat(e.text()).isEqualTo("Use the sandbox key ‹masked› for the demo."));
    assertThat(masked.summary()).isNull();
    assertThat(read(null, null, "Summary with " + SECRET).summary()).isEqualTo("Summary with ‹masked›");
  }

  @Test
  void oneCallReadsABoundedNumberOfItemsAndTheSearchGoesOnFromWhereItStopped() {
    int last = RunConversation.MAX_SCANNED + 10;
    say(1, "user", "The refund rounding needle.");
    for (int i = 2; i <= last; i++) say(i, "text", "Other reply " + i);

    RunConversation.Page first = read("needle", null, null);
    assertThat(first.entries()).isEmpty();
    assertThat(first.earlier()).isEqualTo(last - RunConversation.MAX_SCANNED + 1);

    RunConversation.Page next = read("needle", first.earlier(), null);
    assertThat(next.entries()).singleElement().satisfies(e -> assertThat(e.position()).isEqualTo(1));
    assertThat(next.earlier()).isNull();
  }
}
