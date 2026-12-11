package com.gaterook.core.development;

import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.function.UnaryOperator;
import tools.jackson.databind.JsonNode;

/**
 * What the current agent of a run may read again of its conversation ({@code read_conversation} on the task server):
 * the dialogue GateRook signed for that agent generation, which is the person's messages, the agent's finished
 * replies, its plans and its questions with their answers. Pages go from the newest back, each in conversation order.
 * Every text is masked again with the secrets GateRook knows now, and a search matches the masked text only. A page
 * holds a bounded number of entries and characters, and one call reads a bounded number of items, so a long search
 * goes on with {@code earlier}.
 */
public final class RunConversation {

  public static final int MAX_QUERY = 200;
  static final List<String> KINDS = ConversationSummaryInput.KINDS;
  static final int MAX_ENTRIES = 40;
  static final int MAX_PAGE_CHARS = 32_000;
  static final int MAX_ENTRY_CHARS = 16_000;
  static final int MAX_SCANNED = 2_000;
  private static final int BATCH = 64;

  /**
   * One entry: {@code role} is {@code person}, {@code agent}, {@code plan} or {@code question}; {@code answer} is the
   * person's answer to a question, {@code attachments} the names of the files that came with a message of the person's,
   * and {@code truncated} says that the text was cut at {@value #MAX_ENTRY_CHARS} characters.
   */
  public record Entry(long position, String role, Instant at, String text, String answer, List<String> attachments,
      boolean truncated) {

    public Entry {
      attachments = List.copyOf(attachments);
    }
  }

  /**
   * Entries in conversation order. Pass {@code earlier} as {@code before} for the entries before them; it is
   * {@code null} once the page reaches the start of what the agent may read. That page also has {@code summary},
   * GateRook's saved summary of the conversation for this agent when there is one, such as the one approved when the
   * person switched to it.
   */
  public record Page(List<Entry> entries, Long earlier, String summary) {

    public Page {
      entries = List.copyOf(entries);
    }
  }

  /** At most {@code limit} items before {@code position}, newest first. */
  @FunctionalInterface
  interface Source {
    List<DevelopmentRunItemEntity> before(long position, int limit);
  }

  private RunConversation() {}

  /** The newest page before {@code before}, or before the end without it; with {@code query}, the entries that match. */
  static Page read(Source source, String query, Long before, String summary, UnaryOperator<String> mask) {
    String term = query == null || query.isBlank() ? null : query.strip().toLowerCase(Locale.ROOT);
    List<Entry> newest = new ArrayList<>();
    // Everything from here up to before is in the page or doesn't belong in it.
    long handled = before == null ? Long.MAX_VALUE : before;
    int chars = 0;
    int scanned = 0;
    while (true) {
      List<DevelopmentRunItemEntity> batch = source.before(handled, BATCH);
      if (batch.isEmpty()) {
        String saved = summary == null || summary.isBlank() ? null : mask.apply(summary);
        return page(newest, null, saved != null && (term == null || lower(saved).contains(term)) ? saved : null);
      }
      for (DevelopmentRunItemEntity item : batch) {
        if (scanned == MAX_SCANNED) {
          return page(newest, handled, null);
        }
        scanned++;
        Entry entry = entry(item, mask);
        if (entry == null || (term != null && !matches(entry, term))) {
          handled = item.getPosition();
          continue;
        }
        entry = shortened(entry);
        int size = size(entry);
        if (newest.size() == MAX_ENTRIES || (!newest.isEmpty() && chars + size > MAX_PAGE_CHARS)) {
          return page(newest, handled, null);
        }
        newest.add(entry);
        chars += size;
        handled = item.getPosition();
      }
    }
  }

  private static Page page(List<Entry> newest, Long earlier, String summary) {
    return new Page(newest.reversed(), earlier, summary);
  }

  /** The entry an item shows, masked, or {@code null} for an item with nothing to show. */
  private static Entry entry(DevelopmentRunItemEntity item, UnaryOperator<String> mask) {
    JsonNode payload = ConversationSummaryInput.parse(item.getKind(), item.getPayload());
    if (payload == null) {
      return null;
    }
    String role;
    String text;
    String answer = null;
    List<String> attachments = List.of();
    switch (item.getKind()) {
      case "user" -> {
        role = "person";
        text = ConversationSummaryInput.request(payload);
        attachments = payload.path("attachments").valueStream().map(a -> a.path("name").asString(""))
            .filter(name -> !name.isBlank()).map(mask).toList();
      }
      case "text" -> {
        if (!item.isDone()) {
          return null;
        }
        role = "agent";
        text = payload.path("text").asString("");
      }
      case "plan" -> {
        role = "plan";
        StringBuilder steps = new StringBuilder();
        for (JsonNode step : payload.path("steps")) {
          String task = step.path("text").asString("");
          if (!task.isBlank()) {
            steps.append('[').append(step.path("status").asString("pending")).append("] ").append(task).append('\n');
          }
        }
        text = steps.toString();
      }
      case "question" -> {
        role = "question";
        text = payload.path("text").asString("");
        if ("answered".equals(payload.path("state").asString(""))) {
          answer = mask.apply(payload.path("answer").asString(""));
        }
      }
      default -> {
        return null;
      }
    }
    text = mask.apply(text).strip();
    if (text.isEmpty() && attachments.isEmpty()) {
      return null;
    }
    return new Entry(item.getPosition(), role, item.getAt(), text, answer, attachments, false);
  }

  private static boolean matches(Entry entry, String term) {
    return lower(entry.text()).contains(term) || (entry.answer() != null && lower(entry.answer()).contains(term))
        || entry.attachments().stream().anyMatch(name -> lower(name).contains(term));
  }

  private static Entry shortened(Entry entry) {
    String text = cut(entry.text());
    String answer = entry.answer() == null ? null : cut(entry.answer());
    boolean truncated = !text.equals(entry.text()) || (answer != null && !answer.equals(entry.answer()));
    return truncated ? new Entry(entry.position(), entry.role(), entry.at(), text, answer, entry.attachments(), true)
        : entry;
  }

  private static String cut(String text) {
    if (text.length() <= MAX_ENTRY_CHARS) {
      return text;
    }
    int end = MAX_ENTRY_CHARS;
    if (Character.isHighSurrogate(text.charAt(end - 1))) {
      end--;
    }
    return text.substring(0, end) + "…";
  }

  private static int size(Entry entry) {
    return entry.text().length() + (entry.answer() == null ? 0 : entry.answer().length())
        + entry.attachments().stream().mapToInt(String::length).sum();
  }

  private static String lower(String text) {
    return text.toLowerCase(Locale.ROOT);
  }
}
