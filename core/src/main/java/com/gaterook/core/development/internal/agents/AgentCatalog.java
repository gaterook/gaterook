package com.gaterook.core.development.internal.agents;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/** The five coding agents, and what a run or a sign-in of each one needs: the program, its arguments and its variables. */
public final class AgentCatalog {

  private static final List<AgentSpec> ALL = List.of(
      new AgentSpec("claude-code", "Claude Code", List.of("claude"), "claude-stream", "CLAUDE_CONFIG_DIR",
          List.of("auth", "login", "--claudeai"), null, ".claude", null,
          // Needs -p: the stream options are "only with --print" in Claude Code 2.1.
          List.of("-p", "--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
              "--include-partial-messages", "--setting-sources=user,project,local", "--replay-user-messages"),
          // The run's plan: Claude Code 2.1 offers newer models a to-do tool only when asked, and TodoWrite (rather
          // than its task tools) reports the whole list in each call. Its session's state, which the Agent SDK reads
          // too, says whether Claude still works in the background after a turn: the run's turn ends when it is idle.
          Map.of("CLAUDE_CODE_ENABLE_TODO_TOOLS", "1", "CLAUDE_CODE_ENABLE_TASKS", "0",
              "CLAUDE_CODE_SDK_READS_SESSION_STATE", "1"), Set.of(), 0),
      new AgentSpec("codex", "Codex", List.of("codex"), "codex-app-server", "CODEX_HOME", List.of("login"), "0.136.0",
          ".codex", "CODEX_HOME", List.of("app-server"), Map.of(), Set.of(), 0),
      new AgentSpec("cursor", "Cursor", List.of("cursor-agent", "agent"), "acp", "CURSOR_CONFIG_DIR",
          List.of("login"), "2026.05.20", ".cursor", null, List.of("--disable-auto-update", "acp"), Map.of(),
          Set.of(), 0),
      new AgentSpec("copilot", "GitHub Copilot", List.of("copilot"), "acp", "COPILOT_HOME", List.of("login"),
          "1.0.88", ".copilot", null, List.of("--acp"), Map.of(), Set.of("COPILOT_ALLOW_ALL"), 0),
      new AgentSpec("antigravity", "Antigravity", List.of("agy"), "acp", null, List.of(), "1.5.15", null, null,
          // Antigravity accepts client-supplied HTTP MCP servers only in an isolated session worker.
          List.of("acp", "--process-per-session"), Map.of("AGY_CLI_DISABLE_AUTO_UPDATE", "true"), Set.of(), 1));

  private AgentCatalog() {}

  public static List<AgentSpec> all() {
    return ALL;
  }

  /** The agent with this id; empty for anything else, so an id from the renderer never reaches a path or a command. */
  public static Optional<AgentSpec> find(String id) {
    return id == null ? Optional.empty() : ALL.stream().filter(a -> a.id().equals(id)).findFirst();
  }

  /**
   * What starts a program: the program found, its arguments and the variables it needs on top of the minimal
   * environment ({@code AgentProcessLauncher}).
   */
  public record Launch(Path program, List<String> args, Map<String, String> env) {}

  /** A run of {@code agent} for the account whose folder is {@code accountFolder} ({@code null}: the vendor's default). */
  public static Launch launch(AgentSpec agent, Path program, Path accountFolder, Map<String, String> coreEnv) {
    return new Launch(program, agent.launchArgs(), env(agent, accountFolder, coreEnv));
  }

  /** The sign-in of the account: the agent's own login command, no arguments of ours beyond it. */
  public static Launch login(AgentSpec agent, Path program, Path accountFolder, Map<String, String> coreEnv) {
    Map<String, String> env = new LinkedHashMap<>(env(agent, accountFolder, coreEnv));
    agent.launchEnv().forEach(env::remove);
    return new Launch(program, new ArrayList<>(agent.loginArgs()), env);
  }

  private static Map<String, String> env(AgentSpec agent, Path accountFolder, Map<String, String> coreEnv) {
    Map<String, String> env = new LinkedHashMap<>(agent.launchEnv());
    if (agent.accountEnv() != null) {
      if (accountFolder != null) {
        env.put(agent.accountEnv(), accountFolder.toString());
      } else if (coreEnv.get(agent.accountEnv()) != null && !coreEnv.get(agent.accountEnv()).isBlank()) {
        // The usual account of a core started with the variable set (CODEX_HOME) stays where the person put it.
        env.put(agent.accountEnv(), coreEnv.get(agent.accountEnv()));
      }
    }
    agent.dropEnv().forEach(env::remove);
    return env;
  }
}
