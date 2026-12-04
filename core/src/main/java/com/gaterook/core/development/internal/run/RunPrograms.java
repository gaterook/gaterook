package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.internal.agents.AgentDetector;
import com.gaterook.core.development.internal.agents.AgentSpec;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;

/**
 * The program a run starts: the one the detector finds on this computer. A development core may name a program per
 * agent instead ({@code gateway.development.test-program.<agent>}, honoured only in development, never in a release),
 * so tests run a fake agent.
 */
public final class RunPrograms {

  private final AgentDetector detector;
  private final Map<String, Path> overrides;

  public RunPrograms(AgentDetector detector, Map<String, Path> overrides) {
    this.detector = detector;
    this.overrides = Map.copyOf(overrides);
  }

  public AgentDetector.Detection find(AgentSpec agent) {
    Path override = overrides.get(agent.id());
    if (override == null) {
      return detector.detect(agent);
    }
    // A named program that isn't there is missing, as a real one would be.
    return Files.isExecutable(override) ? new AgentDetector.Detection(agent, AgentDetector.State.READY, override, null)
        : new AgentDetector.Detection(agent, AgentDetector.State.MISSING, null, null);
  }
}
