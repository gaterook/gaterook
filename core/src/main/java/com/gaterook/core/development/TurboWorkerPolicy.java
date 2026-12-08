package com.gaterook.core.development;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.agents.AgentSpec;
import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.development.internal.session.AgentSession.SessionException;
import com.gaterook.core.platform.GatewayPaths;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import tools.jackson.databind.json.JsonMapper;

/** Worker-specific native CLI configuration. The parent run's settings and MCP tokens never enter the child. */
final class TurboWorkerPolicy {
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final List<String> TOOLS = List.of("/bin", "/sbin", "/lib", "/lib64", "/usr/bin", "/usr/sbin",
      "/usr/lib", "/usr/lib64", "/usr/libexec", "/usr/include", "/usr/share", "/usr/local/bin", "/usr/local/lib",
      "/System/Library", "/Library/Developer", "/Library/Java/JavaVirtualMachines", "/Applications/Xcode.app",
      "/opt/homebrew/bin", "/opt/homebrew/opt", "/opt/homebrew/Cellar", "/opt/homebrew/lib", "/opt/local/bin",
      "/opt/local/lib", "/private/var/select", "/var/select", "/etc/alternatives", "/etc/ld.so.cache",
      "/dev/null", "/dev/zero", "/dev/random", "/dev/urandom");

  private TurboWorkerPolicy() {}

  static Launch account(Launch configured, AgentSpec agent) {
    String folder = configured.env().get(agent.accountEnv());
    Map<String, String> env = folder == null ? Map.of() : Map.of(agent.accountEnv(), folder);
    return new Launch(configured.program(), agent.launchArgs(), env);
  }

  static Launch launch(Launch account, String model, Path codexHome, Path tree, Path privateDir, Path temp)
      throws IOException, SessionException {
    for (Path path : List.of(tree, temp)) {
      if (path.toString().chars().anyMatch(c -> Character.isISOControl(c) || "*?[]{}".indexOf(c) >= 0)) {
        throw new SessionException("The worktree or temporary path contains sandbox pattern characters.");
      }
    }
    var env = new HashMap<>(account.env());
    env.put("GIT_TERMINAL_PROMPT", "0");
    if (Files.isDirectory(Path.of("/Applications/Xcode.app/Contents/Developer"))) {
      env.put("DEVELOPER_DIR", "/Applications/Xcode.app/Contents/Developer");
    }
    env.put("TMPDIR", temp.toString());
    env.put("TMP", temp.toString());
    env.put("TEMP", temp.toString());
    if (codexHome != null) {
      // The CLI uses this same account's global preferences. A symlink must not add unrelated files as instructions.
      for (String file : List.of("AGENTS.md", "AGENTS.override.md")) {
        Path global = codexHome.toRealPath().resolve(file);
        if (!Files.notExists(global, LinkOption.NOFOLLOW_LINKS) && !Files.isRegularFile(global, LinkOption.NOFOLLOW_LINKS)) {
          throw new SessionException("The Codex account needs regular global instruction files for TurboCode.");
        }
      }
      Path metadata = CodexInferenceModel.metadata(privateDir, model, TurboWorker.INSTRUCTIONS, false, true);
      return new Launch(account.program(), codexArgs(model, tree, temp, metadata), env);
    }
    String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
    if (!os.contains("mac") && !os.contains("linux")) {
      throw new SessionException("Claude TurboCode requires its native macOS or Linux sandbox.");
    }
    env.put("CLAUDE_CODE_TMPDIR", temp.toString());
    var settings = JSON.createObjectNode();
    settings.put("disableAllHooks", true);
    var box = settings.putObject("sandbox").put("enabled", true).put("failIfUnavailable", true)
        .put("autoAllowBashIfSandboxed", true).put("allowUnsandboxedCommands", false);
    box.putArray("excludedCommands");
    var network = box.putObject("network").put("allowLocalBinding", false).put("allowAllUnixSockets", false)
        .put("strictAllowlist", true);
    network.putArray("allowUnixSockets");
    network.putArray("allowedDomains");
    var files = box.putObject("filesystem");
    files.putArray("denyRead").add("/");
    var read = files.putArray("allowRead").add(tree.toString()).add(temp.toString());
    TOOLS.forEach(read::add);
    for (Path tool : installedTools()) read.add(tool.toString());
    files.putArray("allowWrite").add(tree.toString()).add(temp.toString());
    var denied = files.putArray("denyWrite");
    for (String path : AgentSession.PROTECTED) denied.add(tree.resolve(path).toString());
    Path config = privateDir.resolve("worker-settings.json");
    Files.write(config, JSON.writeValueAsBytes(settings));
    GatewayPaths.ownerOnlyFile(config);
    // Bash handles file reads, edits and compilation under one mandatory OS sandbox. Other built-ins can read files
    // without going through the command sandbox, so this worker never receives those tools.
    return new Launch(account.program(), List.of("-p", "--model", model, "--restricted", "--safe-mode", "--setting-sources", "",
        "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--tools", "Bash",
        "--permission-mode", "dontAsk", "--permission-prompts", "none", "--settings", config.toString(),
        "--output-format", "stream-json", "--verbose"), env);
  }

