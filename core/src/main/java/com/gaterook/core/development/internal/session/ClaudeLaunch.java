package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.session.AgentSession.Endpoint;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.AgentSession.Spec;
import com.gaterook.core.platform.GatewayPaths;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileSystems;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.function.Function;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * How a run starts Claude Code: the catalog's stream-json arguments, permission requests to GateRook over stdio, the
 * mode as Claude's permission mode, and two files of the run's private folder (owner-only): {@code settings.json}
 * with the run's permission rules and the sandbox of the mode ({@link #settings}), and {@code mcp.json} with the
 * run's GateRook endpoints and nothing else
 * ({@code --strict-mcp-config}). Never {@code --add-dir}: an attached folder stays outside Claude's working folders,
 * so its reads come to GateRook as requests and its writes are refused.
 */
final class ClaudeLaunch {

  static final String SETTINGS = "settings.json";
  static final String MCP = "mcp.json";

  private static final JsonMapper JSON = JsonMapper.builder().build();

  private ClaudeLaunch() {}

  /** Claude's {@code --permission-mode} for a run's mode. */
  static String permissionMode(Mode mode) {
    return switch (mode) {
      case ASK -> "manual";
      case EDIT -> "acceptEdits";
      case BYPASS -> "bypassPermissions";
    };
  }

  /**
   * Writes the run's files and returns the program's arguments.
   *
   * @param sessionId the conversation's id, new or resumed
   * @param sandbox   whether Claude's sandbox works on this computer ({@link #sandboxAvailable})
   */
  static List<String> prepare(Spec spec, String sessionId, boolean sandbox) throws IOException {
    return prepare(spec, sessionId, sandbox, List.of());
  }

  static List<String> prepare(Spec spec, String sessionId, boolean sandbox, List<WorktreeGit> git) throws IOException {
    Path settings = spec.runDir().resolve(SETTINGS);
    Path mcp = spec.runDir().resolve(MCP);
    writePrivate(settings, JSON.writeValueAsString(settings(spec, sandbox, git)));
    writePrivate(mcp, JSON.writeValueAsString(mcp(spec.endpoints())));
    List<String> args = new ArrayList<>(spec.agent().launchArgs());
    args.addAll(List.of("--permission-prompts", "host", "--permission-prompt-tool", "stdio", "--settings",
        settings.toString(), "--mcp-config", mcp.toString(), "--strict-mcp-config", "--permission-mode",
        permissionMode(spec.settings().mode())));
    if (spec.settings().mode() == Mode.BYPASS) {
      // Claude refuses bypassPermissions unless the launch allows it.
      args.add("--allow-dangerously-skip-permissions");
    }
    if (spec.settings().model() != null) {
      args.addAll(List.of("--model", spec.settings().model()));
    }
    if (spec.settings().effort() != null) {
      args.addAll(List.of("--effort", spec.settings().effort()));
    }
    args.addAll(spec.resumeId() == null ? List.of("--session-id", sessionId) : List.of("--resume", sessionId));
    return args;
  }

  /**
   * The settings a run adds to the person's own and the repository's. Claude merges every source and applies deny,
   * then ask, then allow, so these hold whatever the repository allows:
   * <ul>
   *   <li>every command, file change and web request asks, which brings it to GateRook, where the run's mode
   *       decides; a change to what configures git or an agent ({@link AgentSession#PROTECTED}) asks by its own rule
   *       too, which {@code acceptEdits} can't pass;</li>
   *   <li>in Edit in its worktree the run's endpoints' tools go ahead: the endpoint's policy and Approvals decide
   *       them; in Ask me they come to GateRook like every other tool. The dedicated ticket tools
   *       apply the run's permissions at their own server;</li>
   *   <li>no tool reads or changes the runs' private folders, where each run's endpoint tokens are;</li>
   *   <li>Edit in its worktree with a sandbox here: ordinary commands run in Claude's sandbox. Linked-worktree Git operations
   *       get individual permission prompts before they can write Git's metadata. The sandbox writes nothing protected and reads no run's folder; it writes in the run's scratchpad
   *       as in its worktree. Its commands may use local ports ({@code allowLocalBinding}), so that tests and
   *       development servers run in it: on macOS they can then listen on any address and port and connect to every
   *       port of this computer, the person's other local services included. Every other mode turns the sandbox off,
   *       so no command skips the ask because it is sandboxed.</li>
   * </ul>
   * Bypass permissions, chosen explicitly, adds no permission rules. Rule paths start with {@code //} (absolute; a single
   * {@code /} would be relative to this file's folder); sandbox paths are plain absolute paths.
   */
  static ObjectNode settings(Spec spec, boolean sandbox) {
    return settings(spec, sandbox, List.of());
  }

