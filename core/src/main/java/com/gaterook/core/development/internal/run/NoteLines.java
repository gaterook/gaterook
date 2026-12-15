package com.gaterook.core.development.internal.run;

import java.util.List;
import java.util.regex.Pattern;

/**
 * A note of several lines as GateRook keeps it, whoever wrote it: its lines and their indentation, without invisible
 * characters, other control characters, lone surrogates, trailing spaces or blank lines at either end. A project's
 * delivery workflows and a repository's workflow notes are kept this way.
 */
public final class NoteLines {

  /** The line breaks a note may arrive with; it keeps each as a line feed. */
  private static final Pattern LINE_BREAK = Pattern.compile("\\r\\n?|[\\u0085\\u2028\\u2029]");
  /** Control characters other than a line feed and a tab: a note keeps its lines and their indentation. */
  private static final Pattern CONTROL = Pattern.compile("[\\p{Cc}&&[^\\n\\t]]");

  private NoteLines() {}

  /** {@code text} as it is kept; {@code null} for {@code null} and when nothing is left. */
  public static String kept(String text) {
    if (text == null) {
      return null;
    }
    String plain = CONTROL.matcher(InvisibleText.strip(LINE_BREAK.matcher(text).replaceAll("\n"))).replaceAll("");
    // A lone surrogate isn't a character: kept, it would change on its way into the database and a row's MAC with it.
    plain = plain.codePoints().filter(c -> Character.getType(c) != Character.SURROGATE)
        .collect(StringBuilder::new, StringBuilder::appendCodePoint, StringBuilder::append).toString();
    List<String> lines = plain.lines().map(String::stripTrailing).toList();
    int start = 0;
    int end = lines.size();
    while (start < end && lines.get(start).isEmpty()) {
      start++;
    }
    while (end > start && lines.get(end - 1).isEmpty()) {
      end--;
    }
    String kept = String.join("\n", lines.subList(start, end));
    return kept.isEmpty() ? null : kept;
  }
}
