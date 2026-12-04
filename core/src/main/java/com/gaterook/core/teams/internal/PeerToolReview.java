package com.gaterook.core.teams.internal;

import com.gaterook.core.connections.ConnectionService;
import com.gaterook.core.endpoints.ToolCatalog;
import com.gaterook.core.platform.CanonicalJson;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** Binds review to the host's listing across changes to its approval mode. A call still binds to the full listing. */
final class PeerToolReview {
  private static final Pattern SHA256 = Pattern.compile("[0-9a-f]{64}");

  private PeerToolReview() {}

  /** Includes only the information the recipient cannot derive from the published listing. */
  static ObjectNode hints(ToolCatalog.PublishedTool tool) {
    ObjectNode hints = TeamsJson.object();
    ToolCatalog.ModeNotice notice = ToolCatalog.ModeNotice.of(tool.pairs());
    if (notice.approval()) hints.put("approvalNotice", true);
    if (!notice.bypassOn().isEmpty()) notice.bypassOn().forEach(hints.putArray("bypassOn")::add);
    if (tool.outputSchema() == null && !tool.pairs().isEmpty()) {
      JsonNode original = tool.pairs().getFirst().tool().outputSchema();
      if (original != null) hints.put("withheldOutputHash", CanonicalJson.sha256Hex(original));
    }
    if (tool.meta() != null) hints.put("sourceMetaHash", CanonicalJson.sha256Hex(tool.meta()));
    return hints;
  }

  static String hash(ObjectNode listing, JsonNode hints) {
    ObjectNode tool = listing.deepCopy();
    ObjectNode binding = TeamsJson.object();
    binding.set("tool", tool);
    JsonNode output = tool.remove("outputSchema");
    if (output != null) binding.put("outputHash", CanonicalJson.sha256Hex(output));
    if (hints != null) {
      if (!hints.isObject()) throw invalid();
      boolean approval = hints.has("approvalNotice");
      if (approval && (!hints.get("approvalNotice").isBoolean() || !hints.get("approvalNotice").asBoolean())) throw invalid();
      List<String> bypass = new ArrayList<>();
      if (hints.has("bypassOn")) {
        JsonNode names = hints.get("bypassOn");
        if (approval || !names.isArray() || names.isEmpty()) throw invalid();
        for (JsonNode entry : names) {
          String name = entry.asString("");
          if (!entry.isString() || name.length() > 64 || !ConnectionService.NAME.matcher(name).matches()) throw invalid();
          bypass.add(name);
        }
      }
      String suffix = new ToolCatalog.ModeNotice(approval, bypass).text();
      if (!suffix.isEmpty()) {
        String description = tool.path("description").asString("");
        if (!description.endsWith(suffix)) throw invalid();
        tool.put("description", description.substring(0, description.length() - suffix.length()));
      }
      if (hints.has("withheldOutputHash")) {
        if (output != null) throw invalid();
        binding.put("outputHash", digest(hints.get("withheldOutputHash")));
      }
      if (hints.has("sourceMetaHash")) binding.put("sourceMetaHash", digest(hints.get("sourceMetaHash")));
    }
    return CanonicalJson.sha256Hex(binding);
  }

  private static String digest(JsonNode value) {
    String hash = value.asString("");
    if (!SHA256.matcher(hash).matches()) throw invalid();
    return hash;
  }

  private static ProtocolException invalid() {
    return new ProtocolException("malformed", "Invalid review data for a shared tool");
  }
}
