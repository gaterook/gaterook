package com.gaterook.core.development.internal.install;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.agents.Jobs;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.SetupChangeRecorder.SetupChange;
import com.gaterook.core.platform.SetupChangeRecorder.What;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import java.util.function.Supplier;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

/** The plan is what runs: the same bytes, no stdin, a minimal environment, a time limit, a record of it. */
@DisabledOnOs(OS.WINDOWS)
class AgentInstallerTest {

  private static final String URL = "https://vendor.example/install.sh";

  @TempDir
  Path dir;

  private GatewayPaths paths;
  private Path out;
  private final AtomicInteger fetched = new AtomicInteger();
  private final AtomicReference<byte[]> script = new AtomicReference<>();
  private final List<SetupChange> changes = new CopyOnWriteArrayList<>();
  private final List<String> order = new CopyOnWriteArrayList<>();
  private final AtomicReference<Instant> now = new AtomicReference<>(Instant.parse("2026-12-02T10:00:00Z"));
  private final Clock clock = new Clock() {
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
  };
  private Jobs jobs;
  private Supplier<Map<String, String>> coreEnv = () -> Map.of("HOME", "/home/u", "GATEWAY_LAUNCH_SECRET", "launch-1",
      "AWS_SECRET_ACCESS_KEY", "aws-1", "ANTHROPIC_API_KEY", "sk-ant-1");

  @BeforeEach
  void open() throws Exception {
    paths = GatewayPaths.open(dir.resolve("home"));
    out = Files.createDirectories(dir.resolve("out"));
    jobs = new Jobs(Masker.standard(), new EventBus(clock), clock);
  }

  @AfterEach
  void close() {
    paths.close();
  }

  private void script(String body) {
    script.set(("#!/bin/sh\n" + body + "\n").getBytes(StandardCharsets.UTF_8));
  }

  private AgentInstaller installer(Duration timeout, java.util.function.Consumer<SetupChange> recorder) {
    // The vendor's command would leave a mark if anything ran it.
    InstallCatalog.About about = new InstallCatalog.About("touch " + out.resolve("vendor-command-ran"), ".local/bin",
        false, null);
    InstallCatalog.Method method = new InstallCatalog.Method("install", URL, List.of("sh"), "install.sh",
        Set.of("vendor.example"), Map.of("CODEX_NON_INTERACTIVE", "1"), about);
    InstallCatalog.Method update = new InstallCatalog.Method("update", URL, List.of("sh"), "install.sh",
        Set.of("vendor.example"), Map.of("CODEX_NON_INTERACTIVE", "1"), about);
    InstallCatalog catalog = new InstallCatalog(Map.of("codex", Map.of(InstallCatalog.Os.current(),
        Map.of("install", method, "update", update))));
    return installer(catalog, name -> Optional.of(Path.of("/bin", name)), timeout, recorder);
  }

