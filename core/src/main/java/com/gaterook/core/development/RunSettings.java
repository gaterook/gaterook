package com.gaterook.core.development;

import java.util.List;

/**
 * A tracker connection's settings for runs of its issues: what an agent gets from an issue and the first message made
 * of it, and what GateRook writes back to the issue when a run starts or is handed off. Each tracker offers its own
 * parts and updates ({@link Offers}); the ones it doesn't offer stay off.
 *
 * @param parts           the parts of an issue an agent may get besides its title and description
 * @param template        the first message: each {@code {placeholder}} is filled from the issue and the run, and a line
 *                        that is only a placeholder with nothing to fill is left out
 * @param placeholders    the placeholders a template may use
 * @param startStatus     the status a run's start moves the issue to, the tracker's default (Jira's In Progress) unless
 *                        the person saved another; {@code null} for none
 * @param handOffComment  whether a hand-off comments with the agent's summary and the pull request, unless the person
 *                        leaves it out there
 * @param handOffStatus   the status a hand-off moves the issue to, unless the person chooses another there;
 *                        {@code null} to leave it
 * @param worklog         whether a hand-off logs the run's time as work on the issue
 * @param fixes           whether the pull request's description says it fixes the issue, so merging it closes the issue
 * @param statuses        the statuses the tracker has, to choose the moves from; empty when it has none or didn't say
 */
public record RunSettings(String connectionId, String kind, List<Part> parts, String template,
    String defaultTemplate, List<String> placeholders, Offers offers, String startStatus, boolean handOffComment,
    String handOffStatus, boolean worklog, boolean fixes, List<String> statuses) {

  public RunSettings {
    parts = List.copyOf(parts);
    placeholders = List.copyOf(placeholders);
    statuses = List.copyOf(statuses);
  }

  /**
   * A part of an issue: {@code on} when agents get it, {@code {placeholder}} where the template puts it; pictures have
   * no placeholder ({@code null}): they go with the first message.
   */
  public record Part(String id, String label, String placeholder, boolean on) {}

  /**
   * What the tracker can write back: moves to a status (on start and on hand-off), work logs, and a pull request
   * description that closes the issue.
   */
  public record Offers(boolean statuses, boolean worklog, boolean fixes) {}

  /** Whether agents get {@code partId}. */
  public boolean gets(String partId) {
    return parts.stream().anyMatch(p -> p.id().equals(partId) && p.on());
  }
}
