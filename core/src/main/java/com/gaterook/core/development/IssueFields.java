package com.gaterook.core.development;

import java.util.List;
import java.util.Set;

/**
 * What a person may change in one issue, as its tracker's edit screen offers it, with the values the issue has now.
 * The core reads the issue again before every change and refuses one whose field changed in between.
 *
 * @param key    the issue's key, as the tracker has it now
 * @param fields the summary, the header fields and the description first, then the rest in the tracker's order
 */
public record IssueFields(String key, List<Field> fields) {

  /** How a field is edited; see {@link Field#kind()}. */
  public static final Set<String> KINDS = Set.of("text", "markup", "number", "date", "datetime", "select", "multi",
      "labels", "user", "users", "sprint", "readonly");

  /** One choice: an option, a person or a label (whose id is the label itself). */
  public record Option(String id, String name) {}

  /**
   * One field.
   *
   * @param kind      {@code text} (one line), {@code markup} (the tracker's own formatted text), {@code number},
   *                  {@code date} ({@code 2026-12-10}), {@code datetime} (an ISO instant), {@code select} and
   *                  {@code sprint} (one of {@code options}, or none), {@code multi} (some of {@code options}),
   *                  {@code labels} (words without spaces), {@code user} and {@code users} (people the tracker finds),
   *                  or {@code readonly} (shown here, changed only in the tracker)
   * @param text      the value of a text, markup, number, date, datetime or read-only field; {@code null} when empty
   * @param values    the chosen options, people or labels
   * @param options   what a select, multi or sprint field may be set to; empty for the other kinds
   * @param maxLength the longest text the field takes, or {@code null}
   */
  public record Field(String id, String name, String kind, boolean required, String text, List<Option> values,
      List<Option> options, Integer maxLength) {
    public Field {
      values = values == null ? List.of() : List.copyOf(values);
      options = options == null ? List.of() : List.copyOf(options);
    }

    /** Whether the value is a text (text, markup, number, date, datetime) rather than a list of choices. */
    public boolean textual() {
      return switch (kind) {
        case "text", "markup", "number", "date", "datetime", "readonly" -> true;
        default -> false;
      };
    }

    /** Whether at most one choice can be made (select, sprint, user). */
    public boolean single() {
      return switch (kind) {
        case "select", "sprint", "user" -> true;
        default -> false;
      };
    }
  }

  public IssueFields {
    fields = List.copyOf(fields);
  }
}
