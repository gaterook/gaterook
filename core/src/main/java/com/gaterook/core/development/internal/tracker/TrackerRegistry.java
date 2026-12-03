package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.platform.ProblemException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Component;

/** The trackers GateRook knows, by kind: every {@link IssueTracker} bean, in the order Spring found them. */
@Component
public class TrackerRegistry {

  private final Map<String, IssueTracker> byKind = new LinkedHashMap<>();

  public TrackerRegistry(List<IssueTracker> trackers) {
    for (IssueTracker tracker : trackers) {
      if (byKind.putIfAbsent(tracker.kind(), tracker) != null) {
        throw new IllegalStateException("Two ticket systems of kind " + tracker.kind());
      }
    }
  }

  public List<IssueTracker> all() {
    return List.copyOf(byKind.values());
  }

  /** @throws ProblemException 422 at {@code /kind} for a kind that isn't known */
  public IssueTracker get(String kind) {
    IssueTracker tracker = kind == null ? null : byKind.get(kind);
    if (tracker == null) {
      throw ProblemException.unprocessable("Unknown ticket system", "There is no ticket system of kind "
          + (kind == null ? "(none)" : "'" + printable(kind) + "'") + ".", "/kind");
    }
    return tracker;
  }

  private static String printable(String text) {
    String t = text.length() > 24 ? text.substring(0, 24) : text;
    return t.replaceAll("[^a-z0-9-]", "?");
  }
}
