package com.gaterook.core.development.internal.run;

import tools.jackson.databind.JsonNode;

/**
 * What Close makes of what GateRook last read of a run's pull requests: the report of Close's {@code merge} part, with
 * each repository's pull request ({@code pulls}: its {@code number}, {@code state} as {@code open}, {@code merged} or
 * {@code closed}, the branch it goes into as {@code base}, {@code ci} on its head and, once merged, {@code mainCi} on
 * the merge), how it was read ({@code via}), why the last read failed ({@code problem}), how many reads failed in a
 * row ({@code failures}) and whether GateRook has no way to read them at all ({@code unreadable}).
 *
 * <p>Close follows the pull requests while they are open and their CI runs or passed, or while none is open yet. The
 * work is merged once every one is merged and CI on the branch it went into didn't fail, or once the person marked it
 * merged or GateRook merged it on this computer. A pull request closed without a merge, or CI that failed, fails Close
 * for the person to decide on. When GateRook can't read the pull requests, the person marks the merge.
 */
public final class CloseRules {

  /** Reads in a row that may fail before Close asks the person to mark the merge: one may fail for a moment. */
  public static final int READS = 3;

  /** The {@code merge} part's state: Close follows the pull requests, they are merged, or Close failed. */
  public static final String FOLLOWING = "waiting";
  public static final String MERGED = "done";
  public static final String FAILED = "ended";

  /** What Close waits for from the person: their mark of the merge, or their decision on a failure. */
  public static final String WAIT_MERGE = "merge";
  public static final String WAIT_FAILED = "failed";

  /** How the work was merged when nobody read it from a pull request: marked by the person, or merged here. */
  public static final String VIA_MARKED = "marked";
  public static final String VIA_LOCAL = "local";

  private CloseRules() {}

  /**
   * Close's verdict: the {@code merge} part's {@code state}, what the run then {@code waiting} for from the person
   * ({@code null}: nothing) and the {@code failure} in one sentence.
   */
  public record Verdict(String state, String waiting, String failure) {}

  public static Verdict verdict(JsonNode merge) {
    String via = merge.path("via").asString("");
    if (VIA_MARKED.equals(via) || VIA_LOCAL.equals(via)) {
      return new Verdict(MERGED, null, null);
    }
    JsonNode pulls = merge.path("pulls");
    boolean several = pulls.size() > 1;
    boolean merged = !pulls.isEmpty();
    boolean waits = false;
    for (JsonNode pull : pulls) {
      String name = name(pull, several);
      switch (pull.path("state").asString("")) {
        case "closed" -> {
          return failed(capital(name) + " was closed without a merge.");
        }
        case "merged" -> {
          String main = pull.path("mainCi").asString("");
          if ("failed".equals(main)) {
            return failed("CI failed on " + pull.path("base").asString("the branch it went into") + " after " + name
                + " was merged.");
          }
          waits |= "pending".equals(main);
        }
        default -> {
          merged = false;
          if ("failed".equals(pull.path("ci").asString(""))) {
            return failed("CI failed on " + name + ".");
          }
        }
      }
    }
    if (merged && !waits) {
      return new Verdict(MERGED, null, null);
    }
    boolean unreadable = merge.path("unreadable").asBoolean(false) || merge.path("failures").asInt(0) >= READS;
    return new Verdict(FOLLOWING, unreadable ? WAIT_MERGE : null, null);
  }

  /** "pull request #42", with its folder when the run has several repositories: "pull request #42 in ~/code/web". */
  public static String name(JsonNode pull, boolean several) {
    int number = pull.path("number").asInt(0);
    String name = number > 0 ? "pull request #" + number : "the pull request";
    String folder = pull.path("folder").asString("");
    return several && !folder.isEmpty() ? name + " in " + folder : name;
  }

  private static Verdict failed(String failure) {
    return new Verdict(FAILED, WAIT_FAILED, failure);
  }

  private static String capital(String text) {
    return Character.toUpperCase(text.charAt(0)) + text.substring(1);
  }
}
