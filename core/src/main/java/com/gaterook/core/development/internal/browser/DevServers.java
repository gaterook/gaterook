package com.gaterook.core.development.internal.browser;

import com.gaterook.connectors.support.LocalPrograms;
import com.gaterook.core.development.BrowserHost.Failure;
import com.gaterook.core.development.internal.process.AgentProcess;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import java.io.BufferedReader;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Function;
import java.util.regex.Pattern;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The dev servers of the runs' browsers (docs/coding-agents.md §6.8): an entry of the {@link #FILE} of the worktree, or
 * of each repository of a run that has several, in Claude Desktop's format, started as the agents' own programs are
 * ({@link AgentProcessLauncher}: an argv, an allowlisted environment), its newest output kept to read back, and
 * stopped with the run's browser or the core. A server's {@link View} is part of the run browser's view, so its binding
 * hint is registered here: another module may not name a type of this package.
 */
@Service
@RegisterReflectionForBinding(DevServers.View.class)
public final class DevServers implements DisposableBean {

  public static final String FILE = ".claude/launch.json";
  /** Servers that run at once, per run and in all. */
  static final int PER_RUN = 4;
  static final int ALL = 8;
  /** Ended servers a run keeps listed. */
  private static final int ENDED = 10;
  /** What a server keeps of its output: the newest lines, each cut. */
  private static final int LINES = 1_000;
  private static final int LINE = 2_000;
  private static final long FILE_BYTES = 64 * 1024;
  private static final Pattern ANSI = Pattern.compile("\u001B\\[[0-9;?]*[ -/]*[@-~]");
  private static final Pattern ERROR = Pattern.compile("(?i)error|exception|failed|fatal");
  private static final Pattern NAME = Pattern.compile("[A-Za-z_][A-Za-z0-9_]{0,63}");
  private static final Pattern PORT_ARG = Pattern.compile("--port=(\\d{1,5})");
  private static final String WORKSPACE = "${workspaceFolder}";
  private static final JsonMapper JSON = JsonMapper.builder().build();

  private final AgentProcessLauncher launcher;
  private final Function<String, Optional<Path>> programs;
  private final Duration ready;
  private final Map<String, List<Server>> runs = new LinkedHashMap<>();
  private final AtomicInteger ids = new AtomicInteger();

  @Autowired
  public DevServers(AgentProcessLauncher launcher) {
    this(launcher, name -> LocalPrograms.find(name, List.of()), Duration.ofSeconds(90));
  }

  /** For tests: where programs are found, and how long a server has to listen. */
  public DevServers(AgentProcessLauncher launcher, Function<String, Optional<Path>> programs, Duration ready) {
    this.launcher = launcher;
    this.programs = programs;
    this.ready = ready;
  }

  /**
   * An entry of a file: the argv, the folder it runs in, what it adds to the environment, the port it listens on, the
   * address its page opens at, and the file, relative to the run's worktree. An entry with an address and no command
   * names a server that runs elsewhere.
   */
  public record Entry(String name, List<String> command, Path cwd, Map<String, String> env, int port, String url,
      Path source) {}

  /** A server as the person and the agent see it: starting, running or ended, with its exit code once ended. */
  public record View(String id, String name, int port, String url, String state, Integer exitCode) {

    @Override
    public String toString() {
      return id + ": " + name + " on port " + port + ", " + state + (exitCode == null ? "" : " (exit code "
          + exitCode + ")");
    }
  }

  private static final class Server {
    private final String id;
    private final Entry entry;
    private final AgentProcess process;
    private final Deque<String> lines = new ArrayDeque<>();
    private volatile boolean listening;

    private Server(String id, Entry entry, AgentProcess process) {
      this.id = id;
      this.entry = entry;
      this.process = process;
    }

    private View view() {
      Integer exit = null;
      if (!process.alive()) {
        try {
          exit = process.waitFor(Duration.ZERO).orElse(null);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
        }
      }
      return new View(id, entry.name(), entry.port(), entry.url(), process.alive() ? listening ? "running"
          : "starting" : "ended", exit);
    }

