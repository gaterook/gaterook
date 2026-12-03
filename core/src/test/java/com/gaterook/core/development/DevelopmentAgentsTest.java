package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.agents.Jobs;
import com.gaterook.core.development.internal.install.AgentInstaller;
import com.gaterook.core.development.internal.install.InstallCatalog;
import com.gaterook.core.development.internal.install.ScriptFetcher;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.Masker;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

/** The install plan as the page gets it: what it says comes from the catalog and the core, nothing from the page. */
@DisabledOnOs(OS.WINDOWS)
class DevelopmentAgentsTest {

  private static final Path HOME = Path.of("/home/ada");
  private static final byte[] SCRIPT = "#!/bin/sh\necho installed\n".getBytes(StandardCharsets.UTF_8);

  @TempDir
  Path dir;

  private GatewayPaths paths;
  private DevelopmentAgents agents;

  @BeforeEach
  void open() {
    paths = GatewayPaths.open(dir.resolve("home"));
    InstallCatalog.Method script = new InstallCatalog.Method("install", "https://vendor.example/install.sh",
        List.of("sh"), "install.sh", Set.of("vendor.example"), Map.of(), new InstallCatalog.About(
            "curl -fsSL https://vendor.example/install.sh | sh", ".local/bin", false, null));
    InstallCatalog.Method winget = new InstallCatalog.Method("install", null, List.of("winget", "install", "--id",
        "GitHub.Copilot", "--scope", "user"), "", Set.of(), Map.of(), new InstallCatalog.About(
        "winget install GitHub.Copilot", "AppData/Local/Microsoft/WinGet/Packages", false,
        "GitHub Copilot CLI's license terms and the winget source's terms"));
    InstallCatalog catalog = new InstallCatalog(Map.of("codex", Map.of(InstallCatalog.Os.current(),
        Map.of("install", script)), "copilot", Map.of(InstallCatalog.Os.current(), Map.of("install", winget))));
    ScriptFetcher fetcher = m -> new ScriptFetcher.Fetched(SCRIPT, List.of(m.url()));
    Clock clock = Clock.systemUTC();
    AgentInstaller installer = new AgentInstaller(catalog, InstallCatalog.Os.current(), fetcher,
        name -> Optional.empty(), new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/p.json"))),
        new Jobs(Masker.standard(), new EventBus(clock), clock), paths, clock, change -> {}, () -> {}, agent -> {},
        Duration.ofSeconds(5));
    // Only the installer is used by a plan.
    agents = new DevelopmentAgents(null, null, null, null, installer, null, null, Map::of, HOME,
        (id, removal) -> removal.run(), null);
  }

  @AfterEach
  void close() {
    paths.close();
  }

  @Test
  void aScriptsPlanSaysWhereItInstallsThatItAsksForNoRightsAndIsConfirmedByTheScriptsHash() {
    DevelopmentAgents.InstallPlanView plan = agents.installPlan("codex", "install");

    assertThat(plan.script()).isTrue();
    assertThat(plan.sha256()).isEqualTo(AgentInstaller.sha256(SCRIPT));
    assertThat(plan.bytes()).isEqualTo(SCRIPT.length);
    assertThat(plan.confirmDigest()).isEqualTo(plan.sha256());
    assertThat(plan.vendorCommand()).isEqualTo("curl -fsSL https://vendor.example/install.sh | sh");
    assertThat(plan.installsTo()).isEqualTo("~/.local/bin");
    assertThat(plan.elevation()).isFalse();
    assertThat(plan.accepts()).isNull();
    assertThat(plan.osUser()).isEqualTo(System.getProperty("user.name"));
  }

  @Test
  void wingetsPlanHasNoScriptSaysWhatItAcceptsAndIsConfirmedByTheHashOfItsCommand() {
    DevelopmentAgents.InstallPlanView plan = agents.installPlan("copilot", "install");

    assertThat(plan.script()).isFalse();
    assertThat(plan.sha256()).isNull();
    assertThat(plan.bytes()).isNull();
    assertThat(plan.source()).isNull();
    assertThat(plan.confirmDigest()).isEqualTo(AgentInstaller.sha256(plan.command().getBytes(StandardCharsets.UTF_8)));
    assertThat(plan.installsTo()).isEqualTo("~/AppData/Local/Microsoft/WinGet/Packages");
    assertThat(plan.elevation()).isFalse();
    assertThat(plan.accepts()).isEqualTo("GitHub Copilot CLI's license terms and the winget source's terms");
  }
}
