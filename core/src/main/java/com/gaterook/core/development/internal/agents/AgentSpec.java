package com.gaterook.core.development.internal.agents;

import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * One coding agent GateRook knows: fixed in the code, never from the renderer or a file.
 *
 * @param programs     program names to look for, in order ({@code cursor-agent}, then {@code agent})
 * @param protocol     how a run talks to it: {@code claude-stream}, {@code codex-app-server} or {@code acp}
 * @param accountEnv   the variable that points the program at an account's folder, or {@code null} when the program
 *                     keeps one sign-in per computer (Antigravity: the OS keyring)
 * @param loginArgs    arguments of the program that sign in; empty when the sign-in is interactive
 * @param minimum      the oldest version a run supports, or {@code null}
 * @param folderName   the vendor's folder under the user's home ({@code .claude}); {@code null} without one
 * @param folderEnv    a variable that moves that folder ({@code CODEX_HOME}), or {@code null}
 * @param launchArgs   arguments of a run
 * @param launchEnv    variables a run always has
 * @param dropEnv      variables a run never has, whatever the core was started with
 * @param maxAccounts  how many accounts the program can keep; 0 for no limit
 */
public record AgentSpec(String id, String name, List<String> programs, String protocol, String accountEnv,
    List<String> loginArgs, String minimum, String folderName, String folderEnv, List<String> launchArgs,
    Map<String, String> launchEnv, Set<String> dropEnv, int maxAccounts) {

  public AgentSpec {
    programs = List.copyOf(programs);
    loginArgs = List.copyOf(loginArgs);
    launchArgs = List.copyOf(launchArgs);
    launchEnv = Map.copyOf(launchEnv);
    dropEnv = Set.copyOf(dropEnv);
  }

  /** Whether signing in needs a terminal: GateRook can't run it without one. */
  public boolean interactiveLogin() {
    return loginArgs.isEmpty();
  }

  /** The sign-in as a person types it. */
  public String loginCommand() {
    return interactiveLogin() ? programs.getFirst() : programs.getFirst() + " " + String.join(" ", loginArgs);
  }

  /** The folder the program uses when nothing says otherwise, or {@code null} for an agent without one. */
  public Path usualFolder(Path userHome, Map<String, String> env) {
    if (folderEnv != null) {
      String moved = env.get(folderEnv);
      if (moved != null && !moved.isBlank()) {
        return Path.of(moved);
      }
    }
    return folderName == null ? null : userHome.resolve(folderName);
  }
}
