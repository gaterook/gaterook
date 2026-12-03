package com.gaterook.core.development;

import java.util.List;

/**
 * A page of issues. {@code next} is a sealed cursor to pass back unchanged, or {@code null} at the end;
 * {@code failed} names the connections a merged list couldn't read.
 */
public record IssuePage(List<Issue> items, String next, List<String> failed) {

  public IssuePage {
    items = List.copyOf(items);
    failed = List.copyOf(failed);
  }

  public IssuePage(List<Issue> items, String next) {
    this(items, next, List.of());
  }
}
