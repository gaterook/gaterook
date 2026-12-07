package com.gaterook.core.development.internal.git;

import java.time.Instant;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * A pull request as its host shows it, for Close to follow after a hand-off: its address and number, whether it is
 * open, merged or closed without a merge, when it was merged, the branch it goes into, its head commit and, once
 * merged, the merge commit, with CI on the head commit ({@link #ci}: {@link #PASSED}, {@link #FAILED},
 * {@link #PENDING}, {@link #NONE}, or {@link #UNKNOWN} when the way it was read can't see CI).
 */
public record PullState(String url, int number, String state, Instant mergedAt, String base, String headSha,
    String mergeSha, String ci) {

  public static final String OPEN = "open";
  public static final String MERGED = "merged";
  public static final String CLOSED = "closed";

  public static final String PASSED = "passed";
  public static final String FAILED = "failed";
  public static final String PENDING = "pending";
  public static final String NONE = "none";
  /** CI the connection may not read, such as a token without access to checks. */
  public static final String UNKNOWN = "unknown";
  /** CI on a merge still running long after it, which Close stops waiting for. */
  public static final String UNFINISHED = "unfinished";

  /** Conclusions of a check run that fail CI, as GitHub names them. */
  private static final Set<String> FAILING = Set.of("failure", "timed_out", "action_required", "startup_failure");
  /** A run that was cancelled, mostly by a newer run of the same branch, as a concurrency group does: it says nothing. */
  private static final String CANCELLED = "cancelled";
  /** Conclusions that let it pass; any other, or none yet, means it still runs. */
  private static final Set<String> PASSING = Set.of("success", "neutral", "skipped");

  public boolean merged() {
    return MERGED.equals(state);
  }

  /** Closed without a merge. */
  public boolean closed() {
    return CLOSED.equals(state);
  }

  /**
   * CI on a commit from what its check runs and statuses say, in GitHub's words and any case: {@code conclusions} of
   * its check runs ({@code null} or empty for one that hasn't completed) and the {@code statuses} of its commit
   * statuses. One failure fails it, even while another still runs; one still running keeps it pending; otherwise it
   * passed, or nothing reported. A cancelled check run counts as none.
   */
  public static String ci(List<String> conclusions, List<String> statuses) {
    boolean pending = false;
    boolean reported = false;
    for (String c : conclusions) {
      String v = c == null ? "" : c.toLowerCase(Locale.ROOT);
      if (FAILING.contains(v)) {
        return FAILED;
      }
      if (!CANCELLED.equals(v)) {
        reported = true;
        pending |= !PASSING.contains(v);
      }
    }
    for (String s : statuses) {
      String v = s == null ? "" : s.toLowerCase(Locale.ROOT);
      if ("failure".equals(v) || "error".equals(v)) {
        return FAILED;
      }
      reported = true;
      pending |= !"success".equals(v);
    }
    if (pending) {
      return PENDING;
    }
    return reported ? PASSED : NONE;
  }
}
