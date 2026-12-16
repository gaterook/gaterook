package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.agents.AgentSpec;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Predicate;

/**
 * One conversation with a coding agent's own program, whatever its protocol: ACP (Cursor, GitHub Copilot,
 * Antigravity), the Codex app-server, or Claude Code's stream-json. A session starts the program in the run's
 * worktree, opens or resumes the agent's conversation, sends the person's turns, and reports everything back through
 * its {@link SessionSink}: what the agent says and does as {@link RunItem}s, its permission requests and questions
 * (which wait for an answer), the end of each turn and the end of the program. GateRook, not the agent, decides
 * permissions: a session never answers a permission request itself and never applies an agent's suggestion to widen
 * its own rules or folders.
 *
 * <p>Threads: the run's owner calls {@link #open}, {@link #prompt}, {@link #cancel}, {@link #configure} and
 * {@link #close}, one at a time. A single {@link #steer} worker can overlap those operations and incoming events.
 * The sink is called from the session's own threads. {@link SessionSink#permission}
 * and {@link SessionSink#question} block until the person or the broker answers, so a session never calls them on the
 * thread that reads the protocol: JsonRpcPeer already runs incoming requests on their own virtual threads; a line
 * protocol hands them to one.
 *
 * <p>Text passes as the agent sent it; the sink masks secrets before anything is stored or shown.
 */
public interface AgentSession extends AutoCloseable {

  /** Ask agents with a configurable auto-compaction window to compact by this many tokens of active context. */
  int AUTO_COMPACT_TOKENS = 400_000;

  /**
   * What configures git and the coding agents in a worktree, or runs code when the folder is opened, built or
   * committed, as paths from its top folder: the worktree's {@code .git} file, Claude Code's {@code .claude/} and
   * {@code .mcp.json}, the folders of Cursor, Codex and Gemini, Antigravity's {@code .agents/} (and the older
   * {@code .agent/}), GitHub Copilot's settings, agents, hooks and skills under {@code .github/}, the editors' folders
   * ({@code .vscode/}, {@code .idea/}, {@code .windsurf/}, {@code .zed/}, {@code .devcontainer/}), git hook folders
   * ({@code .husky/}, {@code .githooks/}), direnv's {@code .envrc}, and CI's configuration (GitHub's workflows and
   * actions, CircleCI, Buildkite, GitLab, Jenkins, Azure Pipelines, Bitbucket Pipelines, Travis CI and Drone), which
   * runs with the repository's secrets once a hand-off pushes the branch. A change there could widen what an agent may
   * do in its next turn or run, or run code on the person's computer or in CI, so it is never allowed on GateRook's
   * own. Edit in its worktree asks the person.
   */
  List<String> PROTECTED = List.of(".git", ".claude", ".mcp.json", ".cursor", ".codex", ".gemini", ".agents", ".agent",
      ".github/copilot", ".github/agents", ".github/hooks", ".github/skills", ".vscode", ".idea", ".windsurf", ".zed",
      ".devcontainer", ".husky", ".githooks", ".envrc", ".github/workflows", ".github/actions", ".circleci",
      ".buildkite", ".gitlab-ci.yml", "Jenkinsfile", "azure-pipelines.yml", "bitbucket-pipelines.yml", ".travis.yml",
      ".drone.yml");

  /** Makes the sessions of one protocol ({@link AgentSpec#protocol()}). */
  interface Factory {

    /** {@code claude-stream}, {@code acp} or {@code codex-app-server}. */
    String protocol();

    AgentSession create(Spec spec, SessionSink sink);
  }

