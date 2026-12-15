package com.gaterook.core.development;

import java.time.Instant;
import java.util.Comparator;

/** The orders supported by both ticket systems, including subsequent pages. */
public enum IssueSort {
  FILTER("updated", "desc"),
  UPDATED("updated", "desc"),
  NEWEST("created", "desc"),
  OLDEST("created", "asc"),
  /**
   * The ticket system's own order of work, Jira's Rank: a sprint's issues as its board lists them. A ticket system or
   * site without one lists the recently updated first ({@link #withoutRank()}).
   */
  RANK("Rank", "asc");

  private final String field;
  private final String direction;

  IssueSort(String field, String direction) {
    this.field = field;
    this.direction = direction;
  }

  public String field() {
    return field;
  }

  public String direction() {
    return direction;
  }

  public String cursorKey(String list) {
    return this == UPDATED ? list : name() + "/" + list;
  }

  /** This order where no rank orders issues: {@link #RANK} becomes the recently updated first. */
  public IssueSort withoutRank() {
    return this == RANK ? UPDATED : this;
  }

  public Comparator<Issue> byDate() {
    IssueSort by = withoutRank();
    Comparator<Instant> order = by == OLDEST ? Comparator.naturalOrder() : Comparator.reverseOrder();
    return Comparator.comparing(by.field.equals("updated") ? Issue::updatedAt : Issue::createdAt, Comparator.nullsLast(order));
  }
}
