package com.gaterook.core.development.internal.agents;

import com.gaterook.connectors.support.LocalPrograms;
import com.gaterook.core.development.internal.install.InstallCatalog.Os;
import com.gaterook.core.development.internal.process.AgentProcess;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import java.io.BufferedReader;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * Finds an agent with {@link LocalPrograms} and checks its version in the same environment a run gets.
 * On macOS, Codex desktop apps can ship a newer CLI with a different account model catalog.
 */
public final class AgentDetector {

  /** What was found. {@link #id()} is what the API says. */
  public enum State {
    READY("ready"), TOO_OLD("tooOld"), MISSING("missing"), UNKNOWN("unknown");

    private final String id;

    State(String id) {
      this.id = id;
    }

    public String id() {
      return id;
    }
  }

  /** The result for one agent; {@code program} and {@code version} are {@code null} when not known. */
  public record Detection(AgentSpec agent, State state, Path program, String version) {}

  // An unversioned wrapper can still run tasks. A CLI known to be below the minimum cannot.
  private static final Comparator<Detection> CODEX_PREFERENCE = Comparator
      .comparing((Detection found) -> found.state() != State.TOO_OLD)
      .thenComparing(Detection::version, Comparator.nullsFirst(AgentDetector::compare));

  /** Finds a program by name; tests look in a folder of their own. */
  @FunctionalInterface
  public interface Finder {
    Optional<Path> find(String name);
  }

  static final Duration TIMEOUT = Duration.ofSeconds(5);
  /** A version line is short: the rest of the output is read and thrown away. */
  private static final int HEAD = 4096;
  private static final Pattern VERSION = Pattern.compile("(?<![\\d.])(\\d{1,9}(?:\\.\\d{1,9})+)(?![\\d])");

  private final Finder finder;
  private final AgentProcessLauncher launcher;
  private final Path workDir;
  private final Duration timeout;
  private final List<Path> bundledCodex;

  public AgentDetector(Finder finder, AgentProcessLauncher launcher, Path workDir, Duration timeout) {
    this(finder, launcher, workDir, timeout, List.of());
  }

  AgentDetector(Finder finder, AgentProcessLauncher launcher, Path workDir, Duration timeout, List<Path> applicationDirs) {
    this.finder = finder;
    this.launcher = launcher;
    this.workDir = workDir;
    this.timeout = timeout;
    this.bundledCodex = applicationDirs.stream().flatMap(dir -> Stream.of(
        dir.resolve("ChatGPT.app/Contents/Resources/codex-cli/bin/codex"),
        dir.resolve("Codex.app/Contents/Resources/codex"))).toList();
  }

  /** Only the production detector considers local app bundles when choosing Codex. */
  public static AgentDetector forThisComputer(AgentProcessLauncher launcher, Path workDir) {
    Path home = Path.of(System.getProperty("user.home"));
    Os os = Os.current();
    List<Path> usual = usualDirs(os == Os.WINDOWS, System.getenv(), home);
    List<Path> applicationDirs = os == Os.MAC ? List.of(Path.of("/Applications"), home.resolve("Applications")) : List.of();
    return new AgentDetector(name -> LocalPrograms.find(name, usual), launcher, workDir, TIMEOUT, applicationDirs);
  }

  /** A detector that looks only in {@code folder}: the fake agents of a development core's tests. */
  public static AgentDetector inFolder(Path folder, AgentProcessLauncher launcher, Path workDir) {
    return new AgentDetector(name -> Optional.of(folder.resolve(name)).filter(Files::isExecutable), launcher, workDir,
        TIMEOUT);
  }

