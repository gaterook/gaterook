package com.gaterook.core.development.internal.install;

import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * How each agent's program is installed or updated, per operating system: the vendors' own installer scripts (the
 * commands their documentation gives), and {@code winget} for GitHub Copilot on Windows. Fixed in the code: a request
 * names an agent and one of the ids {@code install} or {@code update}, never a URL, a program or an argument.
 *
 * <p>A script is downloaded by the core over https through the egress guard; every address it is redirected to must be
 * one of the method's {@code hosts}. The hash GateRook shows covers the script only: the script then downloads the
 * program itself, outside the guard.
 */
public final class InstallCatalog {

  public enum Os {
    MAC, LINUX, WINDOWS;

    public static Os current() {
      String name = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
      return name.contains("windows") ? WINDOWS : name.contains("mac") || name.contains("darwin") ? MAC : LINUX;
    }
  }

  public static final String INSTALL = "install";
  public static final String UPDATE = "update";

  /**
   * One way to install or update.
   *
   * @param url         the installer script, or {@code null} for a command that needs none ({@code winget})
   * @param interpreter the program that runs the script file ({@code bash}, {@code sh}, PowerShell with its flags), or
   *                    the whole command when there is no script
   * @param fileName    the script's name in its private folder
   * @param hosts       the hosts the script may be fetched from, after every redirect
   * @param env         variables the installer is run with besides the minimal environment
   * @param about       what the plan tells the person about it; shown only
   */
  public record Method(String id, String url, List<String> interpreter, String fileName, Set<String> hosts,
      Map<String, String> env, About about) {

    public Method {
      interpreter = List.copyOf(interpreter);
      hosts = Set.copyOf(hosts);
      env = Map.copyOf(env);
      java.util.Objects.requireNonNull(about, "about");
    }

    public boolean script() {
      return url != null;
    }

    /** The command as it is shown and run: the interpreter and the script's file name. */
    public String commandText() {
      return String.join(" ", interpreter) + (script() ? " " + fileName : "");
    }
  }

  /**
   * What the plan tells the person about a method, from its maker's documentation and script; shown only, never run.
   *
   * @param vendorCommand the command the maker's documentation gives; what runs is {@link Method#commandText()}
   * @param installsTo    the folder the installer puts the program in, relative to the home folder
   * @param elevation     whether the installer can ask for administrator rights
   * @param accepts       the agreements the command accepts for the person, in words a dialog can show; {@code null}
   *                      when it accepts none
   */
  public record About(String vendorCommand, String installsTo, boolean elevation, String accepts) {}

  private static final List<String> POWERSHELL = List.of("powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-File");

  private final Map<String, Map<Os, Map<String, Method>>> table;

  public InstallCatalog(Map<String, Map<Os, Map<String, Method>>> table) {
    this.table = table;
  }

  /** Where the installers put the program on macOS and Linux, for a person who isn't root: all five agree. */
  private static final String UNIX_FOLDER = ".local/bin";
  /** Where winget puts a portable package installed for one user. */
  private static final String WINGET_FOLDER = "AppData/Local/Microsoft/WinGet/Packages";
  /**
   * GitHub Copilot's own package from the winget source only, for this user only (its portable package: a package
   * without a user-scope installer fails in winget instead of asking for administrator rights), with no prompt. Both
   * agreement flags are needed without a prompt; the plan says what they accept.
   */
  private static final List<String> WINGET_COPILOT = List.of("--id", "GitHub.Copilot", "--exact", "--source", "winget",
      "--scope", "user", "--disable-interactivity", "--accept-package-agreements", "--accept-source-agreements");
  private static final String WINGET_ACCEPTS = "GitHub Copilot CLI's license terms and the winget source's terms";

