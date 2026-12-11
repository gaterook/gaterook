package com.gaterook.core.development;

import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.platform.SettingStore;
import tools.jackson.databind.node.JsonNodeFactory;

/**
 * The permission mode new tasks start in. One value for this GateRook, not for a project or an agent: the last mode
 * the person chose, or Edit in its worktree until they choose one.
 */
final class RunModePreference {

  static final String KEY = "development.run-mode";

  private final SettingStore settings;

  RunModePreference(SettingStore settings) {
    this.settings = settings;
  }

  /** Edit in its worktree when nothing valid is stored, including where tests pass no settings. */
  Mode get() {
    if (settings == null) {
      return Mode.EDIT;
    }
    return settings.find(KEY).map(setting -> Mode.of(setting.value().path("mode").asString(null))).orElse(Mode.EDIT);
  }

  /** Keeps {@code mode} for the next task. The same mode again changes nothing. */
  void remember(Mode mode) {
    if (settings == null || mode == null || mode == get()) {
      return;
    }
    settings.put(KEY, JsonNodeFactory.instance.objectNode().put("mode", mode.id()), null);
  }
}