  /**
   * What a session starts with. Every path is the core's own, never one from the renderer.
   *
   * @param runId      the run, for names and logs
   * @param agent      the agent: program names, launch arguments and variables
   * @param program    the agent's program found on this computer
   * @param worktree   the run's git worktree: the agent's working folder and the only place it may write
   * @param runDir     the run's private folder (owner-only) under GateRook's home; settings or MCP files a session
   *                   writes go there, never into the worktree
   * @param accountEnv the variables that point the program at the chosen account ({@code CLAUDE_CONFIG_DIR} …), as
   *                   {@code AgentCatalog.launch} makes them
   * @param settings   mode, model and effort of the first turn
   * @param endpoints  the run's ticket tools and the GateRook endpoints the person chose, each with its own token
   * @param readOnly   folders the person attached: the agent may read them, never write
   * @param resumeId   the agent's own conversation id to resume, or {@code null} for a new conversation
   * @param worktrees  the run's repository worktrees: the worktree itself, or the repositories of a workspace
   * @param scratch    the run's scratchpad in the system's temporary folder, a real path the agent may write in as in
   *                   its worktrees; {@code null} when the run has none
   */
  record Spec(String runId, AgentSpec agent, Path program, Path worktree, Path runDir, Map<String, String> accountEnv,
      Settings settings, List<Endpoint> endpoints, List<Path> readOnly, String resumeId, List<Path> worktrees,
      Path scratch) {

    public Spec(String runId, AgentSpec agent, Path program, Path worktree, Path runDir, Map<String, String> accountEnv,
        Settings settings, List<Endpoint> endpoints, List<Path> readOnly, String resumeId) {
      this(runId, agent, program, worktree, runDir, accountEnv, settings, endpoints, readOnly, resumeId,
          List.of(worktree));
    }

    public Spec(String runId, AgentSpec agent, Path program, Path worktree, Path runDir, Map<String, String> accountEnv,
        Settings settings, List<Endpoint> endpoints, List<Path> readOnly, String resumeId, List<Path> worktrees) {
      this(runId, agent, program, worktree, runDir, accountEnv, settings, endpoints, readOnly, resumeId, worktrees,
          null);
    }

    /** Keep git invoked in the shared workspace from discovering the primary source checkout above it. */
    Map<String, String> launchEnvironment() throws SessionException {
      if (worktrees.size() < 2) {
        return accountEnv;
      }
      String ceiling = worktree.getParent().toString();
      if (ceiling.indexOf(java.io.File.pathSeparatorChar) >= 0) {
        throw new SessionException("Git cannot isolate this shared workspace because the primary project path "
            + "contains the path-list separator. Choose another primary folder.");
      }
      Map<String, String> env = new HashMap<>(accountEnv);
      env.put("GIT_CEILING_DIRECTORIES", ceiling);
      return env;
    }

    /** Each location where Git or a coding agent may load project configuration. */
    List<Path> projectRoots() {
      return java.util.stream.Stream.concat(java.util.stream.Stream.of(worktree), worktrees.stream()).distinct().toList();
    }

    public Spec {
      accountEnv = Map.copyOf(accountEnv);
      endpoints = List.copyOf(endpoints);
      readOnly = List.copyOf(readOnly);
      worktrees = List.copyOf(worktrees);
    }
  }

  /** The run's mode, as the person chose it on the task page; from the narrowest to the widest. */
  enum Mode {
    /** Ask me: every action that needs permission waits for the person. */
    ASK("ask"),
    /** Edit in its worktree: free inside the worktree (sandboxed where the agent has a sandbox), asks for the rest. */
    EDIT("edit"),
    /** Bypass permissions: chosen explicitly; the agent's own checks are off. */
    BYPASS("bypass");

    private final String id;

    Mode(String id) {
      this.id = id;
    }

    public String id() {
      return id;
    }

    /** The mode with this id, or {@code null} for anything else. */
    public static Mode of(String id) {
      if (id == null) {
        return null;
      }
      for (Mode m : values()) {
        if (m.id.equals(id.toLowerCase(Locale.ROOT))) {
          return m;
        }
      }
      return null;
    }
  }

  /** Null model, effort, Ultra and Fast choices inherit the provider's settings. */
  record Settings(Mode mode, String model, String effort, Boolean ultraMode, Boolean fastMode) {

    public Settings(Mode mode, String model, String effort) {
      this(mode, model, effort, null, null);
    }

    public Settings(Mode mode, String model, String effort, Boolean ultraMode) {
      this(mode, model, effort, ultraMode, null);
    }

    /**
     * Whether a turn running with {@code turn} can take a message the person sent after choosing {@code chosen}. A
     * message never runs with more than the person allows now, so only a narrower mode makes it wait for a turn of
     * its own. A wider mode, a new model or a new effort start with the next turn and hold nothing back.
     */
    static boolean takesFollowUp(Settings turn, Settings chosen) {
      return rank(turn) <= rank(chosen);
    }

    private static int rank(Settings s) {
      return (s == null || s.mode() == null ? Mode.ASK : s.mode()).ordinal();
    }
  }

  /** A GateRook endpoint over MCP with the run's bearer token for it; the token never shows in {@link #toString}. */
  record Endpoint(String name, String url, String token, boolean turboCode) {

    public Endpoint(String name, String url, String token) {
      this(name, url, token, false);
    }

    /** The underscore keeps this MCP server distinct from every user-configurable endpoint slug. */
    public static final String TICKET_SERVER = "gaterook_tickets";
    /** The run's authenticated ticket server enforces the permission for each task tool. */
    static final List<String> TICKET_TOOLS = List.of("list_tickets", "get_ticket", "add_comment", "list_skills", "get_skill",
        "update_plan", "store_memory", "search_memories", "read_conversation", "queue_merge", "merge_checkpoint",
        "wait_for_merge", "report_merge_progress", "report_merge_checks");

    java.util.stream.Stream<String> ticketTools() {
      return turboCode ? java.util.stream.Stream.concat(TICKET_TOOLS.stream(),
          java.util.stream.Stream.of("microagent_delegate", "microagent_results", "microagent_processed")) : TICKET_TOOLS.stream();
    }

