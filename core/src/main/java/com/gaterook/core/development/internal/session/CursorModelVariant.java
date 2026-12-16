package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.session.AcpChoices.Select;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import tools.jackson.databind.JsonNode;

/** Cursor's existing bracket IDs and the equivalent model parameters in its newer ACP picker. */
record CursorModelVariant(String family, Map<String, String> parameters) {
  static final String LIST_MODELS = "cursor/list_available_models";
  private static final Set<String> KNOWN_PARAMETERS =
      Set.of("context", "thinking", "reasoning", "reasoning_effort", "effort", "fast");

  static CursorModelVariant parse(String model) {
    if (!AgentModelCatalog.validModel(model) || !model.endsWith("]")) return null;
    int bracket = model.indexOf('[');
    if (bracket <= 0) return null;
    Map<String, String> parameters = new LinkedHashMap<>();
    String contents = model.substring(bracket + 1, model.length() - 1);
    if (!contents.isEmpty()) {
      for (String part : contents.split(",")) {
        int equals = part.indexOf('=');
        if (equals < 1 || parameters.put(part.substring(0, equals), part.substring(equals + 1)) != null) return null;
      }
    }
    return new CursorModelVariant(model.substring(0, bracket), Collections.unmodifiableMap(parameters));
  }

  /**
   * Only native model parameters may be applied. In particular, a variant can never set the session's mode.
   * Newer Cursor ACP sessions can omit {@code category} on known model parameters (such as {@code fast}) in
   * session responses while still tagging them {@code model_config} in {@code cursor/list_available_models}.
   */
  static Map<String, Select> options(JsonNode entry) {
    Map<String, Select> parameters = new LinkedHashMap<>();
    for (JsonNode option : entry.path("configOptions")) {
      Select choice = AcpChoices.select(option);
      if (choice == null || "mode".equals(choice.configId()) || "model".equals(choice.configId())) continue;
      String category = option.path("category").asString("");
      boolean allowed = "model_config".equals(category) || "thought_level".equals(category)
          || (category.isEmpty() && KNOWN_PARAMETERS.contains(choice.configId()));
      if (allowed) {
        parameters.put(choice.configId(), choice);
      }
    }
    return parameters;
  }

  String id() {
    return family + parameters.entrySet().stream().map(e -> e.getKey() + "=" + e.getValue())
        .collect(Collectors.joining(",", "[", "]"));
  }

  /** A few older models have a fixed context size. Cursor records it in selectedModel but omits it from the picker. */
  CursorModelVariant validated(Map<String, Select> options, Supplier<CursorModelVariant> nativeSelection) {
    var configurable = new LinkedHashMap<>(parameters);
    CursorModelVariant selected = null;
    for (var entry : parameters.entrySet()) {
      Select option = options.get(entry.getKey());
      if (option != null) {
        if (!option.options().containsKey(entry.getValue())) return null;
      } else {
        if (!KNOWN_PARAMETERS.contains(entry.getKey())) return null;
        if (selected == null) selected = nativeSelection.get();
        if (selected == null || !family.equals(selected.family()) || !entry.getValue().equals(selected.parameters().get(entry.getKey()))) return null;
        configurable.remove(entry.getKey());
      }
    }
    return new CursorModelVariant(family, configurable);
  }

  String fastCounterpart(Map<String, Select> options) {
    Select fast = options.get("fast");
    String current = parameters.get("fast");
    if (fast == null || !("true".equals(current) || "false".equals(current))) return null;
    String other = "true".equals(current) ? "false" : "true";
    if (!fast.options().containsKey(other)) return null;
    return family + parameters.entrySet().stream().map(entry -> entry.getKey() + "="
        + ("fast".equals(entry.getKey()) ? other : entry.getValue())).collect(Collectors.joining(",", "[", "]"));
  }
}