  static ObjectNode settings(Spec spec, boolean sandbox, List<WorktreeGit> git) {
    ObjectNode root = JsonNodeFactory.instance.objectNode();
    // The run's env overrides a larger saved window, including one set for a specific model.
    root.put("autoCompactEnabled", true).put("precomputeCompactionEnabled", true);
    root.putObject("env").put("CLAUDE_CODE_AUTO_COMPACT_WINDOW", Integer.toString(AgentSession.AUTO_COMPACT_TOKENS));
    if (spec.settings().ultraMode() != null) {
      root.put("ultracode", spec.settings().ultraMode());
    }
    if (spec.settings().fastMode() != null) {
      root.put("fastMode", spec.settings().fastMode());
    }
    Mode mode = spec.settings().mode();
    if (mode == Mode.BYPASS) {
      return root;
    }
    String runs = rulePath(spec.runDir().getParent());
    ObjectNode permissions = root.putObject("permissions");
    ArrayNode ask = permissions.putArray("ask");
    List.of("Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "PowerShell", "Monitor", "Agent", "Task").forEach(ask::add);
    for (Path folder : spec.projectRoots()) {
      for (String p : AgentSession.PROTECTED) {
        String rule = rulePath(folder) + "/" + p;
        ask.add("Edit(" + rule + ")").add("Edit(" + rule + "/**)");
      }
    }
    ArrayNode allow = permissions.putArray("allow");
    for (Endpoint e : spec.endpoints()) {
      if (Endpoint.TICKET_SERVER.equals(e.name())) {
        e.ticketTools().forEach(name -> allow.add("mcp__" + e.name() + "__" + name));
      } else if (Endpoint.BROWSER_SERVER.equals(e.name())) {
        Endpoint.BROWSER_TOOLS.forEach(name -> allow.add("mcp__" + e.name() + "__" + name));
      } else if (mode == Mode.EDIT) {
        allow.add("mcp__" + e.name());
      }
    }
    permissions.putArray("deny").add("Read(" + runs + "/**)").add("Edit(" + runs + "/**)");
    ObjectNode box = root.putObject("sandbox");
    if (mode == Mode.EDIT && sandbox) {
      box.put("enabled", true).put("autoAllowBashIfSandboxed", true).put("allowUnsandboxedCommands", false);
      box.put("failIfUnavailable", true);
      if (!git.isEmpty()) {
        ArrayNode excluded = box.putArray("excludedCommands");
        for (WorktreeGit invocation : git) {
          excluded.add(invocation.command());
          ask.add("Bash(" + invocation.command() + ")");
        }
      }
      ObjectNode files = box.putObject("filesystem");
      if (spec.scratch() != null) {
        files.putArray("allowWrite").add(spec.scratch().toString());
      }
      ArrayNode denyWrite = files.putArray("denyWrite");
      for (Path folder : spec.projectRoots()) {
        AgentSession.PROTECTED.forEach(p -> denyWrite.add(folder.resolve(p).toString()));
      }
      files.putArray("denyRead").add(spec.runDir().getParent().toString());
      // Test and development servers listen on local ports, and the commands that use them connect there.
      box.putObject("network").put("allowLocalBinding", true);
    } else {
      box.put("enabled", false).put("autoAllowBashIfSandboxed", false);
    }
    return root;
  }

  /**
   * An absolute path in Claude's permission rules: {@code //} and the path in POSIX form ({@code C:\x} is
   * {@code //c/x}). shortcut: glob characters in the path are not escaped; a path with them gets a looser or a
   * missed rule, which the bare {@code Edit} ask still covers.
   */
  static String rulePath(Path path) {
    String s = path.toString().replace('\\', '/');
    if (s.length() > 1 && s.charAt(1) == ':') {
      s = "/" + Character.toLowerCase(s.charAt(0)) + s.substring(2);
    }
    return "/" + s;
  }

  /**
   * How the worktree's {@code .claude} is spelled on disk when that isn't {@code .claude}, such as {@code .CLAUDE},
   * which a disk that ignores case lets Claude Code read as its settings and hooks while the sandbox's
   * {@code denyWrite} guards only the exact name; {@code null} when it is spelled so or isn't there.
   */
  static String otherSpelling(Path worktree) throws IOException {
    Path folder = worktree.resolve(".claude");
    if (!Files.exists(folder, LinkOption.NOFOLLOW_LINKS)) {
      return null;
    }
    String name = folder.toRealPath(LinkOption.NOFOLLOW_LINKS).getFileName().toString();
    return name.equals(".claude") ? null : name;
  }

  /** The run's endpoints as Claude's MCP servers, each with its bearer token. */
  static ObjectNode mcp(List<AgentSession.Endpoint> endpoints) {
    ObjectNode root = JsonNodeFactory.instance.objectNode();
    ObjectNode servers = root.putObject("mcpServers");
    for (AgentSession.Endpoint e : endpoints) {
      servers.putObject(e.name()).put("type", "http").put("url", e.url()).putObject("headers")
          .put("Authorization", "Bearer " + e.token());
    }
    return root;
  }

  /** Whether Claude's sandbox works here: macOS has it; Linux needs bubblewrap and socat; Windows has none. */
  static boolean sandboxAvailable(String osName, Function<String, Optional<Path>> find) {
    String os = osName == null ? "" : osName.toLowerCase(Locale.ROOT);
    if (os.contains("mac")) {
      return true;
    }
    if (os.contains("linux")) {
      return find.apply("bwrap").isPresent() && find.apply("socat").isPresent();
    }
    return false;
  }

  /** A file only the user can read, written whole; one left from before is replaced, never followed. */
  static void writePrivate(Path file, String text) throws IOException {
    Files.deleteIfExists(file);
    if (FileSystems.getDefault().supportedFileAttributeViews().contains("posix")) {
      Files.createFile(file, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
    } else {
      Files.createFile(file);
      GatewayPaths.ownerOnlyFile(file);
    }
    Files.writeString(file, text, StandardCharsets.UTF_8);
  }

  static JsonMapper json() {
    return JSON;
  }
}