  private static List<String> codexArgs(String model, Path tree, Path temp, Path metadata) {
    var args = new ArrayList<>(List.of("exec", "--strict-config", "--ignore-user-config", "--ignore-rules",
        "--ephemeral", "--skip-git-repo-check", "--model", model, "--json",
        "-c", "model_catalog_json=" + JSON.writeValueAsString(metadata.toString()),
        "-c", "tools.experimental_request_user_input.enabled=false", "-c", "approval_policy=\"never\"",
        "-c", "default_permissions=\"turbocode\"",
        "-c", "permissions.turbocode.network.enabled=false", "-c", "web_search=\"disabled\"",
        "-c", "mcp_servers={}", "-c", "project_doc_max_bytes=0", "-c", "project_root_markers=[]",
        "-c", "skills.include_instructions=false", "-c", "shell_environment_policy.inherit=\"none\""));
    args.addAll(List.of("-c", "shell_environment_policy.set=" + shellEnvironment(temp)));
    // Absolute roots avoid inheriting a broader set of workspace roots from a linked checkout.
    // Codex CLI splits the override name on every dot. Pass the whole filesystem table as the TOML value so
    // dotted directories, protected filenames and spaces remain literal path components.
    var fs = new StringBuilder("permissions.turbocode.filesystem={\":minimal\"=\"read\",");
    for (Path tool : installedTools()) {
      fs.append(JSON.writeValueAsString(tool.toString())).append("=\"read\",");
    }
    fs.append(JSON.writeValueAsString(temp.toString())).append("=\"write\",")
        .append(JSON.writeValueAsString(tree.toString())).append("={\".\"=\"write\"");
    for (String guarded : AgentSession.PROTECTED) {
      fs.append(',').append(JSON.writeValueAsString(guarded)).append("=\"deny\"");
    }
    args.addAll(List.of("-c", fs.append("}}").toString()));
    for (String capability : List.of("plugins", "apps", "hooks", "browser_use", "computer_use", "image_generation",
        "multi_agent", "multi_agent_v2", "skill_search", "code_mode", "code_mode_host", "in_app_browser",
        "artifact", "goals", "view_image", "memories")) {
      args.addAll(List.of("--disable", capability));
    }
    args.addAll(List.of("--", "-"));
    return List.copyOf(args);
  }

  private static List<Path> installedTools() {
    Path home = Path.of(System.getProperty("user.home"));
    return List.of(home.resolve(".m2/repository"), home.resolve(".gradle/caches/modules-2/files-2.1"),
        home.resolve("Library/Java/JavaVirtualMachines"), Path.of(System.getProperty("java.home")))
        .stream().filter(p -> Files.isDirectory(p, LinkOption.NOFOLLOW_LINKS)).distinct().toList();
  }

  private static String shellEnvironment(Path temp) {
    // Codex's "none" inheritance includes no PATH at all. Supply only trusted tool locations to child commands.
    var env = new StringBuilder("{TMPDIR=").append(JSON.writeValueAsString(temp.toString()))
        .append(",TEMP=").append(JSON.writeValueAsString(temp.toString()));
    if (System.getProperty("os.name", "").toLowerCase(Locale.ROOT).startsWith("windows")) {
      String windows = System.getenv("SystemRoot");
      if (windows != null) {
        Path system = Path.of(windows, "System32");
        String path = system + ";" + system.resolve("WindowsPowerShell/v1.0") + ";" + Path.of(System.getProperty("java.home"), "bin");
        env.append(",SystemRoot=").append(JSON.writeValueAsString(windows))
            .append(",PATH=").append(JSON.writeValueAsString(path));
      }
    } else {
      String path = "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin:"
          + Path.of(System.getProperty("java.home"), "bin");
      env.append(",PATH=").append(JSON.writeValueAsString(path));
    }
    return env.append('}').toString();
  }
}
