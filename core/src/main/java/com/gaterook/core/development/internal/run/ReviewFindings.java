package com.gaterook.core.development.internal.run;

import com.gaterook.core.platform.CanonicalJson;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/** Reconciles masked reviewer reports within a run. Only the core assigns identities and counts repair attempts. */
public final class ReviewFindings {

  private static final JsonNodeFactory F = JsonNodeFactory.instance;
  private static final int MAX_REPAIRS = 2;

  private ReviewFindings() {}

  public record Round(ArrayNode blocking, ArrayNode advisory) {}

  public static Round reconcile(ArrayNode observations) {
    Map<String, ObjectNode> findings = new LinkedHashMap<>();
    for (JsonNode observation : observations) {
      String id = identity(observation);
      String source = observation.path("from").asString("gaterook");
      var finding = findings.computeIfAbsent(id, ignored -> {
        ObjectNode first = ((ObjectNode) observation).deepCopy();
        first.put("id", id);
        first.putArray("sources");
        first.putArray("observations");
        return first;
      });
      ArrayNode sources = (ArrayNode) finding.get("sources");
      if (sources.values().stream().noneMatch(n -> source.equals(n.asString()))) sources.add(source);
      ((ArrayNode) finding.get("observations")).add(observation.deepCopy());
      if (!"advisory".equals(observation.path("severity").asString(""))) finding.put("severity", "blocking");
    }
    var round = new Round(F.arrayNode(), F.arrayNode());
    for (ObjectNode finding : findings.values()) {
      ("advisory".equals(finding.path("severity").asString("")) ? round.advisory() : round.blocking()).add(finding);
    }
    return round;
  }

  private static String identity(JsonNode finding) {
    String invariant = normalize(finding.path("invariant").asString(""));
    String location = finding.path("location").asString("").strip();
    ArrayNode key = F.arrayNode().add("review-finding-v1");
    if (!invariant.isEmpty() && !location.isEmpty()) key.add(invariant).add(location);
    else key.add(finding.path("cause").asString("")).add(normalize(finding.path("finding").asString("")));
    return "finding-" + CanonicalJson.sha256Hex(key).substring(0, 24);
  }

  private static String normalize(String text) {
    return text.strip().toLowerCase(Locale.ROOT).replaceAll("\\s+", " ");
  }

  /** Counts only prior attempts actually sent for repair. A human may still explicitly authorize another attempt. */
  public static String stopReason(ArrayNode open, List<StageRows.Result> history, int round, String tree) {
    for (JsonNode finding : open) {
      int attempts = 0;
      for (StageRows.Result previous : history) {
        JsonNode report = previous.report();
        if (previous.stage() != Stage.FINDINGS || previous.round() >= round || report == null
            || !report.has("back") || !previous.part().equals("main")) continue;
        boolean seen = report.path("findings").values().stream()
            .anyMatch(f -> finding.path("id").equals(f.path("id")));
        if (!seen) continue;
        if (tree != null && tree.equals(report.path("tree").asString(null))) {
          return "The same finding is still open on unchanged work.";
        }
        if (++attempts >= MAX_REPAIRS) return "Two repair attempts left the same finding open.";
      }
    }
    return null;
  }
}