    private List<String> tail(int n) {
      synchronized (lines) {
        List<String> all = List.copyOf(lines);
        return all.subList(Math.max(0, all.size() - n), all.size());
      }
    }
  }

  /**
   * The entry {@code name} of the run's {@link #FILE}: the worktree's, or each repository's when the run has several.
   * Then an entry's name ends with its repository's folder in parentheses, such as {@code web (api)}, its plain name
   * serves while only one repository has it, and {@code ${workspaceFolder}}, a relative {@code cwd} and the folder a
   * server runs in by default are its repository's.
   *
   * @param repositories the run's repositories: the worktree itself, or the repositories of a workspace
   * @throws Failure when no file is there or one can't be read, or no entry or several have that name
   */
  public static Entry entry(Path worktree, List<Path> repositories, String name) {
    Path top;
    try {
      top = worktree.toRealPath();
    } catch (IOException e) {
      throw new Failure("unavailable", "The run's worktree isn't there.");
    }
    boolean several = repositories.size() > 1;
    record Found(Path repository, JsonNode config, String shown) {}
    List<Found> plain = new ArrayList<>();
    List<String> names = new ArrayList<>();
    Failure unreadable = null;
    boolean any = false;
    for (Path r : repositories) {
      Path repository;
      try {
        repository = r.toRealPath();
      } catch (IOException e) {
        continue;
      }
      Path file = repository.resolve(FILE);
      if (!Files.isRegularFile(file)) {
        continue;
      }
      any = true;
      JsonNode list;
      try {
        list = configurations(file, top.relativize(file).toString());
      } catch (Failure f) {
        // The other repositories' entries still serve; this file is reported when none of them is the one.
        unreadable = unreadable == null ? f : unreadable;
        continue;
      }
      String folder = several ? top.relativize(repository).toString() : null;
      for (JsonNode c : list) {
        String n = c.path("name").asString("");
        String shown = folder == null ? n : n + " (" + folder + ")";
        if (shown.equals(name)) {
          return parse(top, repository, c, shown);
        }
        if (n.equals(name) && plain.stream().noneMatch(p -> p.shown().equals(shown))) {
          plain.add(new Found(repository, c, shown));
        }
        if (names.size() < 20) {
          names.add(shown);
        }
      }
    }
    if (plain.size() == 1) {
      return parse(top, plain.getFirst().repository(), plain.getFirst().config(), plain.getFirst().shown());
    }
    if (plain.size() > 1) {
      throw new Failure("name_ambiguous", "Several repositories name a dev server " + name + ". Give its full name: "
          + String.join(", ", plain.stream().map(Found::shown).toList()) + ".");
    }
    if (unreadable != null) {
      throw unreadable;
    }
    if (!any) {
      throw new Failure("launch_config_missing", (several ? "No repository of the run has a " : "The worktree has no ")
          + FILE + ". It lists dev servers by name, such as {\"version\":\"0.0.1\",\"configurations\":[{\"name\":"
          + "\"web\",\"runtimeExecutable\":\"npm\",\"runtimeArgs\":[\"run\",\"dev\"],\"port\":5173}]}.");
    }
    throw new Failure("name_not_found", "No configuration of " + FILE + " is named " + name + "."
        + (names.isEmpty() ? "" : " Names: " + String.join(", ", names) + "."));
  }

  /** The configurations of {@code file}, which a message calls {@code shown}. */
  private static JsonNode configurations(Path file, String shown) {
    JsonNode root;
    try {
      if (Files.size(file) > FILE_BYTES) {
        throw invalid(shown, "it is over 64 KiB");
      }
      root = JSON.readTree(Files.readString(file));
    } catch (IOException | JacksonException e) {
      throw invalid(shown, "GateRook can't read it as JSON");
    }
    JsonNode list = root.path("configurations");
    if (!list.isArray()) {
      throw invalid(shown, "it has no configurations array");
    }
    return list;
  }

