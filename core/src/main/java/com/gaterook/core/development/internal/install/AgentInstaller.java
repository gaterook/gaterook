package com.gaterook.core.development.internal.install;

import com.gaterook.connectors.support.LocalPrograms;
import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.agents.AgentSpec;
import com.gaterook.core.development.internal.agents.Jobs;
import com.gaterook.core.development.internal.process.AgentProcess;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.SetupChangeRecorder.SetupChange;
import com.gaterook.core.platform.SetupChangeRecorder.What;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.Consumer;
import java.util.function.Function;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * Installs or updates an agent's program with the vendor's installer, in two steps the person sees. The <em>plan</em>
 * downloads the script (through {@link ScriptFetcher}), hashes it and keeps its bytes; it says the exact command, where
 * the script came from and its SHA-256. The <em>install</em> names the agent, the method id and that SHA-256, nothing
 * else: it runs those same bytes, written to a private folder and hashed again before they are started, with no stdin,
 * the minimal environment, a 10-minute limit that stops the whole tree and the output, masked, as a job. A digest the
 * plan didn't make (or that expired) is a 409: nothing is run. Afterwards the login shell's {@code PATH} is read
 * again and the agent detected again.
 */
public final class AgentInstaller {

  /**
   * What the person is shown before they agree. {@code script}: a script was downloaded, and {@code sha256} and
   * {@code bytes} are its own; without one ({@code winget}) they are {@code null}. {@code confirmDigest} is what the
   * install names: the script's SHA-256, or the SHA-256 of the command when there is no script, so the plan confirmed
   * is the plan run. {@code about} is the catalog's, shown only: nothing runs it.
   */
  public record Plan(String agent, String methodId, String command, boolean script, String source,
      List<String> redirects, String sha256, Long bytes, String confirmDigest, String explanation,
      InstallCatalog.About about) {}

  public static final Duration TIMEOUT = Duration.ofMinutes(10);
  private static final Duration PLAN_TTL = Duration.ofMinutes(15);
  private static final int PLANS = 16;

  private record Held(String agent, InstallCatalog.Method method, byte[] bytes, String source, Instant expires) {}

  private final InstallCatalog catalog;
  private final InstallCatalog.Os os;
  private final ScriptFetcher fetcher;
  private final Function<String, Optional<Path>> interpreters;
  private final AgentProcessLauncher launcher;
  private final Jobs jobs;
  private final Path tmp;
  private final Clock clock;
  private final Consumer<SetupChange> recorder;
  private final Runnable refresh;
  private final Consumer<String> detectAgain;
  private final Duration timeout;
  private final Map<String, Held> plans = new LinkedHashMap<>();

  public AgentInstaller(InstallCatalog catalog, InstallCatalog.Os os, ScriptFetcher fetcher,
      Function<String, Optional<Path>> interpreters, AgentProcessLauncher launcher, Jobs jobs, GatewayPaths paths,
      Clock clock, Consumer<SetupChange> recorder, Runnable refresh, Consumer<String> detectAgain, Duration timeout) {
    this.catalog = catalog;
    this.os = os;
    this.fetcher = fetcher;
    this.interpreters = interpreters;
    this.launcher = launcher;
    this.jobs = jobs;
    this.tmp = paths.tmp();
    this.clock = clock;
    this.recorder = recorder;
    this.refresh = refresh;
    this.detectAgain = detectAgain;
    this.timeout = timeout;
  }

  /** The production wiring: the vendors' installers for this system, and the real {@code PATH} refresh. */
  public static Function<String, Optional<Path>> systemInterpreters() {
    List<Path> usual = new ArrayList<>(List.of(Path.of("/bin"), Path.of("/usr/bin")));
    String root = System.getenv("SystemRoot");
    if (root != null && !root.isBlank()) {
      usual.add(Path.of(root).resolve("System32").resolve("WindowsPowerShell").resolve("v1.0"));
    }
    String local = System.getenv("LOCALAPPDATA");
    if (local != null && !local.isBlank()) {
      usual.add(Path.of(local).resolve("Microsoft").resolve("WindowsApps"));
    }
    return name -> LocalPrograms.find(name, usual);
  }

  /** The methods the person can choose for {@code agent} here: {@code install} and {@code update}, or none. */
  public List<String> methods(String agent) {
    return catalog.available(agent, os) ? List.of(InstallCatalog.INSTALL, InstallCatalog.UPDATE) : List.of();
  }

  /** Downloads and hashes the installer of {@code agent} for {@code methodId}; nothing is run. */
  public Plan plan(String agent, String methodId) {
    InstallCatalog.Method method = method(agent, methodId);
    byte[] bytes;
    List<String> urls;
    if (method.script()) {
      try {
        ScriptFetcher.Fetched fetched = fetcher.fetch(method);
        bytes = fetched.bytes();
        urls = fetched.urls();
      } catch (ScriptFetcher.FetchException e) {
        throw ProblemException.conflict("Installer not available", e.getMessage());
      }
    } else {
      bytes = method.commandText().getBytes(StandardCharsets.UTF_8);
      urls = List.of();
    }
    String digest = sha256(bytes);
    synchronized (plans) {
      plans.values().removeIf(h -> h.expires().isBefore(clock.instant()));
      while (plans.size() >= PLANS) {
        plans.remove(plans.keySet().iterator().next());
      }
      plans.put(key(agent, methodId, digest), new Held(agent, method, bytes, method.url(), clock.instant()
          .plus(PLAN_TTL)));
    }
    String name = spec(agent).name();
    String explanation = method.script()
        ? "GateRook downloaded the installer script from " + host(method.url()) + " and checked its fingerprint. "
            + "Running it makes the script download " + name + " itself, from the vendor's servers, which GateRook "
            + "doesn't check: the fingerprint below covers the script only."
        : "No script is downloaded: winget installs " + name + "'s package from its source and checks the installer "
            + "against the SHA-256 in the package's manifest.";
    return new Plan(agent, methodId, method.commandText(), method.script(), method.url(), urls,
        method.script() ? digest : null, method.script() ? (long) bytes.length : null, digest, explanation,
        method.about());
  }

