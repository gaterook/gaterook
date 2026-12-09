package com.gaterook.core.development;

import java.time.Instant;
import java.util.List;

/**
 * An issue as a list or a page shows it. {@code description} is the tracker's own text and only {@code GET /issue}
 * fills it. The timestamps, priority and assignee may be absent.
 *
 * @param projectKey     the project ({@code PAY}) or repository ({@code acme/api}) the issue belongs to
 * @param projectName    the project's name ({@code Payments}); a repository's is its full name
 * @param type           the issue type ({@code Bug}); {@code null} for a tracker without types (GitHub)
 * @param statusCategory {@code new}, {@code indeterminate} or {@code done}: Jira's category of the status, and for
 *                       GitHub {@code new} while open and {@code done} once closed; {@code null} when not known
 * @param sprints        the issue's Jira sprints, including past memberships
 * @param assigneeAvatar the local route to an assignee's picture, or {@code null} when none is available
 * @param openAndUnassigned whether the tracker fields confirm this ticket belongs in the Unassigned list
 */
public record Issue(String connectionId, String key, String title, String status, String priority, String assignee,
    String url, Instant updatedAt, String description, String projectKey, String projectName, String type,
    String statusCategory, Instant createdAt, List<Sprint> sprints, String assigneeAvatar, boolean openAndUnassigned) {

  static final int MAX_AGENT_DESCRIPTION = 20_000;

  public Issue {
    sprints = sprints == null ? List.of() : List.copyOf(sprints);
  }

  /** A sprint id is local to its tracker connection. Its dates can be absent for a future sprint. */
  public record Sprint(String id, String name, String state, Instant startDate, Instant endDate) {}

  public Issue(String connectionId, String key, String title, String status, String priority, String assignee,
      String url, Instant updatedAt, String description, String projectKey, String projectName, String type,
      String statusCategory, Instant createdAt, List<Sprint> sprints, String assigneeAvatar) {
    this(connectionId, key, title, status, priority, assignee, url, updatedAt, description, projectKey, projectName,
        type, statusCategory, createdAt, sprints, assigneeAvatar, false);
  }

  public Issue(String connectionId, String key, String title, String status, String priority, String assignee,
      String url, Instant updatedAt, String description, String projectKey, String projectName, String type,
      String statusCategory, Instant createdAt, List<Sprint> sprints) {
    this(connectionId, key, title, status, priority, assignee, url, updatedAt, description, projectKey, projectName,
        type, statusCategory, createdAt, sprints, null);
  }

  public Issue(String connectionId, String key, String title, String status, String priority, String assignee,
      String url, Instant updatedAt, String description, String projectKey, String projectName, String type,
      String statusCategory) {
    this(connectionId, key, title, status, priority, assignee, url, updatedAt, description, projectKey, projectName,
        type, statusCategory, null, List.of());
  }

  /** An issue whose project, type and status category aren't known. */
  public Issue(String connectionId, String key, String title, String status, String priority, String assignee,
      String url, Instant updatedAt, String description) {
    this(connectionId, key, title, status, priority, assignee, url, updatedAt, description, null, null, null, null);
  }
}