  /**
   * The vendors' installers. Their hosts were read from the redirects of each address; the commands shown are those of
   * the vendors' documentation, the folders those their scripts use. None of the scripts asks for administrator
   * rights (and with no stdin and no terminal, a {@code sudo} in one couldn't).
   */
  public static InstallCatalog standard() {
    return new InstallCatalog(Map.of(
        "claude-code", both("https://claude.ai/install.sh", List.of("bash"), "https://claude.ai/install.ps1",
            Set.of("claude.ai", "downloads.claude.ai"), Map.of(), "curl -fsSL https://claude.ai/install.sh | bash",
            "irm https://claude.ai/install.ps1 | iex", ".local/bin"),
        "codex", both("https://chatgpt.com/codex/install.sh", List.of("sh"), "https://chatgpt.com/codex/install.ps1",
            Set.of("chatgpt.com", "releases.openai.com"), Map.of("CODEX_NON_INTERACTIVE", "1"),
            "curl -fsSL https://chatgpt.com/codex/install.sh | sh", "irm https://chatgpt.com/codex/install.ps1 | iex",
            "AppData/Local/Programs/OpenAI/Codex/bin"),
        "cursor", both("https://cursor.com/install", List.of("bash"), "https://cursor.com/install?win32=true",
            Set.of("cursor.com"), Map.of(), "curl https://cursor.com/install -fsS | bash",
            "irm 'https://cursor.com/install?win32=true' | iex", "AppData/Local/cursor-agent"),
        "antigravity", both("https://antigravity.google/cli/install.sh", List.of("bash"),
            "https://antigravity.google/cli/install.ps1", Set.of("antigravity.google"), Map.of(),
            "curl -fsSL https://antigravity.google/cli/install.sh | bash",
            "irm https://antigravity.google/cli/install.ps1 | iex", "AppData/Local/agy/bin"),
        "copilot", Map.of(
            Os.MAC, scripts("https://gh.io/copilot-install", List.of("bash"), "install.sh",
                Set.of("gh.io", "raw.githubusercontent.com"), Map.of(),
                "curl -fsSL https://gh.io/copilot-install | bash", UNIX_FOLDER),
            Os.LINUX, scripts("https://gh.io/copilot-install", List.of("bash"), "install.sh",
                Set.of("gh.io", "raw.githubusercontent.com"), Map.of(),
                "curl -fsSL https://gh.io/copilot-install | bash", UNIX_FOLDER),
            Os.WINDOWS, Map.of(
                INSTALL, winget("install", "winget install GitHub.Copilot"),
                UPDATE, winget("upgrade", "winget upgrade GitHub.Copilot")))));
  }

  private static Method winget(String command, String vendorCommand) {
    List<String> argv = new java.util.ArrayList<>(List.of("winget", command));
    argv.addAll(WINGET_COPILOT);
    return new Method(command.equals("install") ? INSTALL : UPDATE, null, argv, "", Set.of(), Map.of(),
        new About(vendorCommand, WINGET_FOLDER, false, WINGET_ACCEPTS));
  }

  private static Map<Os, Map<String, Method>> both(String unixUrl, List<String> unixShell, String windowsUrl,
      Set<String> hosts, Map<String, String> env, String unixCommand, String windowsCommand, String windowsFolder) {
    Map<String, Method> unix = scripts(unixUrl, unixShell, "install.sh", hosts, env, unixCommand, UNIX_FOLDER);
    return Map.of(Os.MAC, unix, Os.LINUX, unix, Os.WINDOWS, scripts(windowsUrl, POWERSHELL, "install.ps1", hosts, env,
        windowsCommand, windowsFolder));
  }

  /** The same script runs the first installation and the update: the installers fetch the current version. */
  private static Map<String, Method> scripts(String url, List<String> shell, String file, Set<String> hosts,
      Map<String, String> env, String command, String folder) {
    About about = new About(command, folder, false, null);
    return Map.of(INSTALL, new Method(INSTALL, url, shell, file, hosts, env, about), UPDATE,
        new Method(UPDATE, url, shell, file, hosts, env, about));
  }

  /** The method of {@code agent} on {@code os}; empty for an unknown agent, system or id. */
  public Optional<Method> find(String agent, Os os, String methodId) {
    return Optional.ofNullable(table.get(agent)).map(m -> m.get(os)).map(m -> m.get(methodId));
  }

  /** Whether the agent can be installed here at all. */
  public boolean available(String agent, Os os) {
    return find(agent, os, INSTALL).isPresent();
  }
}