  /**
   * Entry {@code c}, called {@code name}, of the file of the repository {@code root}: its server runs in a folder of
   * the run's worktree {@code top}.
   */
  private static Entry parse(Path top, Path root, JsonNode c, String name) {
    List<String> command = new ArrayList<>();
    String runtime = text(c, "runtimeExecutable", root);
    String program = text(c, "program", root);
    if (runtime != null) {
      command.add(runtime);
      command.addAll(texts(c, "runtimeArgs", root));
    } else if (program != null) {
      command.add("node");
    }
    if (program != null) {
      command.add(program);
    }
    command.addAll(texts(c, "args", root));
    if (command.size() > 100) {
      throw invalid(name + " has over 100 arguments");
    }
    String url = text(c, "url", root);
    String site = url == null ? null : Sites.of(url).orElseThrow(() -> invalid("the url of " + name + " isn't an "
        + "http or https address"));
    if (command.isEmpty() && url == null) {
      throw invalid(name + " names no runtimeExecutable, program or url");
    }
    Map<String, String> env = env(c.path("env"), name);
    int port = port(c, site, env, command, name);
    String cwd = text(c, "cwd", root);
    Path folder = cwd == null ? root : root.resolve(cwd).normalize();
    if (!Files.isDirectory(folder)) {
      throw new Failure("launch_cwd_missing", "The folder " + cwd + " of " + name + " isn't there.");
    }
    try {
      folder = folder.toRealPath();
    } catch (IOException e) {
      throw new Failure("launch_cwd_missing", "The folder " + cwd + " of " + name + " isn't there.");
    }
    if (!folder.startsWith(top)) {
      throw new Failure("outside_worktree", "A dev server runs in the run's worktree: the cwd of " + name + " must be "
          + "a folder in it.");
    }
    return new Entry(name, List.copyOf(command), folder, env, port, url != null ? url.strip()
        : "http://localhost:" + port + "/", top.relativize(root.resolve(FILE)));
  }

  /** The port: {@code port}, else the address's, else {@code PORT}, else {@code --port} or {@code -p}, else 3000. */
  private static int port(JsonNode c, String site, Map<String, String> env, List<String> command, String name) {
    String found = null;
    if (c.has("port")) {
      found = c.get("port").isIntegralNumber() && c.get("port").canConvertToInt()
          ? String.valueOf(c.get("port").asInt()) : "";
    } else if (site != null) {
      found = String.valueOf(Sites.port(site));
    } else if (env.containsKey("PORT")) {
      found = env.get("PORT");
    } else {
      for (int i = 0; i < command.size() && found == null; i++) {
        String a = command.get(i);
        var m = PORT_ARG.matcher(a);
        if (m.matches()) {
          found = m.group(1);
        } else if ((a.equals("--port") || a.equals("-p")) && i + 1 < command.size()) {
          found = command.get(i + 1);
        }
      }
    }
    if (found == null) {
      return 3000;
    }
    try {
      int port = Integer.parseInt(found.strip());
      if (port >= 1 && port <= 65_535) {
        return port;
      }
    } catch (NumberFormatException e) {
      // Not a number: refused below.
    }
    throw invalid("the port of " + name + " isn't a number from 1 to 65535");
  }

  private static Map<String, String> env(JsonNode env, String name) {
    Map<String, String> out = new LinkedHashMap<>();
    if (env.isMissingNode() || env.isNull()) {
      return out;
    }
    if (!env.isObject() || env.size() > 50) {
      throw invalid("the env of " + name + " must be an object of at most 50 names");
    }
    for (var e : env.properties()) {
      if (!NAME.matcher(e.getKey()).matches() || !e.getValue().isString() || e.getValue().asString().length() > 4096) {
        throw invalid("the env of " + name + " holds names and text values only");
      }
      out.put(e.getKey(), e.getValue().asString());
    }
    return out;
  }

