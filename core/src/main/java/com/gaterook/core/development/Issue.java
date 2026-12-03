package com.gaterook.core.development;

import java.time.Instant;

/**
 * An issue as a list or a page shows it. {@code description} is the tracker's own text and only {@code GET /issue}
 * fills it; {@code priority}, {@code assignee} and {@code updatedAt} may be {@code null}.
 *
 * @param projectKey     the project ({@code PAY}) or repository ({@code acme/api}) the issue belongs to
 * @param projectName    the project's name ({@code Payments}); a repository's is its full name
 * @param type           the issue type ({@code Bug}); {@code null} for a tracker without types (GitHub)
 * @param statusCategory {@code new}, {@code indeterminate} or {@code done}: Jira's category of the status, and for
 *                       GitHub {@code new} while open and {@code done} once closed; {@code null} when not known
 */
public record Issue(String connectionId, String key, String title, String status, String priority, String assignee,
    String url, Instant updatedAt, String description, String projectKey, String projectName, String type,
    String statusCategory) {

  /** An issue whose project, type and status category aren't known. */
  public Issue(String connectionId, String key, String title, String status, String priority, String assignee,
      String url, Instant updatedAt, String description) {
    this(connectionId, key, title, status, priority, assignee, url, updatedAt, description, null, null, null, null);
  }
}
