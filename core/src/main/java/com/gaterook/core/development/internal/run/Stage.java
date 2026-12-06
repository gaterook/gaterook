package com.gaterook.core.development.internal.run;

import java.util.Optional;

/** The nine stages of a run, in their order, by the ids the API and the pages use. */
public enum Stage {
  BRIEF("brief", "Brief"),
  PLAN("plan", "Plan"),
  PLAN_REVIEW("plan-review", "Plan review"),
  TEST_PLAN("test-plan", "Test plan"),
  IMPLEMENTATION("implementation", "Implementation"),
  CHECKS("checks", "Checks"),
  FINDINGS("findings", "Findings"),
  HAND_OFF("hand-off", "Hand off"),
  CLOSE("close", "Close");

  private final String id;
  private final String label;

  Stage(String id, String label) {
    this.id = id;
    this.label = label;
  }

  public String id() {
    return id;
  }

  /** The stage's name for people. */
  public String label() {
    return label;
  }

  public static Optional<Stage> of(String id) {
    for (Stage stage : values()) {
      if (stage.id.equals(id)) {
        return Optional.of(stage);
      }
    }
    return Optional.empty();
  }
}