  private static String text(JsonNode c, String field, Path root) {
    JsonNode v = c.path(field);
    if (v.isMissingNode() || v.isNull()) {
      return null;
    }
    if (!v.isString() || v.asString().isBlank() || v.asString().length() > 4096) {
      throw invalid(field + " of " + c.path("name").asString() + " must be text");
    }
    return v.asString().replace(WORKSPACE, root.toString());
  }

  private static List<String> texts(JsonNode c, String field, Path root) {
    JsonNode v = c.path(field);
    if (v.isMissingNode() || v.isNull()) {
      return List.of();
    }
    List<String> out = new ArrayList<>();
    if (v.isArray()) {
      for (JsonNode a : v) {
        if (a.isString() && a.asString().length() <= 4096) {
          out.add(a.asString().replace(WORKSPACE, root.toString()));
          continue;
        }
        out = null;
        break;
      }
    }
    if (out == null || !v.isArray()) {
      throw invalid(field + " of " + c.path("name").asString() + " must be a list of text");
    }
    return out;
  }

  private static Failure invalid(String why) {
    return invalid(FILE, why);
  }

  private static Failure invalid(String file, String why) {
    return new Failure("launch_config_invalid", file + " can't be used: " + why + ".");
  }

  /** Whether run {@code runId} has a server of entry {@code name} that hasn't ended. */
  public synchronized boolean running(String runId, String name) {
    return runs.getOrDefault(runId, List.of()).stream().anyMatch(s -> s.entry.name().equals(name)
        && s.process.alive());
  }

  /**
   * Starts {@code e} for run {@code runId}, or takes its server of that name that hasn't ended, and returns once it
   * listens on its port.
   *
   * @throws Failure when it can't start, ends before it listens or doesn't listen in time
   */
  public View start(String runId, Entry e) {
    Server server;
    synchronized (this) {
      List<Server> mine = runs.computeIfAbsent(runId, k -> new ArrayList<>());
      server = mine.stream().filter(s -> s.entry.name().equals(e.name()) && s.process.alive()).findFirst()
          .orElse(null);
      if (server == null) {
        if (mine.stream().filter(s -> s.process.alive()).count() >= PER_RUN) {
          throw new Failure("too_many", "This run has " + PER_RUN + " dev servers running, the most it may. Stop one "
              + "first.");
        }
        if (runs.values().stream().flatMap(List::stream).filter(s -> s.process.alive()).count() >= ALL) {
          throw new Failure("too_many", "GateRook runs " + ALL + " dev servers for its runs, the most it may. Stop "
              + "one first.");
        }
        if (listening(e.port())) {
          throw new Failure("port_in_use", "Something on this computer already listens on port " + e.port()
              + ". Stop it, or give " + e.name() + " another port in " + e.source() + ".");
        }
        Map<String, String> env = new LinkedHashMap<>(e.env());
        env.putIfAbsent("PORT", String.valueOf(e.port()));
        // Tools such as Create React App open the person's own browser unless told not to.
        env.putIfAbsent("BROWSER", "none");
        AgentProcess p;
        try {
          p = launcher.start(program(e), e.command().subList(1, e.command().size()), e.cwd(), env);
        } catch (IOException ex) {
          throw new Failure("unavailable", "The dev server " + e.name() + " didn't start: " + ex.getMessage());
        }
        server = new Server("s" + ids.incrementAndGet(), e, p);
        mine.add(server);
        List<Server> ended = mine.stream().filter(s -> !s.process.alive()).toList();
        mine.removeAll(ended.subList(0, Math.max(0, ended.size() - ENDED)));
        Server read = server;
        Thread.ofVirtual().name("dev-server-" + server.id).start(() -> read(read));
      }
    }
    long deadline = System.nanoTime() + ready.toNanos();
    while (!server.listening) {
      if (listening(e.port())) {
        server.listening = true;
      } else if (!server.process.alive()) {
        throw new Failure("server_exited", "The dev server " + e.name() + " ended before it listened on port "
            + e.port() + ". Its last lines:\n" + String.join("\n", server.tail(20)));
      } else if (System.nanoTime() > deadline) {
        throw new Failure("timeout", "The dev server " + e.name() + " (" + server.id + ") didn't listen on port "
            + e.port() + " within " + ready.toSeconds() + " seconds. It still runs: read browser_server_logs, or "
            + "stop it.");
      } else {
        try {
          Thread.sleep(250);
        } catch (InterruptedException ex) {
          Thread.currentThread().interrupt();
          throw new Failure("cancelled", "The call was cancelled. The dev server " + server.id + " still starts.");
        }
      }
    }
    return server.view();
  }

