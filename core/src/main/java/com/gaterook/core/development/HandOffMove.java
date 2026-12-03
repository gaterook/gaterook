package com.gaterook.core.development;

/**
 * What a finished run may do to its issue at hand-off: a Jira transition, "Close as completed", "Add label X".
 *
 * @param status the status the move leads to, for a tracker whose issues have statuses; else {@code null}
 */
public record HandOffMove(String id, String label, boolean preferred, String status) {

  public HandOffMove(String id, String label, boolean preferred) {
    this(id, label, preferred, null);
  }
}
