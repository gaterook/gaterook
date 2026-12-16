package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.agents.AccountStatus;
import com.gaterook.core.development.internal.agents.AgentAccounts;
import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.agents.AgentDetector;
import com.gaterook.core.development.internal.agents.Jobs;
import com.gaterook.core.development.internal.install.AgentInstaller;
import com.gaterook.core.development.internal.install.InstallCatalog;
import com.gaterook.core.development.internal.install.ScriptFetcher;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.development.internal.session.AgentModelCatalog;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.Masker;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.UnaryOperator;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/** The install plan as the page gets it: what it says comes from the catalog and the core, nothing from the page. */
@DisabledOnOs(OS.WINDOWS)
class DevelopmentAgentsTest {

  private static final Path HOME = Path.of("/home/ada");
  private static final byte[] SCRIPT = "#!/bin/sh\necho installed\n".getBytes(StandardCharsets.UTF_8);

  /** Mutable UTC clock for verifying 12-hour cache TTL without sleeping. */
  private static final class MutableClock extends Clock {
    private final AtomicReference<Instant> now;

    MutableClock(Instant start) {
      this.now = new AtomicReference<>(start);
    }

    void advance(Duration delta) {
      now.updateAndGet(t -> t.plus(delta));
    }

    @Override
    public ZoneOffset getZone() {
      return ZoneOffset.UTC;
    }

    @Override
    public Clock withZone(java.time.ZoneId zone) {
      return this;
    }

    @Override
    public Instant instant() {
      return now.get();
    }
  }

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
  void aSignedOutAccountIsNotSuggestedForTheNextTask() {
    var spec = AgentCatalog.find("codex").orElseThrow();
    var detector = mock(AgentDetector.class);
    when(detector.detect(spec)).thenReturn(new AgentDetector.Detection(spec, AgentDetector.State.READY,
        dir.resolve("codex"), "1"));
    var account = new AgentAccounts.Account("cx_1", "codex", "Usual", null, true, true,
        null, null, null, Instant.EPOCH, 1, true);
    var accounts = mock(AgentAccounts.class);
    when(accounts.lastUsed()).thenReturn(Optional.of(account));
    var limited = new AgentAccounts.Account("cx_2", "codex", "Limited", null, false, true,
        null, null, Instant.MAX, Instant.EPOCH, 1, true);
    when(accounts.list("codex")).thenReturn(List.of(limited, account));
    when(accounts.get(account.id())).thenReturn(account);
    var status = mock(AccountStatus.class);
    when(status.check(any(), any(), any())).thenReturn(
        new AccountStatus.Result(AccountStatus.State.NOT_SIGNED_IN, null, Instant.EPOCH));
    try (var service = new DevelopmentAgents(detector, accounts, status, null, null, null, null, Map::of, dir,
        (id, removal) -> removal.run(), null)) {
      assertThat(service.lastUsedAccount()).contains(account);
      assertThat(service.mergeFallback("codex")).contains(account);
      service.checkSignIn(account.id());
      assertThat(service.lastUsedAccount()).isEmpty();
      assertThat(service.mergeFallback("codex")).isEmpty();
    }
  }