  public Detection detect(AgentSpec agent) {
    var candidates = new LinkedHashSet<Path>();
    for (String name : agent.programs()) {
      Optional<Path> program = finder.find(name);
      if (program.isPresent()) {
        candidates.add(program.get());
        break;
      }
    }
    if ("codex".equals(agent.id())) {
      bundledCodex.stream().filter(Files::isRegularFile).filter(Files::isExecutable).forEach(candidates::add);
    }
    if (candidates.isEmpty()) return new Detection(agent, State.MISSING, null, null);
    if (candidates.size() == 1) return probe(agent, candidates.getFirst());

    // Check the installations together so a slow wrapper does not delay starting the other version probes.
    try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
      List<Callable<Detection>> checks = candidates.stream()
          .<Callable<Detection>>map(candidate -> () -> probe(agent, candidate)).toList();
      return executor.invokeAll(checks).stream().map(Future::resultNow)
          .reduce((first, next) -> CODEX_PREFERENCE.compare(first, next) >= 0 ? first : next).orElseThrow();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return new Detection(agent, State.UNKNOWN, candidates.getFirst(), null);
    }
  }

  private Detection probe(AgentSpec agent, Path program) {
    // Found but it doesn't start, end or answer 0: unknown.
    Answer answer = ask(launcher, program, List.of("--version"), workDir, Map.of(), timeout, HEAD);
    String version = answer != null && answer.exit() == 0 ? version(answer.text()) : null;
    if (version == null) {
      return new Detection(agent, State.UNKNOWN, program, null);
    }
    boolean old = agent.minimum() != null && !meetsMinimum(version, agent.minimum());
    return new Detection(agent, old ? State.TOO_OLD : State.READY, program, version);
  }

  /** What a program answered: its exit code and the start of what it printed, stdout and stderr together. */
  record Answer(int exit, String text) {}

  /**
   * Runs {@code program args} with no stdin and the launcher's minimal environment plus {@code env}, for
   * {@code timeout} at most. The first {@code limit} characters it prints are kept, the rest is read and thrown away.
   * {@code null} when it can't start or doesn't end in time (then it is stopped with its children).
   */
  static Answer ask(AgentProcessLauncher launcher, Path program, List<String> args, Path workDir,
      Map<String, String> env, Duration timeout, int limit) {
    AgentProcess process;
    try {
      process = launcher.start(program, args, workDir, env);
    } catch (IOException e) {
      return null;
    }
    CompletableFuture<String> head = CompletableFuture.supplyAsync(() -> head(process.output(), limit),
        task -> Thread.ofVirtual().start(task));
    try {
      Optional<Integer> exit = process.waitFor(timeout);
      if (exit.isEmpty()) {
        process.stop();
        return null;
      }
      return new Answer(exit.get(), head.get(2, TimeUnit.SECONDS));
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      process.stop();
      return null;
    } catch (java.util.concurrent.ExecutionException | java.util.concurrent.TimeoutException e) {
      process.stop();
      return null;
    }
  }

  private static String head(BufferedReader out, int limit) {
    StringBuilder text = new StringBuilder();
    char[] buffer = new char[1024];
    try {
      int n;
      while ((n = out.read(buffer)) != -1) {
        if (text.length() < limit) {
          text.append(buffer, 0, Math.min(n, limit - text.length()));
        }
      }
    } catch (IOException e) {
      // What was read counts.
    }
    return text.toString();
  }

  /** The first dotted number in {@code text} ({@code 0.162.1} in {@code codex-cli 0.162.1}), or {@code null}. */
  static String version(String text) {
    if (text == null) {
      return null;
    }
    Matcher m = VERSION.matcher(text);
    return m.find() ? m.group(1) : null;
  }

  /** Numbers compared segment by segment, a missing segment counting as 0. */
  static int compare(String a, String b) {
    String[] x = a.split("\\.");
    String[] y = b.split("\\.");
    for (int i = 0; i < Math.max(x.length, y.length); i++) {
      long p = i < x.length ? Long.parseLong(x[i]) : 0;
      long q = i < y.length ? Long.parseLong(y[i]) : 0;
      if (p != q) {
        return Long.compare(p, q);
      }
    }
    return 0;
  }

  /**
   * Whether {@code version} satisfies {@code minimum}. Same-scheme numbers use {@link #compare}. Grok Build's unified
   * CLI reports semver {@code 2.x} while Cursor's older agent used date builds ({@code 2026.05.20}): a unified
   * {@code 2.x} (or later major below a calendar year) meets a date minimum, because that CLI is the successor.
   */
  static boolean meetsMinimum(String version, String minimum) {
    if (compare(version, minimum) >= 0) {
      return true;
    }
    return dateVersion(minimum) && unifiedGrokBuild(version);
  }

  /** A Cursor-style date build: first segment looks like a year ({@code 2026.05.20}). */
  static boolean dateVersion(String version) {
    long major = major(version);
    return major >= 2020 && major <= 2099;
  }

  /**
   * Grok Build unified CLI: major {@code 2} and later, but not a calendar year (legacy Grok {@code 1.x} stays below).
   */
  static boolean unifiedGrokBuild(String version) {
    long major = major(version);
    return major >= 2 && major < 2020;
  }

  private static long major(String version) {
    int dot = version.indexOf('.');
    return Long.parseLong(dot < 0 ? version : version.substring(0, dot));
  }

  /**
   * Where the vendors' installers put a program, searched after the {@code PATH}: a desktop app doesn't inherit the
   * shell's. On Windows the login shell isn't asked, so these are all there is besides the core's own {@code PATH}.
   */
  static List<Path> usualDirs(boolean windows, Map<String, String> env, Path userHome) {
    List<Path> dirs = new ArrayList<>();
    Path profile = windows && env.get("USERPROFILE") != null ? Path.of(env.get("USERPROFILE")) : userHome;
    dirs.add(profile.resolve(".local").resolve("bin"));
    dirs.add(profile.resolve(".claude").resolve("local"));
    if (windows) {
      String local = env.get("LOCALAPPDATA");
      if (local != null && !local.isBlank()) {
        dirs.add(Path.of(local).resolve("Programs").resolve("OpenAI").resolve("Codex").resolve("bin"));
        dirs.add(Path.of(local).resolve("agy").resolve("bin"));
        dirs.add(Path.of(local).resolve("cursor-agent"));
      }
      String roaming = env.get("APPDATA");
      if (roaming != null && !roaming.isBlank()) {
        dirs.add(Path.of(roaming).resolve("npm"));
      }
    } else {
      dirs.add(Path.of("/opt/homebrew/bin"));
      dirs.add(Path.of("/usr/local/bin"));
    }
    return List.copyOf(dirs);
  }
}
