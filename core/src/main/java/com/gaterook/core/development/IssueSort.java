package com.gaterook.core.development;

import java.time.Instant;
import java.util.Comparator;

/** The orders supported by both ticket systems, including subsequent pages. */
public enum IssueSort {
  FILTER("updated", "desc"),
  UPDATED("updated", "desc"),
  NEWEST("created", "desc"),
  OLDEST("created", "asc");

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

  public Comparator<Issue> byDate() {
    Comparator<Instant> order = this == OLDEST ? Comparator.naturalOrder() : Comparator.reverseOrder();
    return Comparator.comparing(field.equals("updated") ? Issue::updatedAt : Issue::createdAt, Comparator.nullsLast(order));
  }
}
