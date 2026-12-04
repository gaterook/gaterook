package com.gaterook.core.development.internal.agents;

import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Whether an account is signed in, as the agent's own status command says: {@code claude auth status},
 * {@code codex login status} or {@code cursor-agent status}, run like a sign-in (the account's variables, no stdin, the
 * minimal environment) for 10 s at most. GitHub Copilot and Antigravity have no command that only reads it, so their
 * accounts are never checked. Only what a command says in so many words counts: anything else is unknown, never signed
 * out. The output is parsed here and is never logged or kept; GateRook never reads a credential file, a keychain or a
 * token itself.
 */
public final class AccountStatus {

  /** What a check found. {@link #id()} is what the API says. */
  public enum State {
    SIGNED_IN("signedIn"), NOT_SIGNED_IN("notSignedIn"), UNKNOWN("unknown");

    private final String id;

    State(String id) {
      this.id = id;
    }

    public String id() {
      return id;
    }
  }

  /**
   * @param who       who the agent says is signed in, when it says so
   * @param checkedAt when the command was asked; {@code null} when nothing was asked
   */
  public record Result(State state, String who, Instant checkedAt) {
    public static final Result NOT_CHECKED = new Result(State.UNKNOWN, null, null);
  }

  public static final Duration TIMEOUT = Duration.ofSeconds(10);
  private static final int HEAD = 16_384;
  /** The commands that only read the sign-in, by agent; their own docs give them. */
  private static final Map<String, List<String>> COMMANDS = Map.of("claude-code", List.of("auth", "status"), "codex",
      List.of("login", "status"), "cursor", List.of("status"));
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final Pattern ANSI = Pattern.compile("\u001B\\[[0-9;?]*[ -/]*[@-~]");
  private static final Pattern NOT_LOGGED_IN = Pattern.compile("(?i)not logged in\\b.*");
  private static final Pattern LOGGED_IN = Pattern.compile("(?i)logged in\\b(?:\\s+as\\s+(\\S+))?.*");

  private final AgentProcessLauncher launcher;
  private final Path workDir;
  private final Duration timeout;
  private final Clock clock;

  public AccountStatus(AgentProcessLauncher launcher, Path workDir, Duration timeout, Clock clock) {
    this.launcher = launcher;
    this.workDir = workDir;
    this.timeout = timeout;
    this.clock = clock;
  }

  /** Whether the agent has a status command GateRook asks. */
  public static boolean checks(AgentSpec agent) {
    return COMMANDS.containsKey(agent.id());
  }

  /**
   * Asks {@code program} whether the account is signed in.
   *
   * @param env the account's variables, as {@code AgentCatalog.launch} makes them for a run of that account
   */
  public Result check(AgentSpec agent, Path program, Map<String, String> env) {
    List<String> args = COMMANDS.get(agent.id());
    if (args == null || program == null) {
      return Result.NOT_CHECKED;
    }
    Instant at = clock.instant();
    AgentDetector.Answer answer = AgentDetector.ask(launcher, program, args, workDir, env, timeout, HEAD);
    if (answer == null) {
      return new Result(State.UNKNOWN, null, at);
    }
    return agent.id().equals("claude-code") ? json(answer, at) : lines(answer, at);
  }

  /** Claude Code's JSON: {@code loggedIn}, and {@code email} for who. */
  private static Result json(AgentDetector.Answer answer, Instant at) {
    String text = answer.text();
    int start = text.indexOf('{');
    int end = text.lastIndexOf('}');
    JsonNode status;
    try {
      status = start < 0 || end < start ? null : JSON.readTree(text.substring(start, end + 1));
    } catch (JacksonException e) {
      status = null;
    }
    JsonNode loggedIn = status == null ? null : status.get("loggedIn");
    if (loggedIn == null || !loggedIn.isBoolean()) {
      return new Result(State.UNKNOWN, null, at);
    }
    if (!loggedIn.asBoolean()) {
      return new Result(State.NOT_SIGNED_IN, null, at);
    }
    JsonNode email = status.get("email");
    return answer.exit() == 0 ? new Result(State.SIGNED_IN, email != null && email.isString() ? name(email.asString())
        : null, at) : new Result(State.UNKNOWN, null, at);
  }

  /** Codex and Cursor: a line {@code Not logged in}, or {@code Logged in …} ({@code as <who>}) with exit code 0. */
  private static Result lines(AgentDetector.Answer answer, Instant at) {
    boolean out = false;
    boolean in = false;
    String who = null;
    for (String raw : answer.text().split("\\R")) {
      String line = ANSI.matcher(raw).replaceAll("").replaceFirst("^[^\\p{L}]+", "").strip();
      if (NOT_LOGGED_IN.matcher(line).matches()) {
        out = true;
        continue;
      }
      Matcher m = LOGGED_IN.matcher(line);
      if (m.matches()) {
        in = true;
        who = m.group(1) == null ? who : m.group(1);
      }
    }
    if (out == in) {
      return new Result(State.UNKNOWN, null, at);
    }
    return out ? new Result(State.NOT_SIGNED_IN, null, at)
        : answer.exit() == 0 ? new Result(State.SIGNED_IN, who == null ? null : name(who), at)
            : new Result(State.UNKNOWN, null, at);
  }

  /** A name to show: printable, 3 to 128 characters, without a closing full stop; {@code null} otherwise. */
  private static String name(String text) {
    String s = text.strip().replaceFirst("[.!,;:]+$", "");
    return s.length() < 3 || s.length() > 128 || s.codePoints().anyMatch(Character::isISOControl) ? null : s;
  }
}