  private Path program(Entry e) {
    String first = e.command().getFirst();
    if (first.contains("/") || first.contains("\\")) {
      Path p = e.cwd().resolve(first).normalize();
      if (Files.isRegularFile(p) && Files.isExecutable(p)) {
        return p;
      }
    } else {
      Optional<Path> found = programs.apply(first);
      if (found.isPresent()) {
        return found.get();
      }
    }
    throw new Failure("program_missing", "GateRook can't find " + first + " on this computer. Name it by its "
        + "absolute path in " + FILE + ".");
  }

  /** Whether something accepts connections on {@code port} of this computer, by IPv4 or IPv6. */
  static boolean listening(int port) {
    for (String host : List.of("127.0.0.1", "::1")) {
      try (Socket s = new Socket()) {
        s.connect(new InetSocketAddress(InetAddress.getByName(host), port), 200);
        return true;
      } catch (IOException e) {
        // Not on this address.
      }
    }
    return false;
  }

  private static void read(Server s) {
    try (BufferedReader r = s.process.output()) {
      for (String line = r.readLine(); line != null; line = r.readLine()) {
        String clean = ANSI.matcher(line).replaceAll("");
        if (clean.length() > LINE) {
          clean = clean.substring(0, LINE) + "…";
        }
        synchronized (s.lines) {
          s.lines.addLast(clean);
          if (s.lines.size() > LINES) {
            s.lines.removeFirst();
          }
        }
      }
    } catch (IOException e) {
      // The program ended or was stopped.
    }
  }

  /** The servers of run {@code runId}, oldest first. */
  public synchronized List<View> list(String runId) {
    return runs.getOrDefault(runId, List.of()).stream().map(Server::view).toList();
  }

  /**
   * The newest {@code lines} lines of a server's output, only those that name an error when {@code errors}, and only
   * those that contain {@code search} when it isn't empty.
   */
  public String logs(String runId, String id, int lines, boolean errors, String search) {
    Server s = find(runId, id);
    String needle = search.toLowerCase(Locale.ROOT);
    List<String> picked = s.tail(LINES).stream().filter(l -> !errors || ERROR.matcher(l).find())
        .filter(l -> needle.isEmpty() || l.toLowerCase(Locale.ROOT).contains(needle)).toList();
    picked = picked.subList(Math.max(0, picked.size() - lines), picked.size());
    return s.view() + "\n" + (picked.isEmpty() ? "No lines." : String.join("\n", picked));
  }

  /** Stops a server of run {@code runId} and everything it started. */
  public View stop(String runId, String id) {
    Server s = find(runId, id);
    s.process.stop();
    return s.view();
  }

  /** The run's browser closed: its servers stop and are forgotten. */
  public void stopRun(String runId) {
    List<Server> servers;
    synchronized (this) {
      servers = runs.remove(runId);
    }
    if (servers != null) {
      servers.forEach(s -> s.process.stop());
    }
  }

  /** The setting went off or the core stops: every server stops. */
  public void stopAll() {
    List<String> ids;
    synchronized (this) {
      ids = List.copyOf(runs.keySet());
    }
    ids.forEach(this::stopRun);
  }

  @Override
  public void destroy() {
    stopAll();
  }

  private synchronized Server find(String runId, String id) {
    return runs.getOrDefault(runId, List.of()).stream().filter(s -> s.id.equals(id)).findFirst()
        .orElseThrow(() -> new Failure("not_found", "This run has no dev server " + id + ". browser_server_list "
            + "names them."));
  }
}