  @Test
  void onlyTheUsualCursorAccountChecksAFreshIdentityForDesktopPreferences() throws Exception {
    var spec = AgentCatalog.find("cursor").orElseThrow();
    var program = dir.resolve("cursor-agent");
    var detector = mock(AgentDetector.class);
    when(detector.detect(spec)).thenReturn(new AgentDetector.Detection(spec, AgentDetector.State.READY, program, "1"));
    var accounts = mock(AgentAccounts.class);
    when(accounts.get("usual")).thenReturn(new AgentAccounts.Account("usual", "cursor", "Usual", null, true,
        true, "stale@example.test", null, null, null, 1, true));
    when(accounts.get("isolated")).thenReturn(new AgentAccounts.Account("isolated", "cursor", "Isolated", dir, false,
        false, "stale@example.test", null, null, null, 1, true));
    when(accounts.folderFor("isolated")).thenReturn(dir);
    when(accounts.recentModels("isolated")).thenReturn(List.of("removed", "auto", ""));
    var status = mock(AccountStatus.class);
    when(status.check(spec, program, Map.of())).thenReturn(AccountStatus.Result.NOT_CHECKED);
    var catalog = mock(AgentModelCatalog.class);
    var cli = new DevelopmentAgents.ModelList(List.of(new DevelopmentAgents.ModelOption("auto", "Auto", true)), null);
    when(catalog.list(any(), any(), isNull(), any(), any())).thenAnswer(call ->
        call.<UnaryOperator<DevelopmentAgents.ModelList>>getArgument(4).apply(cli));
    var clock = new MutableClock(Instant.parse("2026-12-09T10:00:00Z"));
    var service = new DevelopmentAgents(detector, accounts, status, null, null, null, null, Map::of, dir,
        (id, removal) -> removal.run(), catalog, clock);
    try {
      Path config = switch (InstallCatalog.Os.current()) {
        case MAC -> dir.resolve("Library/Application Support");
        case LINUX -> dir.resolve(".config");
        case WINDOWS -> dir.resolve("AppData/Roaming");
      };
      var first = service.models("usual");
      assertThat(first.models()).isEqualTo(cli.models());
      assertThat(first.loadedAt()).isEqualTo(clock.instant());
      verifyNoInteractions(status);
      Files.createFile(Files.createDirectories(config.resolve("Cursor/User/globalStorage")).resolve("state.vscdb"));
      assertThat(service.models("isolated").recentModelIds()).containsExactly("auto", "");
      verifyNoInteractions(status);
      // Still within the 12-hour TTL: served from cache without re-probing.
      assertThat(service.models("usual").models()).isEqualTo(cli.models());
      verifyNoInteractions(status);
      // Explicit refresh probes again and checks fresh identity for the usual account.
      assertThat(service.models("usual", null, true).models()).isEqualTo(cli.models());
      verify(status).check(spec, program, Map.of());
    } finally {
      service.close();
    }
  }

  @Test
  void modelsAreCachedForTwelveHoursWithFreshRecentIdsAndRefreshedAfterExpiry() {
    var spec = AgentCatalog.find("codex").orElseThrow();
    var program = dir.resolve("codex");
    var detector = mock(AgentDetector.class);
    when(detector.detect(spec)).thenReturn(new AgentDetector.Detection(spec, AgentDetector.State.READY, program, "1"));
    var accounts = mock(AgentAccounts.class);
    when(accounts.get("cx_1")).thenReturn(new AgentAccounts.Account("cx_1", "codex", "Usual", null, true,
        true, null, null, null, null, 1, true));
    when(accounts.recentModels("cx_1")).thenReturn(List.of("gpt-6.2"), List.of("gpt-6.2", "gpt-6.3"));
    var catalog = mock(AgentModelCatalog.class);
    var calls = new AtomicInteger();
    when(catalog.list(any(), any(), isNull(), any(), any())).thenAnswer(call -> {
      int n = calls.incrementAndGet();
      var list = new DevelopmentAgents.ModelList(List.of(
          new DevelopmentAgents.ModelOption("gpt-6.2", "GPT-6.2", true),
          new DevelopmentAgents.ModelOption("gpt-6.3", "GPT-6.3 #" + n, false)), null);
      return call.<UnaryOperator<DevelopmentAgents.ModelList>>getArgument(4).apply(list);
    });
    var clock = new MutableClock(Instant.parse("2026-12-09T08:00:00Z"));
    var service = new DevelopmentAgents(detector, accounts, mock(AccountStatus.class), null, null, null,
        new EventBus(clock), Map::of, dir, (id, removal) -> removal.run(), catalog, clock);
    try {
      var first = service.models("cx_1");
      assertThat(calls.get()).isEqualTo(1);
      assertThat(first.loadedAt()).isEqualTo(Instant.parse("2026-12-09T08:00:00Z"));
      assertThat(first.recentModelIds()).containsExactly("gpt-6.2");

      clock.advance(Duration.ofHours(11).plusMinutes(59));
      var cached = service.models("cx_1");
      assertThat(calls.get()).isEqualTo(1);
      assertThat(cached.loadedAt()).isEqualTo(Instant.parse("2026-12-09T08:00:00Z"));
      assertThat(cached.recentModelIds()).containsExactly("gpt-6.2", "gpt-6.3");

      clock.advance(Duration.ofMinutes(1));
      var refreshed = service.models("cx_1");
      assertThat(calls.get()).isEqualTo(2);
      assertThat(refreshed.loadedAt()).isEqualTo(Instant.parse("2026-12-09T20:00:00Z"));
      assertThat(refreshed.models().get(1).label()).isEqualTo("GPT-6.3 #2");
    } finally {
      service.close();
    }
  }