  private AgentInstaller installer(InstallCatalog catalog, Function<String, Optional<Path>> interpreters,
      Duration timeout, java.util.function.Consumer<SetupChange> recorder) {
    ScriptFetcher fetcher = m -> {
      fetched.incrementAndGet();
      return new ScriptFetcher.Fetched(script.get(), List.of(URL));
    };
    AgentProcessLauncher launcher = new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/p.json")),
        () -> coreEnv.get(), p -> "/usr/bin:/bin", Duration.ofMillis(200));
    return new AgentInstaller(catalog, InstallCatalog.Os.current(), fetcher, interpreters, launcher, jobs, paths,
        clock, recorder, () -> order.add("refresh"), agent -> order.add("detect:" + agent), timeout);
  }

  private AgentInstaller installer() {
    return installer(Duration.ofSeconds(20), changes::add);
  }

  private Jobs.Snapshot finished(String jobId) throws Exception {
    long end = System.nanoTime() + Duration.ofSeconds(20).toNanos();
    while (jobs.running(jobId) && System.nanoTime() < end) {
      Thread.sleep(25);
    }
    return jobs.snapshot(jobId, 0);
  }

  @Test
  void thePlanShowsTheCommandTheSourceAndTheFingerprintOfTheDownloadedBytesAndRunsNothing() {
    script("echo hi > " + out.resolve("ran"));

    AgentInstaller.Plan plan = installer().plan("codex", "install");

    assertThat(plan.command()).isEqualTo("sh install.sh");
    assertThat(plan.source()).isEqualTo(URL);
    assertThat(plan.redirects()).containsExactly(URL);
    assertThat(plan.sha256()).isEqualTo(AgentInstaller.sha256(script.get())).hasSize(64);
    assertThat(plan.bytes()).isEqualTo(script.get().length);
    assertThat(plan.explanation()).contains("vendor.example").contains("itself");
    assertThat(out.resolve("ran")).doesNotExist();
    assertThat(changes).isEmpty();
  }

  @Test
  void theVendorsCommandAndFolderAreShownAndNeverRun() throws Exception {
    script("echo ran > " + out.resolve("ran"));
    AgentInstaller installer = installer();

    AgentInstaller.Plan plan = installer.plan("codex", "install");
    assertThat(plan.about().vendorCommand()).isEqualTo("touch " + out.resolve("vendor-command-ran"));
    assertThat(plan.about().installsTo()).isEqualTo(".local/bin");
    assertThat(plan.command()).isEqualTo("sh install.sh");
    // A script's plan is confirmed by the script's own SHA-256.
    assertThat(plan.script()).isTrue();
    assertThat(plan.confirmDigest()).isEqualTo(plan.sha256());

    assertThat(finished(installer.install("codex", "install", plan.confirmDigest())).state())
        .isEqualTo(Jobs.State.SUCCEEDED);
    assertThat(out.resolve("ran")).exists();
    assertThat(out.resolve("vendor-command-ran")).doesNotExist();
  }

  @Test
  void aCommandWithoutAScriptIsConfirmedByTheHashOfTheCommandWhichIsNeverCalledAScriptsAndRunsExactlyAsPlanned()
      throws Exception {
    Path winget = Files.writeString(Files.createDirectories(dir.resolve("bin")).resolve("winget"),
        "#!/bin/sh\necho \"$*\" > " + out.resolve("args") + "\n");
    winget.toFile().setExecutable(true);
    InstallCatalog.Method method = new InstallCatalog.Method("install", null, List.of("winget", "install", "--id",
        "Vendor.Agent", "--scope", "user", "--disable-interactivity"), "", Set.of(), Map.of(),
        new InstallCatalog.About("winget install Vendor.Agent", "AppData/Local/Microsoft/WinGet/Packages", false,
            "the agent's license terms and the winget source's terms"));
    AgentInstaller installer = installer(new InstallCatalog(Map.of("copilot", Map.of(InstallCatalog.Os.current(),
        Map.of("install", method)))), name -> Optional.of(winget), Duration.ofSeconds(20), changes::add);

    AgentInstaller.Plan plan = installer.plan("copilot", "install");

    assertThat(plan.script()).isFalse();
    assertThat(plan.sha256()).isNull();
    assertThat(plan.bytes()).isNull();
    assertThat(plan.source()).isNull();
    assertThat(plan.redirects()).isEmpty();
    assertThat(plan.confirmDigest()).isEqualTo(AgentInstaller.sha256(plan.command().getBytes(StandardCharsets.UTF_8)));
    assertThat(plan.explanation()).contains("No script").contains("SHA-256").contains("manifest");
    assertThat(plan.about().accepts()).isEqualTo("the agent's license terms and the winget source's terms");
    assertThat(fetched).hasValue(0);
    assertThatThrownBy(() -> installer.install("copilot", "install", null)).isInstanceOf(ProblemException.class);

    Jobs.Snapshot s = finished(installer.install("copilot", "install", plan.confirmDigest()));

    assertThat(s.state()).isEqualTo(Jobs.State.SUCCEEDED);
    assertThat(Files.readString(out.resolve("args")).strip())
        .isEqualTo("install --id Vendor.Agent --scope user --disable-interactivity");
    // The record doesn't call the command's hash a script's either.
    assertThat(changes).isNotEmpty().allSatisfy(c -> {
      assertThat(c.details().has("sha256")).isFalse();
      assertThat(c.details().path("planDigest").asString()).isEqualTo(plan.confirmDigest());
    });
  }

  @Test
  void whatRunsIsExactlyWhatWasHashedWithoutAnotherDownloadAndInAPrivateFolder() throws Exception {
    script("cat \"$0\" > " + out.resolve("copy.sh") + "\nls -ld \"$(dirname \"$0\")\" > " + out.resolve("mode")
        + "\ncat > " + out.resolve("stdin") + "\necho done");
    AgentInstaller installer = installer();
    AgentInstaller.Plan plan = installer.plan("codex", "install");

    String jobId = installer.install("codex", "install", plan.sha256());

    Jobs.Snapshot s = finished(jobId);
    assertThat(s.state()).isEqualTo(Jobs.State.SUCCEEDED);
    assertThat(AgentInstaller.sha256(Files.readAllBytes(out.resolve("copy.sh")))).isEqualTo(plan.sha256());
    assertThat(Files.readAllBytes(out.resolve("copy.sh"))).isEqualTo(script.get());
    assertThat(fetched).hasValue(1);
    assertThat(Files.readAllBytes(out.resolve("stdin"))).isEmpty();
    assertThat(Files.readString(out.resolve("mode"))).startsWith("drwx------");
    assertThat(s.lines()).extracting(Jobs.Line::text).contains("done");
    try (var left = Files.list(paths.tmp())) {
      assertThat(left.filter(p -> p.getFileName().toString().startsWith("install-"))).isEmpty();
    }
  }

  @Test
  void theScriptSeesAMinimalEnvironmentNotTheCoresSecrets() throws Exception {
    script("env > " + out.resolve("env"));
    AgentInstaller installer = installer();

    finished(installer.install("codex", "install", installer.plan("codex", "install").sha256()));

    String env = Files.readString(out.resolve("env"));
    assertThat(env).contains("CODEX_NON_INTERACTIVE=1").contains("HOME=/home/u").contains("PATH=/usr/bin:/bin")
        .doesNotContain("GATEWAY_LAUNCH_SECRET").doesNotContain("launch-1").doesNotContain("AWS_SECRET_ACCESS_KEY")
        .doesNotContain("ANTHROPIC_API_KEY").doesNotContain("sk-ant-1");
  }

  @Test
  void aVariableOfTheRealEnvironmentOutsideTheAllowlistDoesNotReachTheScript() throws Exception {
    coreEnv = System::getenv;
    List<String> outside = System.getenv().keySet().stream()
        .filter(n -> n.matches("[A-Za-z_][A-Za-z0-9_]*") && !AgentProcessLauncher.allowed(n)
            && !Set.of("PATH", "PWD", "OLDPWD", "SHLVL", "_").contains(n)).toList();
    StringBuilder body = new StringBuilder();
    for (String n : outside) {
      body.append("[ -n \"${").append(n).append("+x}\" ] && echo ").append(n).append(" >> ").append(out.resolve("leaks"))
          .append('\n');
    }
    body.append("echo ok > ").append(out.resolve("ok"));
    script(body.toString());
    AgentInstaller installer = installer();

    finished(installer.install("codex", "install", installer.plan("codex", "install").sha256()));

    assertThat(out.resolve("ok")).exists();
    assertThat(out.resolve("leaks")).doesNotExist();
  }

  @Test
  void aDigestThePlanDidNotMakeRunsNothingAndIsA409() throws Exception {
    script("echo ran > " + out.resolve("ran"));
    AgentInstaller installer = installer();
    String digest = installer.plan("codex", "install").sha256();

    for (String bad : List.of("0".repeat(64), AgentInstaller.sha256("something else".getBytes()), "", "x",
        digest.substring(1))) {
      assertThatThrownBy(() -> installer.install("codex", "install", bad)).as(bad)
          .isInstanceOfSatisfying(ProblemException.class, e -> assertThat(e.kind()).isEqualTo(
              ProblemException.Kind.CONFLICT));
    }
    assertThatThrownBy(() -> installer.install("codex", "install", null)).isInstanceOf(ProblemException.class);
    // The plan of install is not a plan of update.
    assertThatThrownBy(() -> installer.install("codex", "update", digest)).isInstanceOf(ProblemException.class);
    Thread.sleep(200);
    assertThat(out.resolve("ran")).doesNotExist();
    assertThat(changes).isEmpty();
  }

  @Test
  void aPlanIsUsedOnceAndExpires() throws Exception {
    script("echo ran >> " + out.resolve("ran"));
    AgentInstaller installer = installer();
    String digest = installer.plan("codex", "install").sha256();
    finished(installer.install("codex", "install", digest));
    assertThatThrownBy(() -> installer.install("codex", "install", digest)).isInstanceOf(ProblemException.class);

    String again = installer.plan("codex", "install").sha256();
    now.set(now.get().plus(Duration.ofMinutes(16)));
    assertThatThrownBy(() -> installer.install("codex", "install", again)).isInstanceOf(ProblemException.class);
    assertThat(Files.readAllLines(out.resolve("ran"))).hasSize(1);
  }

  @Test
  void onlyTheCatalogsAgentAndMethodIdsAreAccepted() {
    script("true");
    AgentInstaller installer = installer();

    for (String id : List.of("run", "../install", "install ", "INSTALL", "https://evil.example/x.sh", "", "sh -c id")) {
      assertThatThrownBy(() -> installer.plan("codex", id)).as(id).isInstanceOfSatisfying(ProblemException.class,
          e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.UNPROCESSABLE));
      assertThatThrownBy(() -> installer.install("codex", id, "0".repeat(64))).as(id)
          .isInstanceOf(ProblemException.class);
    }
    assertThatThrownBy(() -> installer.plan("../codex", "install")).isInstanceOfSatisfying(ProblemException.class,
        e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.NOT_FOUND));
    // An agent of the catalog with no method for this system.
    assertThatThrownBy(() -> installer.plan("cursor", "install")).isInstanceOfSatisfying(ProblemException.class,
        e -> assertThat(e.kind()).isEqualTo(ProblemException.Kind.UNPROCESSABLE));
    assertThat(fetched).hasValue(0);
    assertThat(installer.methods("codex")).containsExactly("install", "update");
    assertThat(installer.methods("cursor")).isEmpty();
  }

  @Test
  void aScriptThatRunsTooLongIsStoppedWithEverythingItStartedAndTheJobTimesOut() throws Exception {
    script("sleep 300 &\necho $! > " + out.resolve("child") + "\nwait");
    AgentInstaller installer = installer(Duration.ofMillis(700), changes::add);

    Jobs.Snapshot s = finished(installer.install("codex", "install", installer.plan("codex", "install").sha256()));

    assertThat(s.state()).isEqualTo(Jobs.State.TIMED_OUT);
    long child = Long.parseLong(Files.readString(out.resolve("child")).strip());
    assertThat(ProcessHandle.of(child).filter(ProcessHandle::isAlive)).isEmpty();
    assertThat(changes.getLast().to()).isEqualTo("timedOut");
  }

  @Test
  void theRunIsRecordedAsASettingsChangeNamingTheUrlAndTheFingerprintBeforeAndAfter() throws Exception {
    script("echo " + "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    AgentInstaller installer = installer();
    AgentInstaller.Plan plan = installer.plan("codex", "install");

    Jobs.Snapshot s = finished(installer.install("codex", "install", plan.sha256()));

    assertThat(changes).hasSize(2);
    assertThat(changes).allSatisfy(c -> {
      assertThat(c.what()).isEqualTo(What.SETTINGS);
      assertThat(c.subject()).contains(URL).contains(plan.sha256());
      assertThat(c.details().get("sha256").asString()).isEqualTo(plan.sha256());
      assertThat(c.details().get("source").asString()).isEqualTo(URL);
    });
    assertThat(changes.get(0).to()).isEqualTo("Started");
    assertThat(changes.get(1).to()).isEqualTo("succeeded");
    // What the script printed is masked in the job.
    assertThat(s.lines()).extracting(Jobs.Line::text).noneMatch(t -> t.contains("ghp_A1b2"));
  }

  @Test
  void ifTheRunCantBeRecordedNothingRuns() throws Exception {
    script("echo ran > " + out.resolve("ran"));
    AgentInstaller installer = installer(Duration.ofSeconds(20), c -> {
      throw new IllegalStateException("the record can't be written");
    });
    String digest = installer.plan("codex", "install").sha256();

    assertThatThrownBy(() -> installer.install("codex", "install", digest)).isInstanceOf(
        IllegalStateException.class);
    Thread.sleep(200);
    assertThat(out.resolve("ran")).doesNotExist();
  }

  @Test
  void afterTheRunThePathIsReadAgainAndTheAgentIsDetectedAgainInThatOrder() throws Exception {
    script("exit 4");
    AgentInstaller installer = installer();

    Jobs.Snapshot s = finished(installer.install("codex", "install", installer.plan("codex", "install").sha256()));

    assertThat(s.state()).isEqualTo(Jobs.State.FAILED);
    assertThat(s.exitCode()).isEqualTo(4);
    assertThat(order).containsExactly("refresh", "detect:codex");
    assertThat(new ArrayList<>(changes).getLast().to()).isEqualTo("failed");
  }
}
