package com.gaterook.core.development;

import java.util.List;

/** The issue a tracker made, with what it did not do ({@code warnings}: a label it ignored, a picture it refused). */
public record CreateResult(IssueRef ref, String url, List<String> warnings, List<Integer> unconfirmedImageIndexes) {

  public CreateResult(IssueRef ref, String url, List<String> warnings) {
    this(ref, url, warnings, List.of());
  }

  public CreateResult {
    warnings = List.copyOf(warnings);
    unconfirmedImageIndexes = List.copyOf(unconfirmedImageIndexes);
  }
}