  @Test
  void refreshingCodexUsesTheNewlyDetectedProgramForTheSelectedAccount() {
    var spec = AgentCatalog.find("codex").orElseThrow();
    var terminal = dir.resolve("terminal/codex");
    var desktop = dir.resolve("desktop/codex");
    var detector = mock(AgentDetector.class);
    when(detector.detect(spec)).thenReturn(new AgentDetector.Detection(spec, AgentDetector.State.READY, terminal, "0.173.0"));
    var accounts = mock(AgentAccounts.class);
    var folder = dir.resolve("work-account");
    when(accounts.get("work")).thenReturn(new AgentAccounts.Account("work", "codex", "Work", folder, false,
        false, null, null, null, null, 1, true));
    when(accounts.folderFor("work")).thenReturn(folder);
    var catalog = mock(AgentModelCatalog.class);
    when(catalog.list(any(), any(), isNull(), any(), any())).thenAnswer(call -> {
      var launch = call.getArgument(1, AgentCatalog.Launch.class);
      assertThat(launch.env().get("CODEX_HOME")).isEqualTo(folder.toString());
      String model = launch.program().equals(desktop) ? "gpt-6.3-astra" : "gpt-6.2-astra";
      return new DevelopmentAgents.ModelList(List.of(new DevelopmentAgents.ModelOption(model, model, true)), null);
    });
    try (var service = new DevelopmentAgents(detector, accounts, mock(AccountStatus.class), null, null, null,
        null, Map::of, dir, (id, removal) -> removal.run(), catalog)) {
      assertThat(service.models("work").models()).extracting(DevelopmentAgents.ModelOption::id)
          .containsExactly("gpt-6.2-astra");
      when(detector.detect(spec)).thenReturn(new AgentDetector.Detection(spec, AgentDetector.State.READY, desktop, "0.177.4"));
      assertThat(service.models("work", null, true).models()).extracting(DevelopmentAgents.ModelOption::id)
          .containsExactly("gpt-6.3-astra");
      assertThat(service.models("work").models()).extracting(DevelopmentAgents.ModelOption::id)
          .containsExactly("gpt-6.3-astra");
    }
  }

