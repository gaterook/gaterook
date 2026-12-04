package com.gaterook.core.development;

import com.gaterook.core.development.internal.tracker.RunOptions;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The first message of a run, made from a connection's template ({@link RunSettings#template()}): each
 * {@code {placeholder}} the template names is filled from the issue and the run, a line that is only a placeholder with
 * nothing to fill is left out, and braces that name no placeholder stay as typed. The issue's own text is inserted as
 * it is, never read for placeholders. The caller masks the whole message after it is made.
 */
final class FirstMessage {

  private static final Pattern PLACEHOLDER = Pattern.compile("\\{([a-z][a-z ]{0,39})}");

  private FirstMessage() {}

  /** {@code template} with the placeholders in {@code values} filled. */
  static String compose(String template, Map<String, String> values) {
    List<String> lines = new ArrayList<>();
    for (String line : template.replace("\r\n", "\n").split("\n", -1)) {
      Matcher alone = PLACEHOLDER.matcher(line.strip());
      if (alone.matches() && values.containsKey(alone.group(1)) && values.get(alone.group(1)).isBlank()) {
        continue;
      }
      Matcher m = PLACEHOLDER.matcher(line);
      StringBuilder out = new StringBuilder();
      while (m.find()) {
        m.appendReplacement(out, Matcher.quoteReplacement(values.getOrDefault(m.group(1), m.group())));
      }
      m.appendTail(out);
      lines.add(out.toString());
    }
    return String.join("\n", lines).strip();
  }

  /**
   * What the placeholders say: the issue, the run's repository and branch, and each part of {@code context} under its
   * placeholder when agents get it, else nothing.
   */
  static Map<String, String> values(Issue issue, IssueContext context, RunSettings settings, String repository,
      String branch, int maxDescription) {
    String description = issue.description() == null ? "" : issue.description().strip();
    if (description.length() > maxDescription) {
      description = description.substring(0, maxDescription) + "…";
    }
    Map<String, String> values = new LinkedHashMap<>();
    values.put("key", issue.key());
    values.put("summary", issue.title());
    values.put("title", issue.title());
    values.put("description", description);
    values.put("url", issue.url() == null ? "" : issue.url());
    values.put("repository", repository == null ? "" : repository);
    values.put("branch", branch == null ? "" : branch);
    for (RunSettings.Part part : settings.parts()) {
      if (part.placeholder() != null) {
        values.put(part.placeholder(), part.on() ? part(part.id(), context) : "");
      }
    }
    return values;
  }

  private static String part(String id, IssueContext c) {
    return switch (id) {
      case RunOptions.ACCEPTANCE_CRITERIA -> c.acceptanceCriteria() == null ? "" : "Acceptance criteria:\n"
          + c.acceptanceCriteria();
      case RunOptions.COMMENTS -> c.comments().isEmpty() ? "" : "Comments, the " + c.comments().size() + " newest:\n"
          + String.join("\n", c.comments().stream().map(FirstMessage::comment).toList());
      case RunOptions.LABELS -> c.labels().isEmpty() ? "" : "Labels: " + String.join(", ", c.labels());
      case RunOptions.LINKED -> c.linked().isEmpty() ? "" : "Linked issues:\n" + String.join("\n", c.linked().stream()
          .map(l -> "- " + (l.relation() == null ? "" : l.relation() + " ") + l.key() + (l.pullRequest()
              ? " (pull request)" : "") + ": " + l.title()).toList());
      default -> "";
    };
  }

  private static String comment(IssueContext.Comment c) {
    String who = c.author() == null || c.author().isBlank() ? "Someone" : c.author();
    String when = c.at() == null ? "" : ", " + c.at().atOffset(ZoneOffset.UTC).toLocalDate();
    return "- " + who + when + ": " + c.body().strip().replace("\n", "\n  ");
  }
}
