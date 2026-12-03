package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.RunSettings;
import java.util.List;

/**
 * What a tracker offers runs of its issues, with its defaults (see {@link RunSettings}): the parts of an issue an
 * agent may get, the first message, what it can write back, and the status a hand-off moves an issue to by default.
 *
 * @param handOffStatus the default status of a hand-off's move, or {@code null} to leave the issue as it is
 */
public record RunOptions(List<RunSettings.Part> parts, String template, RunSettings.Offers offers,
    String handOffStatus) {

  public static final String ACCEPTANCE_CRITERIA = "acceptanceCriteria";
  public static final String COMMENTS = "comments";
  public static final String LABELS = "labels";
  public static final String LINKED = "linked";
  /** Pictures attached to the issue: not a placeholder of the message, they go with it. */
  public static final String IMAGES = "images";

  /** The end of every tracker's first message. */
  public static final String CLOSING = "Work in the repository {repository} on the branch {branch}. Run the tests "
      + "before you finish, then summarize what you changed and why.";

  /** A tracker that offers an agent the title and description only, and writes nothing back but a comment. */
  public static final RunOptions BASIC = new RunOptions(List.of(), "You are working on issue {key}: {title}.\n"
      + "{description}\n" + CLOSING, new RunSettings.Offers(false, false, false), null);

  public RunOptions {
    parts = List.copyOf(parts);
  }
}
