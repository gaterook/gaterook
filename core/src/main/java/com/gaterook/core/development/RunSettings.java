package com.gaterook.core.development;

import java.util.List;

/** The issue context, opening message and optional starting status for a connection's runs. */
public record RunSettings(String connectionId, String kind, List<Part> parts, String template,
    String defaultTemplate, List<String> placeholders, Offers offers, String startStatus, List<String> statuses) {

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

  public record Offers(boolean statuses) {}

  /** Whether agents get {@code partId}. */
  public boolean gets(String partId) {
    return parts.stream().anyMatch(p -> p.id().equals(partId) && p.on());
  }
}