    public static Endpoint tickets(String url, String token) {
      return new Endpoint(TICKET_SERVER, url, token);
    }

    /** The run's own browser (docs/coding-agents.md §6.8). Its server decides every call by the run's mode. */
    public static final String BROWSER_SERVER = "gaterook_browser";
    public static final List<String> BROWSER_TOOLS = List.of("browser_request_access", "browser_request_takeover",
        "browser_tabs", "browser_navigate", "browser_snapshot", "browser_find", "browser_get_text",
        "browser_take_screenshot", "browser_click", "browser_hover", "browser_type", "browser_fill_form",
        "browser_press_key", "browser_scroll", "browser_drag", "browser_wait_for", "browser_handle_dialog",
        "browser_file_upload", "browser_evaluate", "browser_console_messages", "browser_network_requests",
        "browser_resize", "browser_server_start", "browser_server_stop", "browser_server_list",
        "browser_server_logs", "browser_user_tab", "desktop_window", "browser_batch");

    public static Endpoint browser(String url, String token) {
      return new Endpoint(BROWSER_SERVER, url, token);
    }

    @Override
    public String toString() {
      return "Endpoint[name=" + name + ", url=" + url + ", token=‹masked›]";
    }
  }

  /** Something the person attached to a message: an image or file copied into the run's folder, or a folder. */
  record Attachment(Kind kind, Path path, String name, String mimeType, String previewDigest) {

    public Attachment(Kind kind, Path path, String name, String mimeType) {
      this(kind, path, name, mimeType, null);
    }

    public enum Kind { IMAGE, FILE, FOLDER }
  }

  /**
   * One turn of the person. {@code itemId} is the message's item in the run, or {@code null}: Codex keeps it with the
   * turn, so that a later resume tells the run's own turns from those taken in another app.
   */
  record Prompt(String text, List<Attachment> attachments, String itemId, boolean reviewedBranchAction) {

    public Prompt(String text, List<Attachment> attachments, String itemId) {
      this(text, attachments, itemId, false);
    }

    public Prompt {
      attachments = List.copyOf(attachments);
    }

    public Prompt(String text, List<Attachment> attachments) {
      this(text, attachments, null);
    }
  }

  /** The program could not start, or the agent refused or broke the protocol; the message is for the person. */
  final class SessionException extends Exception {

    public SessionException(String message) {
      super(message);
    }

    public SessionException(String message, Throwable cause) {
      super(message, cause);
    }
  }

  /** Starts the program and opens or resumes the conversation; returns the agent's own conversation id. */
  String open() throws SessionException;

  /** Whether this conversation can use the run's HTTP MCP servers, after the opening handshake. */
  default boolean supportsHttpMcp() {
    return true;
  }

  /**
   * For a run that isn't running: reads the conversation {@link Spec#resumeId} without taking it over, reports the
   * finished turns another app took in it (those {@link SessionSink#known} doesn't know) and stops the program. An
   * agent whose conversation GateRook can't read while another app has it does nothing.
   */
  default void catchUp() throws SessionException {}

  /** Sends one turn and returns once the agent accepted it; the turn's end arrives as {@link SessionSink#turnEnded}. */
  void prompt(Prompt prompt) throws SessionException;

  /** Whether this protocol can add a message to a running turn without interrupting it. */
  default boolean supportsSteering() {
    return false;
  }

  /** Whether the turn in progress still runs in another mode than the one chosen since: its next turn takes it. */
  default boolean modePending() {
    return false;
  }

  /**
   * Offers the message to the current turn without starting, cancelling or widening the permissions of a turn.
   * Called on a worker outside the run's lock. Returns true on acceptance, false only when the message definitely
   * was not accepted. An exception means delivery is unconfirmed and the message must not be sent again automatically.
   */
  default boolean steer(Prompt prompt) throws SessionException {
    return false;
  }

  /** Asks the agent to stop the turn in progress; that turn still ends through the sink, as "cancelled". */
  void cancel();

  /** Whether {@link #stopSubagent} stops one subagent of the agent while the rest of its work goes on. */
  default boolean stopsSubagents() {
    return false;
  }

  /**
   * Stops the subagent whose provider call ID matches the requested item in the run's current agent session.
   *
   * @throws SessionException when the agent can't stop that subagent: the reason, for the person
   */
  default void stopSubagent(Predicate<String> matchesItem) throws SessionException {
    throw new SessionException("This agent can't stop one of its subagents. Interrupt stops the whole turn.");
  }

  /** Applies a new mode, model or effort from the next turn on; {@code false} when this agent can't change it now. */
  boolean configure(Settings settings);

  boolean alive();

  /** Stops the program and everything it started. */
  @Override
  void close();
}