  /** Runs the planned installer whose script has {@code confirmDigest}; returns the job's id. */
  public String install(String agent, String methodId, String confirmDigest) {
    InstallCatalog.Method method = method(agent, methodId);
    Held held;
    synchronized (plans) {
      held = confirmDigest == null ? null : plans.remove(key(agent, methodId, confirmDigest.toLowerCase(java.util.Locale
          .ROOT)));
    }
    if (held == null || held.expires().isBefore(clock.instant())) {
      throw ProblemException.conflict("Review the installer again", "This isn't the installer you were shown, or it "
          + "was shown too long ago. Nothing was run. Open the plan again.");
    }
    String digest = sha256(held.bytes());
    Path program = interpreters.apply(method.interpreter().getFirst()).orElseThrow(() -> ProblemException.conflict(
        "Can't run the installer", method.interpreter().getFirst() + " isn't available on this computer."));
    AgentSpec spec = spec(agent);
    String what = method.script() ? "the " + spec.name() + " installer from " + method.url() + " (SHA-256 " + digest
        + ")" : "winget for " + spec.name();
    // Without a script, the digest is the command's: it is never called a script's SHA-256.
    ObjectNode details = JsonNodeFactory.instance.objectNode().put("agent", agent).put("method", methodId)
        .put("source", method.url()).put(method.script() ? "sha256" : "planDigest", digest);
    // Fail closed: the run is recorded before it starts.
    recorder.accept(new SetupChange(What.SETTINGS, "Run " + what, null, "Started", null, null, null, null, details));

    Path folder = null;
    Jobs.Job job = jobs.start(methodId, agent);
    try {
      List<String> argv = new ArrayList<>(method.interpreter().subList(1, method.interpreter().size()));
      if (method.script()) {
        folder = tmp.resolve("install-" + Ids.next("ix_"));
        GatewayPaths.ownerOnlyDirectory(folder);
        Path file = folder.resolve(method.fileName());
        Files.write(file, held.bytes(), StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
        GatewayPaths.ownerOnlyFile(file);
        if (!sha256(Files.readAllBytes(file)).equals(digest)) {
          throw new IOException("the script on disk isn't the one that was hashed");
        }
        argv.add(file.toString());
      }
      Path scratch = folder;
      AgentProcess process = launcher.start(program, argv, folder == null ? tmp : folder, method.env());
      jobs.watch(job, process, timeout, outcome -> {
        try {
          refresh.run();
          detectAgain.accept(agent);
        } catch (RuntimeException e) {
          job.line("Couldn't look for the program again: " + e.getMessage());
        } finally {
          try {
            recorder.accept(new SetupChange(What.SETTINGS, "Ran " + what, "Started", outcome.state().id(), null,
                null, null, null, details));
          } finally {
            cleanUp(scratch);
          }
        }
      });
    } catch (IOException | RuntimeException e) {
      cleanUp(folder);
      job.line("Can't run the installer: " + e.getMessage());
      job.finish(Jobs.State.FAILED, null);
    }
    return job.id();
  }

  private InstallCatalog.Method method(String agent, String methodId) {
    spec(agent);
    if (!InstallCatalog.INSTALL.equals(methodId) && !InstallCatalog.UPDATE.equals(methodId)) {
      throw ProblemException.unprocessable("Method", "The method is install or update.", "/methodId");
    }
    return catalog.find(agent, os, methodId).orElseThrow(() -> ProblemException.unprocessable("Not available here",
        "There is no installer for this agent on this system.", "/methodId"));
  }

  private static AgentSpec spec(String agent) {
    return AgentCatalog.find(agent).orElseThrow(() -> ProblemException.notFound("Agent not found",
        "GateRook doesn't know an agent called that."));
  }

  private static String key(String agent, String methodId, String digest) {
    return agent + "|" + methodId + "|" + digest;
  }

  private static String host(String url) {
    return java.net.URI.create(url).getHost();
  }

  private static void cleanUp(Path folder) {
    if (folder == null) {
      return;
    }
    try (var files = Files.list(folder)) {
      for (Path f : files.toList()) {
        Files.deleteIfExists(f);
      }
      Files.deleteIfExists(folder);
    } catch (IOException e) {
      // A private folder with a script in it: the next start of the core clears tmp.
    }
  }

  /** The SHA-256 of {@code bytes}, as 64 lower-case hex digits. */
  public static String sha256(byte[] bytes) {
    try {
      return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }
}
