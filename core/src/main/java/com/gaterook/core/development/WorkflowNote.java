package com.gaterook.core.development;

import java.time.Instant;
import java.util.List;

/**
 * One of a repository's workflow notes: what to do when its work is ready for review ({@link #REVIEW}), how to test it
 * ({@link #TEST}), how to deploy it to staging ({@link #STAGE}) or how to release it to production ({@link #PROD}), as
 * an agent or the person last wrote it. Every later task in the repository gets its notes.
 *
 * @param author   {@link #AGENT} or {@link #PERSON}
 * @param agent    the agent that wrote it, {@code null} when the person did
 * @param issueKey the issue of the task whose agent wrote it, {@code null} when the person did
 * @param runId    that task's run, {@code null} when the person wrote it
 */
public record WorkflowNote(String kind, String text, String author, String agent, String issueKey, String runId,
    Instant updatedAt) {

  public static final String REVIEW = "review";
  public static final String TEST = "test";
  public static final String STAGE = "stage";
  public static final String PROD = "prod";
  /** The notes a repository keeps, in the order a task meets them. */
  public static final List<String> KINDS = List.of(REVIEW, TEST, STAGE, PROD);

  public static final String AGENT = "agent";
  public static final String PERSON = "person";

  /** Whether the person wrote it: an agent replaces it only with the person's approval, short of Bypass permissions. */
  public boolean byPerson() {
    return PERSON.equals(author);
  }

  /** The note's name as the task page shows it: "Ready for review", "Testing", "Staging" or "Production". */
  public static String title(String kind) {
    return switch (kind) {
      case REVIEW -> "Ready for review";
      case TEST -> "Testing";
      case STAGE -> "Staging";
      case PROD -> "Production";
      default -> throw new IllegalArgumentException("Not a workflow note: " + kind);
    };
  }
}
