package com.gaterook.core.development;

import com.gaterook.core.development.internal.tracker.IssueTracker.FieldValue;
import com.gaterook.core.platform.ProblemException;
import java.math.BigDecimal;
import java.time.DateTimeException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;

/**
 * A value the renderer sent for one field of an issue, read against what the tracker says of that field: its kind,
 * whether it needs a value, its options and its longest text. What reaches a tracker is built from the result, never
 * from the renderer's own JSON.
 */
final class IssueFieldValues {

  private static final Pattern USER = Pattern.compile("[A-Za-z0-9:@._-]{1,128}");
  private static final Pattern LABEL = Pattern.compile("[^\\s]{1,255}");
  private static final int MAX_CHOICES = 100;
  private static final int MAX_ID = 255;
  /** The longest text read back for a field that names none, as Jira's text areas take. */
  private static final int MAX_TEXT = 32_767;
  private static final BigDecimal MAX_NUMBER = new BigDecimal("1e15");

  private IssueFieldValues() {}

  /** The value the field has now, as the tracker said. */
  static FieldValue current(IssueFields.Field field) {
    return field.textual() ? new FieldValue(field.text(), List.of())
        : new FieldValue(null, field.values().stream().map(IssueFields.Option::id).toList());
  }

  /** {@code node} as the value the renderer saw: only its shape is checked, so it can be compared. */
  static FieldValue seen(IssueFields.Field field, JsonNode node) {
    return shape(field, node, "/from");
  }

  /**
   * {@code node} as the value to set: a text, or {@code null} to empty a textual field; a list of ids for the others.
   * Text is cleaned and checked (one line, a number, a date, the length), choices must be among the field's options
   * or look like a person or a label, and a field that needs a value gets one.
   */
  static FieldValue wanted(IssueFields.Field field, JsonNode node) {
    FieldValue raw = shape(field, node, "/to");
    if (field.textual()) {
      return text(field, raw.text());
    }
    List<String> ids = raw.ids();
    if (field.single() && ids.size() > 1) {
      throw problem("Choose one value for " + field.name() + ".");
    }
    if (ids.isEmpty() && field.required()) {
      throw problem(field.name() + " needs a value.");
    }
    switch (field.kind()) {
      case "select", "multi", "sprint" -> {
        Set<String> allowed = new HashSet<>();
        field.options().forEach(o -> allowed.add(o.id()));
        // A value the field has may stay, though the tracker no longer offers it (an archived version).
        field.values().forEach(v -> allowed.add(v.id()));
        if (!allowed.containsAll(ids)) {
          throw problem("Choose " + field.name() + " from the list again: it has changed.");
        }
      }
      case "labels" -> {
        if (ids.stream().anyMatch(l -> !LABEL.matcher(l).matches())) {
          throw problem("Labels are single words of at most 255 characters, without spaces.");
        }
      }
      case "user", "users" -> {
        if (ids.stream().anyMatch(u -> !USER.matcher(u).matches())) {
          throw problem("Choose people for " + field.name() + " from the list.");
        }
      }
      default -> throw problem(field.name() + " can't be changed here.");
    }
    return new FieldValue(null, ids);
  }

  /** A text for {@code field}, cleaned and checked as {@link #wanted} does; also after the masker changed it. */
  static FieldValue text(IssueFields.Field field, String raw) {
    String value = raw == null ? "" : raw;
    switch (field.kind()) {
      case "text" -> value = value.replaceAll("\\p{Cntrl}+", " ").strip();
      case "markup" -> {
        value = value.replace("\r\n", "\n").replace('\r', '\n');
        if (value.chars().anyMatch(c -> c < 0x20 && c != '\n' && c != '\t')) {
          throw problem(field.name() + " has characters that can't be saved.");
        }
        if (value.isBlank()) {
          value = "";
        }
      }
      case "number" -> {
        value = value.strip();
        if (!value.isEmpty()) {
          value = number(field, value);
        }
      }
      case "date" -> {
        value = value.strip();
        if (!value.isEmpty()) {
          value = date(field, value);
        }
      }
      case "datetime" -> {
        value = value.strip();
        if (!value.isEmpty()) {
          value = instant(value).map(Instant::toString).orElseThrow(() -> problem(field.name()
              + " needs a date and a time."));
        }
      }
      default -> throw problem(field.name() + " can't be changed here.");
    }
    if (value.isEmpty()) {
      if (field.required()) {
        throw problem(field.name() + " needs a value.");
      }
      return new FieldValue(null, List.of());
    }
    int max = field.maxLength() == null ? MAX_TEXT : field.maxLength();
    if (value.length() > max) {
      throw problem(field.name() + " can be at most " + String.format("%,d", max) + " characters.");
    }
    return new FieldValue(value, List.of());
  }

