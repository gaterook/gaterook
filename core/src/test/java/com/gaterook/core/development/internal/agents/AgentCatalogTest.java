package com.gaterook.core.development.internal.agents;

import static org.assertj.core.api.Assertions.assertThat;

import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** The five agents, fixed: what each is called, signs in with and starts with, per account. */
class AgentCatalogTest {

  private static final Path HOME = Path.of("/home/u");

  @Test
  void theCatalogHasTheFiveAgentsInAFixedOrder() {
    assertThat(AgentCatalog.all()).extracting(AgentSpec::id)
        .containsExactly("claude-code", "codex", "cursor", "copilot", "antigravity");
    assertThat(AgentCatalog.find("codex")).isPresent();
    assertThat(AgentCatalog.find("../codex")).isEmpty();
    assertThat(AgentCatalog.find(null)).isEmpty();
  }

  @Test
  void eachAgentHasItsProgramsProtocolAccountVariableLoginAndMinimum() {
    AgentSpec claude = AgentCatalog.find("claude-code").orElseThrow();
    assertThat(claude.programs()).containsExactly("claude");
    assertThat(claude.protocol()).isEqualTo("claude-stream");
    assertThat(claude.accountEnv()).isEqualTo("CLAUDE_CONFIG_DIR");
    assertThat(claude.loginCommand()).isEqualTo("claude auth login --claudeai");
    assertThat(claude.minimum()).isNull();

    AgentSpec codex = AgentCatalog.find("codex").orElseThrow();
    assertThat(codex.protocol()).isEqualTo("codex-app-server");
    assertThat(codex.accountEnv()).isEqualTo("CODEX_HOME");
    assertThat(codex.loginCommand()).isEqualTo("codex login");
    assertThat(codex.minimum()).isEqualTo("0.136.0");

    AgentSpec cursor = AgentCatalog.find("cursor").orElseThrow();
    assertThat(cursor.programs()).containsExactly("cursor-agent", "agent");
    assertThat(cursor.protocol()).isEqualTo("acp");
    assertThat(cursor.accountEnv()).isEqualTo("CURSOR_CONFIG_DIR");
    assertThat(cursor.loginCommand()).isEqualTo("cursor-agent login");
    assertThat(cursor.minimum()).isEqualTo("2026.05.20");

    AgentSpec agy = AgentCatalog.find("antigravity").orElseThrow();
    assertThat(agy.programs()).containsExactly("agy");
    assertThat(agy.accountEnv()).isNull();
    assertThat(agy.maxAccounts()).isEqualTo(1);
    assertThat(agy.interactiveLogin()).isTrue();
    // Older versions misbehave over ACP.
    assertThat(agy.minimum()).isEqualTo("1.5.15");

    AgentSpec copilot = AgentCatalog.find("copilot").orElseThrow();
    assertThat(copilot.accountEnv()).isEqualTo("COPILOT_HOME");
    assertThat(copilot.loginCommand()).isEqualTo("copilot login");
    assertThat(copilot.minimum()).isEqualTo("1.0.88");
    assertThat(AgentCatalog.all().stream().filter(a -> a.maxAccounts() == 1)).hasSize(1);
  }

  @Test
  void theUsualFolderIsTheVendorsDefaultAndCodexHomeWinsWhenSet() {
    assertThat(AgentCatalog.find("claude-code").orElseThrow().usualFolder(HOME, Map.of()))
        .isEqualTo(HOME.resolve(".claude"));
    assertThat(AgentCatalog.find("codex").orElseThrow().usualFolder(HOME, Map.of())).isEqualTo(HOME.resolve(".codex"));
    assertThat(AgentCatalog.find("codex").orElseThrow().usualFolder(HOME, Map.of("CODEX_HOME", "/data/codex")))
        .isEqualTo(Path.of("/data/codex"));
    assertThat(AgentCatalog.find("cursor").orElseThrow().usualFolder(HOME, Map.of())).isEqualTo(HOME.resolve(".cursor"));
    assertThat(AgentCatalog.find("copilot").orElseThrow().usualFolder(HOME, Map.of()))
        .isEqualTo(HOME.resolve(".copilot"));
    assertThat(AgentCatalog.find("antigravity").orElseThrow().usualFolder(HOME, Map.of())).isNull();
  }

