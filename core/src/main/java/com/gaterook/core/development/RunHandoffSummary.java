package com.gaterook.core.development;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.function.UnaryOperator;
import tools.jackson.databind.JsonNode;

/** A bounded, extractive handover from conversation items supplied in their original order. */
final class RunHandoffSummary {

  static final List<String> KINDS = ConversationSummaryInput.KINDS;

  private final UnaryOperator<String> mask;
  private final Excerpts requests = new Excerpts();
  private final Excerpts reports = new Excerpts();
  private final Deque<String> answered = new ArrayDeque<>();
  private final Deque<String> unanswered = new ArrayDeque<>();
  private String goal = "";
  private List<String> plan = List.of();

  RunHandoffSummary(UnaryOperator<String> mask) {
    this.mask = mask;
  }

  void accept(String kind, String payload) {
    JsonNode item = ConversationSummaryInput.parse(kind, payload);
    if (item == null) return;
    switch (kind) {
      case "user" -> {
        String request = ConversationSummaryInput.request(item);
        String text = excerpt(request, goal.isEmpty() ? 420 : 260);
        if (goal.isEmpty()) goal = text;
        else requests.add(text);
      }
      case "text" -> reports.add(excerpt(item.path("text").asString(""), 300));
      case "plan" -> readPlan(item.path("steps"));
      case "question" -> {
        String question = excerpt(item.path("text").asString(""), 165);
        if (question.isEmpty()) return;
        String state = item.path("state").asString("");
        if ("answered".equals(state)) {
          String answer = excerpt(item.path("answer").asString(""), 165);
          if (!answer.isEmpty()) remember(answered, question + "\n> User answered: " + answer);
        } else if ("waiting".equals(state) || "ended".equals(state)) {
          remember(unanswered, question);
        }
      }
      default -> throw new AssertionError(kind);
    }
  }

  private void readPlan(JsonNode steps) {
    if (!steps.isArray()) return;
    List<String> selected = new ArrayList<>();
    String completed = "";
    String current = "";
    List<String> pending = new ArrayList<>();
    for (JsonNode step : steps) {
      String status = step.path("status").asString("");
      String task = step.path("text").asString("");
      switch (status) {
        case "completed" -> completed = task;
        case "in_progress" -> { if (current.isEmpty()) current = task; }
        case "pending" -> { if (pending.size() < 2) pending.add(task); }
        default -> { }
      }
    }
    planStep(selected, "Last completed", completed);
    planStep(selected, "In progress", current);
    for (String task : pending) planStep(selected, "Pending", task);
    plan = List.copyOf(selected);
  }

  private void planStep(List<String> into, String state, String task) {
    String text = excerpt(task, 150);
    if (!text.isEmpty()) into.add(state + ": " + text);
  }

  private String excerpt(String raw, int limit) {
    String text = ConversationSummaryInput.prose(raw, mask);
    int count = text.codePointCount(0, text.length());
    if (count <= limit) return text;
    int head = limit * 2 / 3;
    return text.substring(0, text.offsetByCodePoints(0, head)).stripTrailing() + " … "
        + text.substring(text.offsetByCodePoints(text.length(), -(limit - head - 3))).stripLeading();
  }

  String text() {
    StringBuilder out = new StringBuilder();
    if (!goal.isEmpty()) section(out, "Original user request", List.of(goal));
    section(out, "Later user requests and decisions", requests.selected());
    section(out, "Earlier agent reports", reports.selected());
    section(out, "Latest agent-reported plan", plan);
    section(out, "Agent questions answered by the user", answered);
    section(out, "Agent questions with no recorded answer", unanswered);
    return out.toString().stripTrailing();
  }

  private static void section(StringBuilder out, String title, Iterable<String> lines) {
    if (!lines.iterator().hasNext()) return;
    if (!out.isEmpty()) out.append('\n');
    out.append(title).append('\n');
    for (String line : lines) out.append("> ").append(line).append('\n');
  }

  private static void remember(Deque<String> recent, String text) {
    if (recent.size() == 2) recent.removeFirst();
    recent.addLast(text);
  }

  /** Keep the two latest entries, plus evenly spaced samples of the older ones. Memory is independent of run length. */
  private static final class Excerpts {
    private final Deque<String> recent = new ArrayDeque<>();
    private final List<String> earlier = new ArrayList<>();
    private long olderCount;
    private long stride = 1;

    void add(String text) {
      if (text.isEmpty() || text.equals(recent.peekLast())) return;
      if (recent.size() == 2) {
        String older = recent.removeFirst();
        if (olderCount % stride == 0) {
          if (earlier.size() == 4) {
            earlier.remove(3);
            earlier.remove(1);
            stride *= 2;
          }
          earlier.add(older);
        }
        olderCount++;
      }
      recent.addLast(text);
    }

    Iterable<String> selected() {
      var selected = new LinkedHashSet<>(earlier);
      selected.addAll(recent);
      return selected;
    }
  }
}
