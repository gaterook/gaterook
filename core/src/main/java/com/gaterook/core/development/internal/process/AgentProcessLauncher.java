package com.gaterook.core.development.internal.process;

import com.gaterook.connectors.support.LocalPrograms;
import java.io.IOException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;
import java.util.function.Supplier;

/**
 * The one way a coding agent's program or an installer is started: an argv (never a shell line), a working folder, no
 * stdin, and an environment that is an allowlist. Of the core's environment a program gets what it needs to run and
 * reach the network ({@link #allowed}): home, user, locale, temporary folder, the shell and terminal names, the SSH
 * agent socket, {@code XDG_*}, the proxies and CA files, on Linux the desktop session (display and D-Bus, so a
 * sign-in can open the browser and reach the keyring), and on Windows the folders the system sets. {@code PATH} is
 * the login shell's. Nothing else passes: not the launch secret, not a cloud or API key the core was started with.
 * What the program must have beyond that (its account folder) is passed explicitly by the caller.
 */
public final class AgentProcessLauncher {

  /** Names of the core's environment a program keeps, compared ignoring case as Windows does. */
  private static final Set<String> NAMES = Set.of("HOME", "USER", "LOGNAME", "USERNAME", "SHELL", "TERM", "TMPDIR",
      "TMP", "TEMP", "TZ", "LANG", "SSH_AUTH_SOCK", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ALL_PROXY",
      "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY",
      "DBUS_SESSION_BUS_ADDRESS", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
      "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC",
      "PATHEXT");

  private static final Set<String> WORKER_ENV = Set.of("HOME", "USER", "LOGNAME", "USERNAME", "USERPROFILE",
      "XDG_DATA_HOME", "XDG_CONFIG_HOME", "LANG", "TZ", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
      "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT");

  private final ProcessReaper reaper;
  private final Supplier<Map<String, String>> coreEnv;
  private final Function<Path, String> path;
  private final Duration grace;

  /** For tests and the production constructor: where the environment and {@code PATH} come from. */
  public AgentProcessLauncher(ProcessReaper reaper, Supplier<Map<String, String>> coreEnv,
      Function<Path, String> path, Duration grace) {
    this.reaper = reaper;
    this.coreEnv = coreEnv;
    this.path = path;
    this.grace = grace;
  }

  public AgentProcessLauncher(ProcessReaper reaper) {
    this(reaper, System::getenv, program -> {
      LocalPrograms.loginShellDirs();
      return LocalPrograms.pathFor(program);
    }, Duration.ofSeconds(3));
  }

  /** Whether the core's variable {@code name} passes to a program. */
  public static boolean allowed(String name) {
    String n = name.toUpperCase(Locale.ROOT);
    return NAMES.contains(n) || n.startsWith("LC_") || n.startsWith("XDG_");
  }

  /** The environment of a program: the allowed variables of {@code core}, {@code PATH}, then {@code explicit}. */
  static Map<String, String> environment(Map<String, String> core, String path, Map<String, String> explicit) {
    Map<String, String> env = new HashMap<>();
    core.forEach((name, value) -> {
      if (allowed(name)) {
        env.put(name, value);
      }
    });
    env.put("PATH", path);
    env.putAll(explicit);
    return env;
  }

  /**
   * Starts {@code program} with {@code args} in {@code workDir}.
   *
   * @param explicit what the caller sets on top ({@code CODEX_HOME} of an account); never from the renderer
   */
  public AgentProcess start(Path program, List<String> args, Path workDir, Map<String, String> explicit)
      throws IOException {
    List<String> argv = new java.util.ArrayList<>();
    argv.add(program.toString());
    argv.addAll(args);
    ProcessBuilder pb = new ProcessBuilder(argv).directory(workDir.toFile()).redirectErrorStream(true);
    Map<String, String> env = pb.environment();
    env.clear();
    env.putAll(environment(coreEnv.get(), path.apply(program), explicit));
    Process p = pb.start();
    try {
      p.getOutputStream().close();
      reaper.record(p.toHandle());
    } catch (IOException | RuntimeException e) {
      ProcessReaper.stopTree(p.toHandle(), Duration.ZERO);
      throw e;
    }
    return new AgentProcess(p, reaper, grace);
  }

  /**
   * Starts a conversation program: its standard input and output carry the protocol and its error output is kept
   * apart ({@link PipedProcess}). The argv, folder and environment rules are those of {@link #start}.
   *
   * @param explicit what the caller sets on top (an account's folder variable); never from the renderer
   */
  public PipedProcess startPiped(Path program, List<String> args, Path workDir, Map<String, String> explicit)
      throws IOException {
    return piped(program, args, workDir, environment(coreEnv.get(), path.apply(program), explicit));
  }

  /** A delegated coding process gets the selected account and system folders without proxies, session sockets,
   * credential variables or custom shell initialization from the coordinator. */
  public PipedProcess startWorkerPiped(Path program, List<String> args, Path workDir, Map<String, String> explicit)
      throws IOException {
    var env = new HashMap<String, String>();
    coreEnv.get().forEach((name, value) -> {
      if (WORKER_ENV.contains(name.toUpperCase(Locale.ROOT))) env.put(name, value);
    });
    env.put("PATH", path.apply(program));
    env.putAll(explicit);
    return piped(program, args, workDir, env);
  }

  private PipedProcess piped(Path program, List<String> args, Path workDir, Map<String, String> environment)
      throws IOException {
    List<String> argv = new java.util.ArrayList<>();
    argv.add(program.toString());
    argv.addAll(args);
    ProcessBuilder pb = new ProcessBuilder(argv).directory(workDir.toFile());
    Map<String, String> env = pb.environment();
    env.clear();
    env.putAll(environment);
    Process p = pb.start();
    try {
      reaper.record(p.toHandle());
    } catch (RuntimeException e) {
      ProcessReaper.stopTree(p.toHandle(), Duration.ZERO);
      throw e;
    }
    return new PipedProcess(p, reaper, grace);
  }
}