  @Test
  void aLaunchHasTheProgramTheAgentsArgumentsAndTheAccountsFolderInItsVariable() {
    Path program = Path.of("/bin/codex");
    AgentCatalog.Launch work = AgentCatalog.launch(AgentCatalog.find("codex").orElseThrow(), program,
        Path.of("/gw/agents/codex/work"), Map.of());
    assertThat(work.program()).isEqualTo(program);
    assertThat(work.args()).containsExactly("app-server");
    assertThat(work.env()).containsExactly(Map.entry("CODEX_HOME", "/gw/agents/codex/work"));

    AgentCatalog.Launch cursor = AgentCatalog.launch(AgentCatalog.find("cursor").orElseThrow(), program,
        Path.of("/gw/agents/cursor/a"), Map.of());
    assertThat(cursor.args()).containsExactly("--disable-auto-update", "acp");
    assertThat(cursor.env()).containsEntry("CURSOR_CONFIG_DIR", "/gw/agents/cursor/a");

    AgentCatalog.Launch agy = AgentCatalog.launch(AgentCatalog.find("antigravity").orElseThrow(), program, null,
        Map.of());
    assertThat(agy.args()).containsExactly("acp", "--process-per-session");
    assertThat(agy.env()).containsExactly(Map.entry("AGY_CLI_DISABLE_AUTO_UPDATE", "true"));

    AgentCatalog.Launch claude = AgentCatalog.launch(AgentCatalog.find("claude-code").orElseThrow(), program,
        Path.of("/gw/agents/claude-code/x"), Map.of());
    assertThat(claude.args()).contains("-p", "--output-format", "stream-json", "--input-format");
    // Whatever the model, Claude Code has TodoWrite to report the run's plan with, and it says when its session is
    // idle, so a run knows whether Claude still works in the background after its turn.
    assertThat(claude.env()).containsEntry("CLAUDE_CODE_ENABLE_TODO_TOOLS", "1")
        .containsEntry("CLAUDE_CODE_ENABLE_TASKS", "0").containsEntry("CLAUDE_CODE_SDK_READS_SESSION_STATE", "1")
        .containsEntry("CLAUDE_CONFIG_DIR", "/gw/agents/claude-code/x");
  }

  @Test
  void theUsualAccountSetsNoVariableUnlessTheCoreWasStartedWithOne() {
    AgentSpec codex = AgentCatalog.find("codex").orElseThrow();
    assertThat(AgentCatalog.launch(codex, Path.of("/bin/codex"), null, Map.of()).env()).isEmpty();
    assertThat(AgentCatalog.launch(codex, Path.of("/bin/codex"), null, Map.of("CODEX_HOME", "/data/codex")).env())
        .containsExactly(Map.entry("CODEX_HOME", "/data/codex"));
  }

  @Test
  void copilotNeverGetsCopilotAllowAllWhateverTheCoreHad() {
    AgentSpec copilot = AgentCatalog.find("copilot").orElseThrow();
    AgentCatalog.Launch launch = AgentCatalog.launch(copilot, Path.of("/bin/copilot"), Path.of("/gw/agents/copilot/w"),
        Map.of("COPILOT_ALLOW_ALL", "1"));
    assertThat(launch.args()).containsExactly("--acp");
    assertThat(launch.env()).doesNotContainKey("COPILOT_ALLOW_ALL").containsEntry("COPILOT_HOME", "/gw/agents/copilot/w");
    assertThat(copilot.dropEnv()).containsExactly("COPILOT_ALLOW_ALL");
  }

  @Test
  void aLoginRunsTheLoginCommandWithTheAccountsVariable() {
    AgentSpec claude = AgentCatalog.find("claude-code").orElseThrow();
    AgentCatalog.Launch login = AgentCatalog.login(claude, Path.of("/bin/claude"), Path.of("/gw/agents/claude-code/w"),
        Map.of());
    assertThat(login.args()).containsExactly("auth", "login", "--claudeai");
    assertThat(login.env()).containsEntry("CLAUDE_CONFIG_DIR", "/gw/agents/claude-code/w")
        .doesNotContainKey("CLAUDE_CODE_SDK_READS_SESSION_STATE");
    assertThat(List.of("codex", "cursor", "copilot")).allSatisfy(id -> assertThat(
        AgentCatalog.login(AgentCatalog.find(id).orElseThrow(), Path.of("/bin/x"), null, Map.of()).args())
            .isNotEmpty());
  }
}
