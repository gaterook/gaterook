package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.session.RunItem.ModelUsage;
import com.gaterook.core.platform.CanonicalJson;
import com.gaterook.core.platform.Masker;
import com.gaterook.plugin.protocol.GppJson;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;
import tools.jackson.databind.JsonNode;

/** Numeric fields that the task agents actually reported, normalized to inclusive input counts. */
public final class SessionUsage {
  private static final Masker MASKER = Masker.standard();

  private SessionUsage() {}

  static String model(String id, List<AgentSession.Endpoint> endpoints) {
    return AgentModelCatalog.validModel(id) && MASKER.looksLikeSecret(id).isEmpty()
        && endpoints.stream().noneMatch(e -> e.token() != null && !e.token().isEmpty() && id.contains(e.token()))
        ? id : null;
  }

  /** Opaque, bounded key; raw session ids and model strings never become stored identifiers. */
  static String key(String... parts) {
    var key = GppJson.MAPPER.createArrayNode();
    for (String part : parts) key.add(part);
    return CanonicalJson.sha256Hex(key);
  }

  public static Long count(JsonNode node, String field) {
    JsonNode n = node == null ? null : node.get(field);
    return n != null && n.isIntegralNumber() && n.canConvertToLong() && n.longValue() >= 0 ? n.longValue() : null;
  }

  static Double amount(JsonNode node, String field) {
    JsonNode n = node == null ? null : node.get(field);
    if (n == null || !n.isNumber()) return null;
    double value = n.doubleValue();
    return Double.isFinite(value) && value >= 0 ? value : null;
  }

  /** The UI and stored usage windows use Unix seconds, while Claude and ACP snapshots use ISO timestamps. */
  static Long resetTime(JsonNode node, String field) {
    JsonNode value = node.path(field);
    if (!value.isString() || value.asString().length() > 64) return null;
    try {
      long seconds = Instant.parse(value.asString()).getEpochSecond();
      return seconds > 0 && seconds <= 8_640_000_000_000L ? seconds : null;
    } catch (DateTimeParseException e) {
      return null;
    }
  }

  public static ModelUsage counts(String model, Long input, Long read, Long write, Long output, Double usd,
      boolean exclusiveInput) {
    long reads = read == null ? 0 : read;
    long writes = write == null ? 0 : write;
    if (input != null && exclusiveInput) {
      if (reads > Long.MAX_VALUE - input || writes > Long.MAX_VALUE - input - reads) return null;
      input += reads + writes;
    }
    if (input != null && (reads > input || writes > input - reads)) return null;
    return input == null && read == null && write == null && output == null && usd == null ? null
        : new ModelUsage(model, input, read, write, output, usd);
  }

  /** The per-model cumulative snapshots of a Claude result, or its summary when the CLI omitted the breakdown. */
  public static List<ModelUsage> claudeResult(JsonNode frame, List<AgentSession.Endpoint> endpoints) {
    List<ModelUsage> result = new ArrayList<>();
    JsonNode models = frame.path("modelUsage");
    if (models.isObject() && !models.isEmpty()) {
      if (models.size() > 128) return List.of();
      for (var entry : models.properties()) {
        var values = entry.getValue();
        var usage = counts(model(entry.getKey(), endpoints), count(values, "inputTokens"),
            count(values, "cacheReadInputTokens"), count(values, "cacheCreationInputTokens"),
            count(values, "outputTokens"), "unknown".equals(values.path("costBasis").asString(""))
                ? null : amount(values, "costUSD"), true);
        if (usage != null && usage.model() != null) result.add(usage);
      }
    } else {
      var usage = claudeSummary(frame);
      if (usage != null) result.add(usage);
    }
    return result;
  }

  static ModelUsage claudeSummary(JsonNode frame) {
    var u = frame.path("usage");
    return counts(null, count(u, "input_tokens"), count(u, "cache_read_input_tokens"),
        count(u, "cache_creation_input_tokens"), count(u, "output_tokens"), amount(frame, "total_cost_usd"), true);
  }
}
