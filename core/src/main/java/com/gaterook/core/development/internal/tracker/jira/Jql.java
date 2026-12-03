package com.gaterook.core.development.internal.tracker.jira;

import java.util.regex.Pattern;

/**
 * JQL for what a person types. Free text goes inside one quoted string of a {@code text ~} clause, so a quote or a
 * backslash must never end the string, and the characters of Lucene's query syntax are escaped so that the text is
 * searched for, not interpreted ({@code *}, {@code ~}, {@code :}, a bare {@code OR}).
 */
final class Jql {

  /** An issue key: project key, hyphen, number. */
  static final Pattern KEY = Pattern.compile("[A-Z][A-Z0-9_]{1,49}-[1-9][0-9]{0,9}");
  static final Pattern PROJECT = Pattern.compile("[A-Z][A-Z0-9_]{1,49}");

  private static final int MAX_TEXT = 200;
  private static final String LUCENE_SPECIAL = "+-&|!(){}[]^~*?:/";

  private Jql() {}

  /** The text as the inside of a JQL string: no control characters, {@code "} and {@code \} escaped for JQL, Lucene's specials escaped for the search. */
  static String escapeText(String text) {
    String cut = text.strip();
    if (cut.codePointCount(0, cut.length()) > MAX_TEXT) {
      cut = cut.substring(0, cut.offsetByCodePoints(0, MAX_TEXT));
    }
    StringBuilder out = new StringBuilder(cut.length() + 8);
    cut.codePoints().forEach(c -> {
      if (c < 0x20 || c == 0x7f) {
        out.append(' ');
      } else if (c == '"') {
        out.append("\\\"");
      } else if (c == '\\') {
        // JQL reads \\ as one backslash and the text search then needs it escaped itself.
        out.append("\\\\\\\\");
      } else if (c < 0x80 && LUCENE_SPECIAL.indexOf(c) >= 0) {
        out.append("\\\\").append((char) c);
      } else {
        out.appendCodePoint(c);
      }
    });
    return out.toString();
  }

  /** Open issues assigned to the account. */
  static String mine() {
    return "assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC";
  }

  /** Issues whose text matches, or whose key is the text; every issue, newest change first, for blank text. */
  static String search(String text) {
    if (text == null || text.isBlank()) {
      return "ORDER BY updated DESC";
    }
    return matching(text) + " ORDER BY updated DESC";
  }

  /** Open issues nobody is assigned to, matching the text when there is one, newest change first. */
  static String unassigned(String text) {
    String open = "assignee is EMPTY AND resolution = Unresolved";
    return text == null || text.isBlank() ? open + " ORDER BY updated DESC" : open + " AND " + search(text);
  }

  private static String matching(String text) {
    String escaped = escapeText(text);
    String upper = text.strip().toUpperCase(java.util.Locale.ROOT);
    if (KEY.matcher(upper).matches()) {
      return "(key = \"" + upper + "\" OR text ~ \"" + escaped + "\")";
    }
    return "text ~ \"" + escaped + "\"";
  }
}
