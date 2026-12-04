package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.session.AgentSession.Mode;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.JsonNode;

/**
 * What an ACP agent lets a client choose (its modes, models and thinking levels, from {@code session/new},
 * {@code session/load} or {@code session/resume}) and which of them fits a run.
 *
 * <p>Modes only ever select how the agent works, never whether it asks: GateRook's broker decides every permission,
 * so a run always keeps the agent in a mode that asks before it acts. Plan uses the agent's own plan mode when it has
 * one. Known offers: Cursor {@code agent} (asks), {@code plan}, {@code ask} (read-only answers); Antigravity
 * {@code default} (asks), {@code auto_edit}, {@code yolo}, newer versions {@code accept-edits}; GitHub Copilot
 * documents none.
 */
final class AcpChoices {

  /** Mode ids that approve actions without asking: never chosen, and left at once when the agent enters one. */
  static final Set<String> APPROVING = Set.of("yolo", "auto_edit", "auto-edit", "accept-edits", "accept_edits",
      "acceptedits", "autopilot", "allow-all", "allow_all", "bypasspermissions", "bypass", "full-access",
      "full_access", "dontask", "never-ask");
  /** Modes that ask, in the order a run prefers them when the agent starts in one that doesn't. */
  private static final List<String> ASKING = List.of("default", "agent", "code");

  /** A select config option: its id, current value and values offered. */
  record Select(String configId, String current, Map<String, String> options) {

    String offered(String value) {
      return options.keySet().stream().filter(v -> v.equalsIgnoreCase(value)).findFirst().orElse(null);
    }
  }

  private volatile String mode;
  private final List<String> modes;
  /** The config option that holds the mode, or {@code null} when modes come as {@code modes} (session/set_mode). */
  private final String modeConfig;
  private final String asking;
  private final Select model;
  private final List<String> models;
  private final Select effort;

  private AcpChoices(String mode, List<String> modes, String modeConfig, Select model, List<String> models,
      Select effort) {
    this.mode = mode;
    this.modes = List.copyOf(modes);
    this.modeConfig = modeConfig;
    this.model = model;
    this.models = List.copyOf(models);
    this.effort = effort;
    this.asking = mode != null && !approving(mode) ? mode
        : ASKING.stream().filter(this.modes::contains).findFirst().orElse(null);
  }

  /** Reads what a session's opening answer offers; an answer without offers gives nothing to choose. */
  static AcpChoices read(JsonNode opened) {
    String mode = null;
    List<String> modes = new ArrayList<>();
    String modeConfig = null;
    Select model = null;
    Select effort = null;
    JsonNode state = opened == null ? null : opened.get("modes");
    if (state != null && state.isObject()) {
      mode = JsonRpcAgentSession.text(state.get("currentModeId"));
      for (JsonNode m : state.path("availableModes")) {
        String id = JsonRpcAgentSession.text(m.get("id"));
        if (id != null) {
          modes.add(id);
        }
      }
    }
    for (JsonNode option : opened == null ? List.<JsonNode>of() : opened.path("configOptions")) {
      Select select = select(option);
      if (select == null) {
        continue;
      }
      switch (option.path("category").asString("")) {
        case "mode" -> {
          if (modes.isEmpty()) {
            mode = select.current();
            modes.addAll(select.options().keySet());
            modeConfig = select.configId();
          }
        }
        case "model" -> model = select;
        case "thought_level" -> effort = select;
        default -> {
          // Other options keep the agent's own choice.
        }
      }
    }
    List<String> listed = new ArrayList<>();
    for (JsonNode m : opened == null ? List.<JsonNode>of() : opened.at("/models/availableModels")) {
      String id = JsonRpcAgentSession.text(m.get("modelId"));
      if (id != null) {
        listed.add(id);
      }
    }
    return new AcpChoices(mode, modes, modeConfig, model, listed, effort);
  }

  private static Select select(JsonNode option) {
    String id = JsonRpcAgentSession.text(option.get("id"));
    if (id == null || !"select".equals(option.path("type").asString("select"))) {
      return null;
    }
    Map<String, String> options = new LinkedHashMap<>();
    for (JsonNode o : option.path("options")) {
      if (o.has("options")) {
        // A group of options.
        for (JsonNode inner : o.path("options")) {
          addOption(options, inner);
        }
      } else {
        addOption(options, o);
      }
    }
    return new Select(id, JsonRpcAgentSession.text(option.get("currentValue")), options);
  }

  private static void addOption(Map<String, String> options, JsonNode option) {
    String value = JsonRpcAgentSession.text(option.get("value"));
    if (value != null) options.put(value, option.path("name").asString(value));
  }

  static boolean approving(String modeId) {
    return modeId != null && APPROVING.contains(modeId.toLowerCase(Locale.ROOT));
  }

  boolean hasModes() {
    return !modes.isEmpty() || mode != null;
  }

  List<String> modes() {
    return modes;
  }

  String mode() {
    return mode;
  }

  void mode(String current) {
    mode = current;
  }

  /** The config option that holds the mode, or {@code null} for {@code session/set_mode}. */
  String modeConfig() {
    return modeConfig;
  }

  /** The mode a run asks in: the agent's starting mode when it asks, else one of its asking modes, else null. */
  String asking() {
    return asking;
  }

  boolean hasPlanMode() {
    return modes.contains("plan");
  }

  /** The agent's mode for a run's mode; {@code null} when it has none that asks. */
  String modeFor(Mode runMode) {
    return runMode == Mode.PLAN && hasPlanMode() ? "plan" : asking;
  }

  Select model() {
    return model;
  }

  List<String> models() {
    return models;
  }

  Select effort() {
    return effort;
  }
}