  /** Whether two values of {@code field} are the same: line ends, spellings of a number or an instant, and the order of choices don't count. */
  static boolean same(IssueFields.Field field, FieldValue a, FieldValue b) {
    if (field.textual()) {
      return Objects.equals(normal(field, a.text()), normal(field, b.text()));
    }
    return Set.copyOf(a.ids()).equals(Set.copyOf(b.ids()));
  }

  private static FieldValue shape(IssueFields.Field field, JsonNode node, String pointer) {
    if (node == null) {
      throw ProblemException.unprocessable("Field value", "Send the value as text, null or a list.", pointer);
    }
    if (field.textual()) {
      if (node.isNull()) {
        return new FieldValue(null, List.of());
      }
      if (!node.isString() || node.asString().length() > 4 * MAX_TEXT) {
        throw ProblemException.unprocessable("Field value", field.name() + " takes text or null.", pointer);
      }
      return new FieldValue(node.asString(), List.of());
    }
    if (node.isNull()) {
      return new FieldValue(null, List.of());
    }
    if (!node.isArray() || node.size() > MAX_CHOICES) {
      throw ProblemException.unprocessable("Field value", field.name() + " takes a list of at most " + MAX_CHOICES
          + " choices.", pointer);
    }
    List<String> ids = new ArrayList<>();
    for (JsonNode one : node) {
      if (!one.isString() || one.asString().isEmpty() || one.asString().length() > MAX_ID) {
        throw ProblemException.unprocessable("Field value", field.name() + " takes the ids of its choices.", pointer);
      }
      if (!ids.contains(one.asString())) {
        ids.add(one.asString());
      }
    }
    return new FieldValue(null, ids);
  }

  private static String normal(IssueFields.Field field, String text) {
    if (text == null || text.isEmpty()) {
      return "";
    }
    return switch (field.kind()) {
      case "markup" -> text.replace("\r\n", "\n").replace('\r', '\n');
      case "number" -> {
        try {
          yield new BigDecimal(text.strip()).stripTrailingZeros().toPlainString();
        } catch (NumberFormatException e) {
          yield text;
        }
      }
      case "datetime" -> instant(text).map(Instant::toString).orElse(text);
      default -> text;
    };
  }

  private static String number(IssueFields.Field field, String text) {
    BigDecimal n;
    try {
      n = new BigDecimal(text);
    } catch (NumberFormatException e) {
      throw problem(field.name() + " needs a number.");
    }
    if (n.abs().compareTo(MAX_NUMBER) >= 0 || n.stripTrailingZeros().scale() > 10) {
      throw problem(field.name() + " needs a smaller number.");
    }
    return n.stripTrailingZeros().toPlainString();
  }

  private static String date(IssueFields.Field field, String text) {
    try {
      LocalDate day = LocalDate.parse(text);
      if (day.getYear() < 1900 || day.getYear() > 9999) {
        throw problem(field.name() + " needs a date between the years 1900 and 9999.");
      }
      return day.toString();
    } catch (DateTimeException e) {
      throw problem(field.name() + " needs a date like 2026-12-31.");
    }
  }

  private static java.util.Optional<Instant> instant(String text) {
    try {
      return java.util.Optional.of(OffsetDateTime.parse(text).toInstant());
    } catch (DateTimeException e) {
      try {
        return java.util.Optional.of(Instant.parse(text));
      } catch (DateTimeException again) {
        return java.util.Optional.empty();
      }
    }
  }

  private static ProblemException problem(String detail) {
    return ProblemException.unprocessable("Field value", detail, "/to");
  }
}
