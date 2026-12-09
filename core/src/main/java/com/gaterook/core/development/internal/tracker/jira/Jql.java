package com.gaterook.core.development.internal.tracker.jira;

import com.gaterook.core.development.IssueSort;
import java.util.Locale;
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

  static final String MINE = "assignee = currentUser() AND resolution = Unresolved";
  static final String UNASSIGNED = "assignee is EMPTY AND resolution = Unresolved";
  static final String DONE = "statusCategory = Done";
  static final String MINE_DONE = "assignee = currentUser() AND " + DONE;

  static String matching(String text) {
    if (text == null || text.isBlank()) return "";
    String escaped = escapeText(text);
    String upper = text.strip().toUpperCase(java.util.Locale.ROOT);
    if (KEY.matcher(upper).matches()) {
      return "(key = \"" + upper + "\" OR text ~ \"" + escaped + "\")";
    }
    return "text ~ \"" + escaped + "\"";
  }

  static String and(String left, String right) {
    if (left.isEmpty()) return right;
    return right.isEmpty() ? left : left + " AND " + right;
  }

  /** Keep an explicit ORDER BY separate when intersecting a saved query with the active-sprint filter. */
  record Filter(String predicate, String order) {
    static Filter custom(String jql) {
      char quote = 0;
      for (int i = 0; i < jql.length(); i++) {
        char c = jql.charAt(i);
        if (c == '\\') {
          i++;
        } else if (quote != 0) {
          if (c == quote) quote = 0;
        } else if (c == '\'' || c == '"') {
          quote = c;
        } else if ((i == 0 || !Character.isLetterOrDigit(jql.charAt(i - 1)))
            && ORDER_BY.matcher(jql).region(i, jql.length()).lookingAt()) {
          return new Filter(wrap(jql.substring(0, i)), jql.substring(i));
        }
      }
      return new Filter(wrap(jql), "");
    }

    private static String wrap(String predicate) {
      return predicate.isBlank() ? "" : "(" + predicate.strip() + ")";
    }
  }

  private static final Pattern ORDER_BY = Pattern.compile("(?i)order\\s+by\\b");

  static String ordered(String filter, IssueSort sort) {
    return (filter.isEmpty() ? "" : filter + " ") + "ORDER BY " + sort.field() + " "
        + sort.direction().toUpperCase(Locale.ROOT);
  }
}