  @Test
  void failedOrEmptyModelResponsesAreNotCachedForTwelveHours() {
    var spec = AgentCatalog.find("codex").orElseThrow();
    var program = dir.resolve("codex");
    var detector = mock(AgentDetector.class);
    when(detector.detect(spec)).thenReturn(new AgentDetector.Detection(spec, AgentDetector.State.READY, program, "1"));
    var accounts = mock(AgentAccounts.class);
    when(accounts.get("cx_1")).thenReturn(new AgentAccounts.Account("cx_1", "codex", "Usual", null, true,
        true, null, null, null, null, 1, true));
    var catalog = mock(AgentModelCatalog.class);
    when(catalog.list(any(), any(), isNull(), any(), any()))
        .thenReturn(new DevelopmentAgents.ModelList(List.of(), "Codex could not list models."))
        .thenAnswer(call -> call.<UnaryOperator<DevelopmentAgents.ModelList>>getArgument(4).apply(
            new DevelopmentAgents.ModelList(List.of(new DevelopmentAgents.ModelOption("gpt-6.2", "GPT-6.2", true)), null)));
    var clock = new MutableClock(Instant.parse("2026-12-09T08:00:00Z"));
    var service = new DevelopmentAgents(detector, accounts, mock(AccountStatus.class), null, null, null,
        new EventBus(clock), Map::of, dir, (id, removal) -> removal.run(), catalog, clock);
    try {
      var failed = service.models("cx_1");
      assertThat(failed.models()).isEmpty();
      assertThat(failed.loadedAt()).isNull();

      var recovered = service.models("cx_1");
      assertThat(recovered.models()).extracting(DevelopmentAgents.ModelOption::id).containsExactly("gpt-6.2");
      assertThat(recovered.loadedAt()).isEqualTo(clock.instant());
    } finally {
      service.close();
    }
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void concurrentModelRequestsForTheSameAccountShareOneProbe(boolean refresh) throws Exception {
    var spec = AgentCatalog.find("codex").orElseThrow();
    var program = dir.resolve("codex");
    var detector = mock(AgentDetector.class);
    when(detector.detect(spec)).thenReturn(new AgentDetector.Detection(spec, AgentDetector.State.READY, program, "1"));
    var accounts = mock(AgentAccounts.class);
    when(accounts.get("cx_1")).thenReturn(new AgentAccounts.Account("cx_1", "codex", "Usual", null, true,
        true, null, null, null, null, 1, true));
    var entered = new CountDownLatch(1);
    var release = new CountDownLatch(1);
    var calls = new AtomicInteger();
    var catalog = mock(AgentModelCatalog.class);
    when(catalog.list(any(), any(), isNull(), any(), any())).thenAnswer(call -> {
      calls.incrementAndGet();
      entered.countDown();
      release.await(5, TimeUnit.SECONDS);
      return call.<UnaryOperator<DevelopmentAgents.ModelList>>getArgument(4).apply(
          new DevelopmentAgents.ModelList(List.of(new DevelopmentAgents.ModelOption("gpt-6.2", "GPT-6.2", true)), null));
    });
    var clock = new MutableClock(Instant.parse("2026-12-09T08:00:00Z"));
    var service = new DevelopmentAgents(detector, accounts, mock(AccountStatus.class), null, null, null,
        new EventBus(clock), Map::of, dir, (id, removal) -> removal.run(), catalog, clock);
    try {
      var first = java.util.concurrent.CompletableFuture.supplyAsync(() -> service.models("cx_1", null, refresh));
      assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
      var second = java.util.concurrent.CompletableFuture.supplyAsync(() -> service.models("cx_1", null, refresh));
      Thread.sleep(50);
      release.countDown();
      assertThat(first.get(5, TimeUnit.SECONDS).models()).extracting(DevelopmentAgents.ModelOption::id)
          .containsExactly("gpt-6.2");
      assertThat(second.get(5, TimeUnit.SECONDS).models()).extracting(DevelopmentAgents.ModelOption::id)
          .containsExactly("gpt-6.2");
      assertThat(calls.get()).isEqualTo(1);
      verify(detector).detect(spec);
    } finally {
      service.close();
    }
  }

  @Test
  void startupAndNewlyConnectedAgentsPreloadModelsInBackgroundAndRemovalEvictsCache() throws Exception {
    var codex = AgentCatalog.find("codex").orElseThrow();
    var claude = AgentCatalog.find("claude-code").orElseThrow();
    var codexBin = dir.resolve("codex");
    var claudeBin = dir.resolve("claude");
    var detector = mock(AgentDetector.class);
    for (var spec : AgentCatalog.all()) {
      if (spec.id().equals("codex")) {
        when(detector.detect(spec)).thenReturn(new AgentDetector.Detection(spec, AgentDetector.State.READY, codexBin, "1"));
      } else {
        when(detector.detect(spec)).thenReturn(new AgentDetector.Detection(spec, AgentDetector.State.MISSING, null, null));
      }
    }
    var cxUsual = new AgentAccounts.Account("cx_1", "codex", "Usual", null, true, true, null, null, null, null, 1, true);
    var cxWork = new AgentAccounts.Account("cx_2", "codex", "Work", dir.resolve("work"), false, false, null, null, null, null, 1, true);
    var ccUsual = new AgentAccounts.Account("cc_1", "claude-code", "Usual", null, true, true, null, null, null, null, 1, true);
    var accounts = mock(AgentAccounts.class);
    when(accounts.list("codex")).thenReturn(List.of(cxUsual));
    when(accounts.list("claude-code")).thenReturn(List.of(ccUsual));
    for (var spec : AgentCatalog.all()) {
      if (!spec.id().equals("codex") && !spec.id().equals("claude-code")) {
        when(accounts.list(spec.id())).thenReturn(List.of());
      }
    }
    when(accounts.get("cx_1")).thenReturn(cxUsual);
    when(accounts.get("cx_2")).thenReturn(cxWork);
    when(accounts.get("cc_1")).thenReturn(ccUsual);
    when(accounts.folderFor("cx_2")).thenReturn(dir.resolve("work"));
    when(accounts.add("codex", "Work")).thenReturn(cxWork);
    var status = mock(AccountStatus.class);
    when(status.check(any(), any(), any())).thenReturn(new AccountStatus.Result(AccountStatus.State.SIGNED_IN, "dev", Instant.EPOCH));
    var codexLoaded = new CountDownLatch(1);
    var workLoaded = new CountDownLatch(1);
    var claudeLoaded = new CountDownLatch(1);
    var calls = new AtomicInteger();
    var catalog = mock(AgentModelCatalog.class);
    when(catalog.list(any(), any(), isNull(), any(), any())).thenAnswer(call -> {
      calls.incrementAndGet();
      var spec = call.getArgument(0, com.gaterook.core.development.internal.agents.AgentSpec.class);
      var launch = call.getArgument(1, AgentCatalog.Launch.class);
      var id = spec.id().equals("claude-code") ? "sonnet" : "gpt-6.2";
      var res = call.<UnaryOperator<DevelopmentAgents.ModelList>>getArgument(4).apply(
          new DevelopmentAgents.ModelList(List.of(new DevelopmentAgents.ModelOption(id, id, true)), null));
      if (spec.id().equals("claude-code")) claudeLoaded.countDown();
      else if (launch.env().containsKey("CODEX_HOME")) workLoaded.countDown();
      else codexLoaded.countDown();
      return res;
    });
    var clock = new MutableClock(Instant.parse("2026-12-09T08:00:00Z"));
    var service = new DevelopmentAgents(detector, accounts, status, null, null, null,
        new EventBus(clock), Map::of, dir, (id, removal) -> removal.run(), catalog, clock);
    try {
      // 1. Startup background preload loads ready connected Codex automatically without blocking.
      service.startBackgroundPreload();
      assertThat(codexLoaded.await(5, TimeUnit.SECONDS)).isTrue();
      assertThat(service.models("cx_1").models()).extracting(DevelopmentAgents.ModelOption::id)
          .containsExactly("gpt-6.2");
      assertThat(calls.get()).isEqualTo(1);

      // 2. Adding a new account starts preloading its models immediately in the background.
      service.addAccount("codex", "Work");
      assertThat(workLoaded.await(5, TimeUnit.SECONDS)).isTrue();
      assertThat(service.models("cx_2").models()).extracting(DevelopmentAgents.ModelOption::id)
          .containsExactly("gpt-6.2");
      assertThat(calls.get()).isEqualTo(2);

      // 3. Connecting/installing a new AI IDE (detectAgain) preloads its models immediately in the background.
      when(detector.detect(claude)).thenReturn(new AgentDetector.Detection(claude, AgentDetector.State.READY, claudeBin, "1"));
      service.detectAgain("claude-code");
      assertThat(claudeLoaded.await(5, TimeUnit.SECONDS)).isTrue();
      assertThat(service.models("cc_1").models()).extracting(DevelopmentAgents.ModelOption::id)
          .containsExactly("sonnet");
      assertThat(calls.get()).isEqualTo(3);

      // 4. Removing an account evicts its cache entry.
      service.removeAccount("cx_2", 1L);
      assertThat(service.models("cx_2").models()).extracting(DevelopmentAgents.ModelOption::id)
          .containsExactly("gpt-6.2");
      assertThat(calls.get()).isEqualTo(4);
    } finally {
      service.close();
    }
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
