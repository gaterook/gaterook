package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.internal.agents.AgentDetector;
import com.gaterook.core.development.internal.agents.AgentSpec;
import com.gaterook.core.development.internal.git.GitRunner;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * The program a run starts: the one the detector finds on this computer. A development core may name a program per
 * agent instead ({@code gateway.development.test-program.<agent>}, honoured only in development, never in a release),
 * so tests run a fake agent.
 */
public final class RunPrograms {

  private final AgentDetector detector;
  private final Map<String, Path> overrides;
  /** What {@link #recent} found able to run, by agent. */
  private final Map<String, Found> found = new ConcurrentHashMap<>();

  public RunPrograms(AgentDetector detector, Map<String, Path> overrides) {
    this.detector = detector;
    this.overrides = Map.copyOf(overrides);
  }

  /** Use the local GitHub CLI account, never a ticket system's token. */
  public GitRunner gitHubCli() {
    Path override = overrides.get("gh");
    return override == null ? GitRunner.forProgram("gh").orElse(null) : new GitRunner(override, System::getenv);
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

  /**
   * The program as a preview of a run finds it: what this found able to run less than {@code reuse} before {@code now}
   * while that program file is still there, unchanged, since asking a program its version takes a second or more;
   * else {@link #find}. A program missing or too old is looked for every time, so an install shows at once. A run's
   * start finds its program again.
   */
  public AgentDetector.Detection recent(AgentSpec agent, Instant now, Duration reuse) {
    Found known = found.get(agent.id());
    if (known != null && !now.isBefore(known.at()) && now.isBefore(known.at().plus(reuse))
        && known.changed().equals(changed(known.detection().program()))) {
      return known.detection();
    }
    AgentDetector.Detection detection = find(agent);
    FileTime changed = runnable(detection) ? changed(detection.program()) : null;
    if (changed != null) {
      found.put(agent.id(), new Found(detection, now, changed));
    } else {
      found.remove(agent.id());
    }
    return detection;
  }

  private static boolean runnable(AgentDetector.Detection detection) {
    return detection.program() != null && detection.state() != AgentDetector.State.MISSING
        && detection.state() != AgentDetector.State.TOO_OLD;
  }

  /** When the program file was last changed, or null when that can't be read (it is gone). */
  private static FileTime changed(Path program) {
    try {
      return Files.getLastModifiedTime(program);
    } catch (IOException | RuntimeException e) {
      return null;
    }
  }

  /** A program found able to run at {@code at}, and when its file was last changed then. */
  private record Found(AgentDetector.Detection detection, Instant at, FileTime changed) {}
}
