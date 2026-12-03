package com.gaterook.core.development;

import java.time.Instant;
import java.util.List;

/**
 * The parts of an issue an agent may get besides its title and description, as the tracker gave them: only the parts
 * a run asked for are filled. Everything here is other people's: the text is masked before an agent gets it, and the
 * person sees each picture before the run starts, because a secret in a picture can't be masked.
 *
 * @param acceptanceCriteria the issue's acceptance criteria, or {@code null}
 * @param comments           at most the 5 newest comments, oldest first
 * @param labels             the issue's labels
 * @param linked             linked issues and pull requests, by their titles
 * @param images             pictures attached to the issue (PNG, JPEG, GIF or WebP)
 * @param leftOut            the names of the issue's pictures an agent doesn't get: of another kind, not what they
 *                           say, too large, beyond the count, or unreadable
 */
public record IssueContext(String acceptanceCriteria, List<Comment> comments, List<String> labels,
    List<Linked> linked, List<Image> images, List<String> leftOut) {

  /** Nothing asked for, or nothing there. */
  public static final IssueContext NONE = new IssueContext(null, List.of(), List.of(), List.of());

  public IssueContext {
    comments = List.copyOf(comments);
    labels = List.copyOf(labels);
    linked = List.copyOf(linked);
    images = List.copyOf(images);
    leftOut = List.copyOf(leftOut);
  }

  public IssueContext(String acceptanceCriteria, List<Comment> comments, List<String> labels, List<Linked> linked) {
    this(acceptanceCriteria, comments, labels, linked, List.of(), List.of());
  }

  public IssueContext(String acceptanceCriteria, List<Comment> comments, List<String> labels, List<Linked> linked,
      List<Image> images) {
    this(acceptanceCriteria, comments, labels, linked, images, List.of());
  }

  /** @param at may be {@code null} */
  public record Comment(String author, Instant at, String body) {}

  /**
   * @param relation how the issue relates to it ({@code blocks}, {@code is blocked by}, {@code mentioned in}), or
   *                 {@code null}
   */
  public record Linked(String key, String relation, String title, boolean pullRequest) {}

  /** A picture of the issue: {@code id} is the tracker's, {@code name} its file name. */
  public record Image(String id, String name, String mimeType, byte[] data) {
    @Override
    public String toString() {
      return "Image[" + id + ", " + mimeType + ", " + data.length + " bytes]";
    }
  }
}
