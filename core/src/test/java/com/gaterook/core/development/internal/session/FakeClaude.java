package com.gaterook.core.development.internal.session;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.NullNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * A stand-in for Claude Code's stream-json mode, run as a program by the tests. Each line of the person's message is a
 * command: {@code say <text>}, {@code write <file> <text>} (asks, then writes in its working folder), {@code bash
 * <command>} and {@code bashfail <command>} (asks, then ends as a command that failed), {@code read <path>} and
 * {@code grep <pattern>} (ask), {@code ask <question>} (AskUserQuestion),
 * {@code survey} (two questions at once, one of several picks), {@code edit <file> <old>|<new>} (an Edit that asks;
 * {@code \n} for a new line), {@code plan <text>} (ExitPlanMode),
 * {@code todo} (two steps, or the steps given as {@code +done|>in progress|pending}), {@code subagent} (text of a
 * subagent), {@code agent <description>} (a subagent that reads a file and finishes), {@code agentwait
 * <description>} (a subagent that works until GateRook stops its task), {@code agentmoved <description>} (a
 * subagent moved to the background: its call answers at once, and it works on after the turn until its notice),
 * {@code workflow <description>} (a workflow in the background: once the turn ends, it reports its agents and
 * finishes), {@code workflowwait <description>} (the same, until GateRook stops its task),
 * {@code half <text>} (text that never ends its block), {@code background <commands>} (leaves a command running in the
 * background, reported as Claude Code 2.1.332 does: its {@code Bash} call, the {@code background_tasks_changed} list
 * and a backgrounded {@code task_started}; once this turn ended and no {@code background.hold} is next to the program,
 * the command ends with its {@code task_notification} and an empty list, and Claude takes a turn by itself that runs
 * the commands, {@code \n} between them), {@code agentbg <description>} (a subagent in the background that works on
 * after the turn while {@code agent.hold} or {@code agent-<description>.hold} is next to the program, then ends, and
 * Claude takes a turn by itself that runs the commands in {@code agent.after}, else says {@code Heard from
 * <description>}; stopping its task or interrupting Claude stops it, and an interrupt is answered once it has
 * stopped),
 * {@code wait} (until interrupted), {@code hold} (the same, silently), {@code die} (exit 3),
 * {@code exit-after-reply} (exit 0 after reporting the turn result), {@code closeout} (closes
 * its output and goes on running), {@code mode} and {@code model} (say them), {@code limit} (ends the turn at the
 * account's usage limit), {@code report <tool> <json>} (calls that tool of GateRook's ticket server, as its MCP
 * configuration gives it, and says the answer). The first message of a stage's session, a plan review, a test plan or
 * one of the checks of the work ({@code tests}, {@code code-review}, {@code security}), GateRook's requests of
 * Close to the run's own session ({@code environment}, {@code retro}), and the branch actions chosen in Review
 * ({@code merge}, {@code pr}), go by files named after the stage next to the program: {@code <stage>.hold} holds the
 * turn while it is there, {@code <stage>.limit} ends it at the usage limit, {@code <stage>.write} names a file it tries
 * to write first, {@code <stage>.bash} a command it then asks to run with Bash, and {@code <stage>.json} is the report
 * it sends ({@code report_check} for a check); without one it says {@code no report}. It records every start
 * ({@code launches.jsonl}) and everything GateRook wrote to it ({@code stdin.jsonl}) in the folder of its
 * {@code --settings} file. Started with {@code CLAUDE_CODE_SDK_READS_SESSION_STATE=1}, it reports its session's
 * state as Claude Code does: {@code running} from the start of a turn, and {@code idle} once no turn waits and no work
 * of its own goes on in the background but shell commands. Its work in the background is listed in
 * {@code background_tasks_changed} frames.
 */
public final class FakeClaude {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final PrintStream OUT = new PrintStream(System.out, false, StandardCharsets.UTF_8);
  private static final Map<String, CompletableFuture<JsonNode>> REPLIES = new ConcurrentHashMap<>();
  private static final BlockingQueue<JsonNode> TURNS = new LinkedBlockingQueue<>();
  private static final AtomicInteger IDS = new AtomicInteger();
  private static volatile boolean interrupt;
  private static volatile String mode;
  private static volatile String model;
  private static int contextReads;
  /** The task GateRook asked to stop ({@code stop_task}). */
  private static volatile String stopTask;
  /** A command left running in the background: its call, its task and the commands of the turn its end begins. */
  private record Background(String call, String task, String commands) {}

  /** The command this turn leaves running in the background ({@code background}). */
  private static Background background;
  /** The call and task of the subagent that works on once the current turn ends ({@code agentmoved}). */
  private static String[] moved;
  /** The call, task and command of the workflow that runs once the current turn ends ({@code workflow}). */
  private static String[] workflow;
  /** Whether it reports its session's state, as Claude Code does for a host that reads it. */
  private static final boolean STATES = "1".equals(System.getenv("CLAUDE_CODE_SDK_READS_SESSION_STATE"));
  /** The session state it reported last. */
  private static String state;
  /** Its work in the background by task id, as {@code background_tasks_changed} lists it. Guards {@link #TURNS}' waits. */
  private static final Map<String, ObjectNode> BACKGROUND = new java.util.LinkedHashMap<>();
  private static String session;
  private static Path record;
  private static String mcpConfig;

  private FakeClaude() {}

  /** Writes a {@code claude} program into {@code bin} that starts this class in a JVM of the test's own. */
  public static Path install(Path bin) throws IOException {
    Files.createDirectories(bin);
    Path claude = bin.resolve("claude");
    Files.writeString(claude, "#!/bin/sh\nexec \"" + Path.of(System.getProperty("java.home"), "bin", "java")
        + "\" -XX:TieredStopAtLevel=1 -XX:+UseSerialGC -Dfake.claude.home=\"" + bin + "\" -cp \""
        + System.getProperty("java.class.path") + "\" " + FakeClaude.class.getName() + " \"$@\"\n");
    if (!claude.toFile().setExecutable(true)) {
      throw new IOException("can't make " + claude + " executable");
    }
    return claude;
  }

  public static void main(String[] args) throws Exception {
    List<String> argv = List.of(args);
    if (argv.contains("--safe-mode") && "stream-json".equals(arg(argv, "--output-format"))) {
      if ("Bash".equals(arg(argv, "--tools")) && "haiku".equals(arg(argv, "--model"))) {
        compileTurboAssignment();
        return;
      }
      if ("".equals(arg(argv, "--tools")) && "haiku".equals(arg(argv, "--model"))
          && arg(argv, "--input-format") == null) {
        JsonNode request = JSON.readTree(System.in);
        Files.writeString(Path.of(System.getProperty("fake.claude.home"), "reply-suggestions.log"),
            request + "\n", StandardCharsets.UTF_8, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        var result = object().put("type", "result").put("subtype", "success").put("is_error", false)
            .put("result", "{\"text\":\"Please include a timeout test.\"}");
        result.putObject("modelUsage").putObject("haiku").put("inputTokens", 30).put("outputTokens", 5);
        emit(result);
        return;
      }
      if ("".equals(arg(argv, "--tools")) && "stream-json".equals(arg(argv, "--input-format"))) {
        var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        JsonNode request = JSON.readTree(input.readLine());
        if (!"initialize".equals(request.at("/request/subtype").asString())) throw new AssertionError("Expected a model probe");
        ObjectNode reply = object().put("type", "control_response");
        reply.putObject("response").put("subtype", "success").put("request_id", request.get("request_id").asString())
            .putObject("response").putArray("models").addObject().put("value", "haiku").put("displayName", "Haiku");
        emit(reply);
        return;
      }
    }
    if (argv.contains("--safe-mode") && "text".equals(arg(argv, "--output-format"))) {
      JsonNode request = JSON.readTree(System.in);
      // One line for each completion GateRook asks for, so a test can count them.
      Files.writeString(Path.of(System.getProperty("fake.claude.home", "."), "completions.log"),
          request.at("/issue/title").asString("") + "\n", StandardCharsets.UTF_8, StandardOpenOption.CREATE,
          StandardOpenOption.APPEND);
      var choice = JSON.createArrayNode();
      if (request.at("/issue/title").asString("").contains("Refunds")) {
        for (JsonNode skill : request.path("skills")) {
          if ("refund-review".equals(skill.path(2).asString())) choice.add(skill.get(0));
        }
      }
      OUT.println(choice);
      return;
    }
    record = Path.of(arg(argv, "--settings")).getParent();
    mcpConfig = arg(argv, "--mcp-config");
    mode = arg(argv, "--permission-mode");
    model = arg(argv, "--model");
    session = arg(argv, "--session-id") != null ? arg(argv, "--session-id") : arg(argv, "--resume");
    ObjectNode launch = object();
    launch.set("argv", JSON.valueToTree(argv));
    launch.put("cwd", Path.of("").toAbsolutePath().toString());
    launch.put("gitCeiling", System.getenv("GIT_CEILING_DIRECTORIES"));
    launch.put("configDir", System.getenv("CLAUDE_CONFIG_DIR"));
    launch.put("apiKey", System.getenv("ANTHROPIC_API_KEY") != null);
    launch.put("pid", ProcessHandle.current().pid());
    append("launches.jsonl", launch);
    Thread.ofPlatform().daemon().start(FakeClaude::read);
    while (true) {
      JsonNode turn = TURNS.take();
      if (turn.isNull()) {
        break;
      }
      state("running");
      turn(turn);
      idleUnlessBusy();
    }
    System.exit(0);
  }

  /** Exercise each role against the actual files in the worktree GateRook provisioned for it. */
  private static void compileTurboAssignment() throws IOException {
    String prompt = new String(System.in.readAllBytes(), StandardCharsets.UTF_8);
    Path source = Path.of("TurboFixture.java");
    String result;
    if (prompt.contains("Verify the isolated Java compilation")) {
      var use = object().put("type", "assistant");
      use.putObject("message").putArray("content").addObject().put("type", "tool_use").put("name", "Bash")
          .put("id", "compile").putObject("input").put("command", "javac -d \"$TMPDIR\" TurboFixture.java");
      emit(use);
      int code = compileWorkerFixture(source);
      var reply = object().put("type", "user");
      reply.putObject("message").putArray("content").addObject().put("type", "tool_result")
          .put("tool_use_id", "compile").put("is_error", code != 0).put("content", "javac exit " + code);
      emit(reply);
      result = object().put("verdict", code == 0 ? "pass" : "fail").put("summary", "javac exit " + code).toString();
    } else if (prompt.contains("Review the isolated source change")) {
      boolean expected = Files.readString(source).equals("final class TurboFixture {}\n");
      result = object().put("verdict", expected ? "pass" : "fail").put("summary", "Inspected TurboFixture.java").toString();
    } else {
      if (!prompt.contains("Compile the TurboFixture class") || !Files.isRegularFile(Path.of(".git"))) {
        throw new IOException("Expected the compile assignment in a worker worktree");
      }
      Files.writeString(source, "final class TurboFixture {}\n", StandardCharsets.UTF_8);
      if (compileWorkerFixture(source) != 0) throw new IOException("Compilation failed");
      result = "Compiled TurboFixture.java";
    }
    emit(object().put("type", "result").put("subtype", "success").put("is_error", false).put("result", result));
  }

  private static int compileWorkerFixture(Path source) {
    return javax.tools.ToolProvider.getSystemJavaCompiler().run(null, OUT, System.err,
        "-d", System.getenv("TMPDIR"), source.toString());
  }

  private static void read() {
    try (BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
      String line;
      while ((line = in.readLine()) != null) {
        JsonNode f = JSON.readTree(line);
        append("stdin.jsonl", f);
        switch (f.get("type").asString()) {
          case "control_request" -> control(f.get("request_id").asString(), f.get("request"));
          case "control_response" -> {
            CompletableFuture<JsonNode> reply = REPLIES.remove(f.get("response").get("request_id").asString());
            if (reply != null) {
              reply.complete(f.get("response"));
            }
          }
          case "user" -> {
            if ("next".equals(f.path("priority").asString(""))) lifecycle(f, "queued");
            ObjectNode echo = ((ObjectNode) f).deepCopy();
            echo.put("isReplay", true);
            emit(echo);
            TURNS.add(f);
          }
          default -> {
          }
        }
      }
    } catch (IOException e) {
      // stdin closed
    }
    TURNS.add(NullNode.instance);
  }

  private static void control(String id, JsonNode request) {
    ObjectNode body = object();
    String error = null;
    switch (request.get("subtype").asString()) {
      case "initialize" -> body.putArray("commands");
      case "get_context_usage" -> {
        if ("meter-fixture".equals(model) && "summary".equals(request.path("detail").asString(""))) {
          body.put("totalTokens", ++contextReads * 123).put("maxTokens", 180000).put("rawMaxTokens", 200000);
          body.putArray("memoryFiles").addObject().put("path", "/private/file");
        } else error = "unsupported";
      }
      case "get_usage" -> {
        if ("meter-fixture".equals(model) && request.path("skip_behaviors").asBoolean(false)) {
          body.put("subscription_type", "max").put("rate_limits_available", true);
          var limits = body.putObject("rate_limits");
          limits.putObject("five_hour").put("utilization", 0.5);
          limits.putObject("seven_day").put("utilization", 71).put("resets_at", "2030-03-17T17:46:40Z");
          limits.putObject("seven_day_opus").putNull("utilization");
          body.putObject("session").put("total_cost_usd", 999);
        } else error = "unsupported";
      }
      case "interrupt" -> {
        interrupt = true;
        // Claude Code stops its subagents in the background before it answers.
        awaitBackgroundStopped();
      }
      case "stop_task" -> stopTask = request.get("task_id").asString();
      case "set_permission_mode" -> mode = request.get("mode").asString();
      case "apply_flag_settings" -> {
        if (Files.exists(record.resolve("refuse-ultracode"))) {
          error = "Ultracode refused";
        } else if (!request.at("/settings/ultracode").isBoolean() && !request.at("/settings/fastMode").isBoolean()) {
          error = "Expected an Ultracode or Fast mode setting";
        }
      }
      case "set_model" -> {
        if ("broken".equals(request.get("model").asString())) {
          error = "Unknown model broken";
        } else {
          model = request.get("model").asString();
        }
      }
      default -> error = "unsupported";
    }
    ObjectNode response = object().put("subtype", error == null ? "success" : "error").put("request_id", id);
    if (error == null) {
      response.set("response", body);
    } else {
      response.put("error", error);
    }
    ObjectNode frame = object().put("type", "control_response");
    frame.set("response", response);
    emit(frame);
  }

  private static void turn(JsonNode turn) throws Exception {
    interrupt = false;
    JsonNode content = turn.get("message").get("content");
    String text = content.isString() ? content.asString() : content.get(0).get("text").asString();
    emit(object().put("type", "system").put("subtype", "init").put("session_id", session).put("model", model)
        .put("permissionMode", mode));
    String stage = text.startsWith("You review a plan for") ? "plan-review"
        : text.startsWith("You write the test plan for") ? "test-plan"
        : text.startsWith("You check the work on") ? check(text)
        // Close's requests to the run's own session go by the files of their part too.
        : text.contains("asked you to check it on the test environment") ? "environment"
        : text.contains("is merged and checked. Look back at this task") ? "retro"
        // A branch action chosen in Review, which a reopened conversation gets after GateRook's task context.
        : text.contains("Merge the reviewed work for \"") ? "merge"
        : text.contains("Create a pull request into each selected target branch.") ? "pr" : null;
    if (stage != null) {
      stageTurn(turn, stage);
      return;
    }
    for (String line : text.split("\n")) {
      // GateRook sends messages that waited for one turn as one, a blank line apart.
      if (line.isBlank()) continue;
      String cmd = line.contains(" ") ? line.substring(0, line.indexOf(' ')) : line;
      String rest = line.contains(" ") ? line.substring(line.indexOf(' ') + 1) : "";
      switch (cmd) {
        case "steer-join", "steer-next", "steer-discard" -> {
          lifecycle(turn, "started");
          say("Ready for input");
          JsonNode followup = TURNS.poll(30, TimeUnit.SECONDS);
          if (followup == null || followup.isNull()) throw new IOException("Missing follow-up");
          if ("steer-discard".equals(cmd)) {
            lifecycle(followup, "discarded");
            turnResult(List.of(turn), 0);
            return;
          }
          boolean separate = "steer-next".equals(cmd);
          if (separate) turnResult(List.of(turn), 1);
          lifecycle(followup, "started");
          if (separate) tool("Read", object().put("file_path", "README.md"), null);
          say("Received " + followup.at("/message/content/0/text").asString());
          if (!separate) lifecycle(followup, "completed");
          turnResult(separate ? List.of(followup) : List.of(turn, followup), 0);
          if (separate) lifecycle(followup, "completed");
          return;
        }
        case "say" -> say(rest);
        case "background" -> background(rest.replace("\\n", "\n"));
        case "limit" -> {
          limited();
          return;
        }
        case "exit-after-reply" -> TURNS.add(NullNode.instance);
        case "mode" -> say("mode " + mode);
        case "model" -> say("model " + model);
        case "report" -> {
          String tool = rest.substring(0, rest.indexOf(' '));
          say("report " + tool + ": " + report(tool, JSON.readTree(rest.substring(rest.indexOf(' ') + 1))));
        }
        case "write" -> {
          String file = rest.substring(0, rest.indexOf(' '));
          String body = rest.substring(rest.indexOf(' ') + 1);
          JsonNode answer = tool("Write", object().put("file_path", file).put("content", body), null);
          if (answer == null) {
            cancelled();
            return;
          }
          boolean allowed = "allow".equals(answer.get("behavior").asString());
          if (allowed) {
            Files.writeString(Path.of(file).isAbsolute() ? Path.of(file) : Path.of("").toAbsolutePath()
                .resolve(file), body);
          }
          result(last(), allowed ? "File created" : answer.get("message").asString(), !allowed);
        }
        case "git-base" -> {
          String target = "refs/heads/" + rest;
          List<String> argv = List.of("git", "symbolic-ref", "refs/worktree/gaterook-base", target);
          JsonNode answer = tool("Bash", object().put("command", String.join(" ", argv)), null);
          if (answer == null) { cancelled(); return; }
          boolean allowed = "allow".equals(answer.get("behavior").asString());
          boolean ok = allowed && new ProcessBuilder(argv).start().waitFor() == 0;
          result(last(), ok ? "Recorded the base" : "Base update failed", !ok);
        }
        case "bash", "bashfail", "read", "grep" -> {
          boolean shell = cmd.startsWith("bash");
          ObjectNode input = shell ? object().put("command", rest).put("description", "Run " + rest)
              : "grep".equals(cmd) ? object().put("pattern", rest) : object().put("file_path", rest);
          String name = shell ? "Bash" : "grep".equals(cmd) ? "Grep" : "Read";
          JsonNode answer = tool(name, input, rest.startsWith("/") ? rest : null);
          if (answer == null) {
            cancelled();
            return;
          }
          boolean allowed = "allow".equals(answer.get("behavior").asString());
          boolean failed = !allowed || "bashfail".equals(cmd);
          result(last(), !allowed ? answer.get("message").asString() : failed ? "Exit code 1" : "ran " + rest, failed);
        }
        case "ask" -> {
          ObjectNode input = object();
          ObjectNode q = input.putArray("questions").addObject().put("question", rest).put("header", "Q")
              .put("multiSelect", false);
          q.putArray("options").add(object().put("label", "Yes").put("description", "Go on"))
              .add(object().put("label", "No"));
          JsonNode answer = tool("AskUserQuestion", input, null);
          if (answer == null) {
            cancelled();
            return;
          }
          say("allow".equals(answer.get("behavior").asString())
              ? "answer: " + answer.get("updatedInput").get("answers").get(rest).asString() : "no answer");
        }
        case "edit" -> {
          String file = rest.substring(0, rest.indexOf(' '));
          String[] change = rest.substring(rest.indexOf(' ') + 1).replace("\\n", "\n").split("\\|", 2);
          JsonNode answer = tool("Edit", object().put("file_path", file).put("old_string", change[0])
              .put("new_string", change[1]), null);
          if (answer == null) {
            cancelled();
            return;
          }
          boolean allowed = "allow".equals(answer.get("behavior").asString());
          result(last(), allowed ? "edited" : answer.get("message").asString(), !allowed);
        }
        case "plan" -> {
          JsonNode answer = tool("ExitPlanMode", object().put("plan", rest.replace("\\n", "\n")), null);
          if (answer == null) {
            cancelled();
            return;
          }
          boolean allowed = "allow".equals(answer.get("behavior").asString());
          result(last(), allowed ? "Plan approved" : answer.get("message").asString(), !allowed);
          say(allowed ? "plan approved" : "plan sent back: " + answer.get("message").asString());
        }
        case "survey" -> {
          ObjectNode input = object();
          ArrayNode questions = input.putArray("questions");
          ObjectNode db = questions.addObject().put("question", "Which database?").put("header", "Database")
              .put("multiSelect", false);
          db.putArray("options").add(object().put("label", "PostgreSQL").put("description", "Relational, durable"))
              .add(object().put("label", "Redis").put("description", "In memory"));
          ObjectNode checks = questions.addObject().put("question", "Which checks?").put("header", "Checks")
              .put("multiSelect", true);
          checks.putArray("options").add(object().put("label", "Lint")).add(object().put("label", "Tests"));
          JsonNode answer = tool("AskUserQuestion", input, null);
          if (answer == null) {
            cancelled();
            return;
          }
          say("allow".equals(answer.get("behavior").asString())
              ? "answers: " + JSON.writeValueAsString(answer.get("updatedInput").get("answers")) : "no answer");
        }
        case "todo" -> {
          ObjectNode input = object();
          ArrayNode todos = input.putArray("todos");
          if (rest.isBlank()) {
            todos.addObject().put("content", "Find the bug").put("status", "in_progress").put("activeForm", "Finding");
            todos.addObject().put("content", "Fix it").put("status", "pending").put("activeForm", "Fixing");
          }
          for (String step : rest.isBlank() ? new String[0] : rest.split("\\|")) {
            String status = step.startsWith("+") ? "completed" : step.startsWith(">") ? "in_progress" : "pending";
            String words = step.replaceFirst("^[+>]", "").strip();
            todos.addObject().put("content", words).put("status", status).put("activeForm", words);
          }
          String id = id("toolu_");
          assistant(id("msg_"), toolUse(id, "TodoWrite", input), null);
          result(id, "Todos updated", false);
        }
        case "subagent" -> assistant(id("msg_"), object().put("type", "text").put("text",
            "subagent text"), "toolu_parent");
        case "agentbg" -> {
          // Claude Code acknowledges the message it works on; a host can then offer it more.
          lifecycle(turn, "started");
          String call = id("toolu_");
          String task = id("task_");
          assistant(id("msg_"), toolUse(call, "Agent", object().put("description", rest).put("prompt", "Please " + rest)
              .put("subagent_type", "general-purpose").put("run_in_background", true)), null);
          backgroundStarted(task, "local_agent", rest);
          emit(object().put("type", "system").put("subtype", "task_started").put("task_id", task)
              .put("tool_use_id", call).put("description", rest).put("task_type", "local_agent")
              .put("is_backgrounded", true));
          result(call, "Async agent launched successfully.", false);
          Thread.ofPlatform().daemon().start(() -> backgroundAgent(call, task, rest));
        }
        case "agent", "agentwait" -> {
          String call = id("toolu_");
          String task = id("task_");
          assistant(id("msg_"), toolUse(call, "Task", object().put("description", rest).put("prompt", "Please " + rest)
              .put("subagent_type", "general-purpose")), null);
          emit(object().put("type", "system").put("subtype", "task_started").put("task_id", task)
              .put("tool_use_id", call).put("description", rest).put("is_backgrounded", false));
          String read = id("toolu_");
          assistant(id("msg_"), toolUse(read, "Read", object().put("file_path", "README.md")), call);
          result(read, "# Read me", false, call);
          // Its to-do list is its own: the run's plan stays as it was.
          ObjectNode todos = object();
          todos.putArray("todos").addObject().put("content", "Its own step").put("status", "pending");
          assistant(id("msg_"), toolUse(id("toolu_"), "TodoWrite", todos), call);
          boolean waits = "agentwait".equals(cmd);
          long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
          while (waits && !task.equals(stopTask) && !interrupt && System.nanoTime() < until) {
            Thread.sleep(20);
          }
          emit(object().put("type", "system").put("subtype", "task_notification").put("task_id", task)
              .put("tool_use_id", call).put("status", waits ? "stopped" : "completed")
              .put("summary", waits ? "Stopped" : "Found the answer"));
          result(call, waits ? "The task was stopped" : "The answer is 42", waits, null);
        }
        case "agentmoved" -> {
          // Claude Code 2.1 moves a foreground subagent to the background (Ctrl+B, or after a while by itself): its
          // task started in the foreground, and its call answers at once while it works on.
          String call = id("toolu_");
          String task = id("task_");
          assistant(id("msg_"), toolUse(call, "Agent", object().put("description", rest).put("prompt", "Please " + rest)
              .put("subagent_type", "general-purpose")), null);
          emit(object().put("type", "system").put("subtype", "task_started").put("task_id", task)
              .put("tool_use_id", call).put("description", rest).put("task_type", "local_agent")
              .put("subagent_type", "general-purpose").put("is_backgrounded", false));
          String read = id("toolu_");
          assistant(id("msg_"), toolUse(read, "Read", object().put("file_path", "README.md")), call);
          result(read, "# Read me", false, call);
          ObjectNode moving = object().put("type", "system").put("subtype", "task_updated").put("task_id", task);
          moving.putObject("patch").put("is_backgrounded", true);
          emit(moving);
          result(call, "Async agent launched successfully.\nagentId: a1 (internal ID - do not mention to user.)", false,
              null, object().put("isAsync", true).put("status", "async_launched").put("agentId", "a1")
                  .put("description", rest));
          moved = new String[] {call, task};
        }
        case "workflow", "workflowwait" -> {
          String call = id("toolu_");
          String task = id("task_");
          String script = "export const meta = { name: 'review', description: '" + rest + "' }\n"
              + "await agent('Review the API')";
          assistant(id("msg_"), toolUse(call, "Workflow", object().put("script", script)), null);
          // Claude starts the workflow's task before it answers the call: the workflow runs in the background.
          emit(object().put("type", "system").put("subtype", "task_started").put("task_id", task)
              .put("tool_use_id", call).put("description", rest).put("task_type", "local_workflow")
              .put("workflow_name", "review").put("prompt", script));
          result(call, "Workflow launched in background. Task ID: " + task + " Summary: " + rest
              + "  You will be notified when it completes.", false, null, object().put("status", "async_launched")
              .put("taskId", task).put("taskType", "local_workflow").put("workflowName", "review")
              .put("runId", "wf_" + task).put("summary", rest));
          workflow = new String[] {call, task, cmd};
        }
        case "half" -> {
          String msg = id("msg_");
          stream(msg, object().put("type", "message_start").set("message", object().put("id", msg)));
          stream(msg, object().put("type", "content_block_start").put("index", 0).set("content_block",
              object().put("type", "text").put("text", "")));
          ObjectNode delta = object().put("type", "content_block_delta").put("index", 0);
          delta.set("delta", object().put("type", "text_delta").put("text", rest));
          stream(msg, delta);
        }
        case "hold", "listen" -> {
          // listen: takes the prompt, then stays silent until it is interrupted.
          if ("listen".equals(cmd)) lifecycle(turn, "started");
          long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
          while (!interrupt && System.nanoTime() < until) {
            Thread.sleep(20);
          }
          cancelled();
          return;
        }
        case "closeout" -> {
          OUT.flush();
          System.out.close();
          Thread.sleep(60_000);
        }
        case "wait" -> {
          // The TurboCode instructions include a sentence starting with "wait".
          if (!rest.isBlank()) continue;
          say("waiting");
          long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
          while (!interrupt && System.nanoTime() < until) {
            Thread.sleep(20);
          }
          Path hold = record.resolve("interrupt.hold");
          if (Files.exists(hold)) {
            say("Finishing the interrupted turn");
            while (Files.exists(hold) && System.nanoTime() < until) Thread.sleep(20);
          }
          cancelled();
          return;
        }
        case "die" -> {
          System.err.println("fatal: boom");
          System.err.flush();
          Runtime.getRuntime().halt(3);
        }
        default -> say("unknown " + line);
      }
    }
    ObjectNode limit = object().put("type", "rate_limit_event");
    limit.putObject("rate_limit_info").put("status", "allowed").put("rateLimitType", "five_hour")
        .put("utilization", 0.42).put("resetsAt", 1_900_000_000L);
    emit(limit);
    // A turn Claude took by itself answers no message of GateRook's.
    turnResult(turn.has("uuid") ? List.of(turn) : List.<JsonNode>of(), 0);
    if (moved != null) {
      String call = moved[0];
      String task = moved[1];
      moved = null;
      // The subagent works on after the turn and ends with its notice.
      String grep = id("toolu_");
      assistant(id("msg_"), toolUse(grep, "Grep", object().put("pattern", "TODO")), call);
      result(grep, "src/App.java", false, call);
      emit(object().put("type", "system").put("subtype", "task_notification").put("task_id", task)
          .put("tool_use_id", call).put("status", "completed").put("summary", "Found it"));
    }
    if (workflow != null) {
      String[] run = workflow;
      workflow = null;
      workflowRuns(run[0], run[1], "workflowwait".equals(run[2]));
    }
    if (background != null) {
      Background running = background;
      background = null;
      // Claude Code doesn't wait for a shell command: its session is idle until the command ends.
      idleUnlessBusy();
      // The command runs on after the turn while background.hold is there; its end comes as a turn of its own.
      Path hold = Path.of(System.getProperty("fake.claude.home", ".")).resolve("background.hold");
      Thread.ofPlatform().daemon().start(() -> {
        long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(60);
        try {
          while (Files.exists(hold) && System.nanoTime() < until) Thread.sleep(20);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          return;
        }
        synchronized (BACKGROUND) {
          // The command it left running in the background ends: Claude reads the notice as a turn of its own.
          emit(object().put("type", "system").put("subtype", "task_updated").put("task_id", running.task())
              .set("patch", object().put("status", "completed")));
          emit(object().put("type", "system").put("subtype", "task_notification").put("task_id", running.task())
              .put("tool_use_id", running.call()).put("status", "completed")
              .put("summary", "Background command \"Run the tests\" completed (exit code 0)"));
          TURNS.add(ownTurn(running.commands()));
          backgroundEnded(running.task());
        }
      });
    }
  }

  /** Starts a command in the background as Claude Code does: its call answers at once, and the task runs on. */
  private static void background(String commands) {
    String call = id("toolu_");
    String task = id("b");
    assistant(id("msg_"), toolUse(call, "Bash", object().put("command", "./run-tests")
        .put("description", "Run the tests").put("run_in_background", true)), null);
    backgroundStarted(task, "local_bash", "Run the tests");
    emit(object().put("type", "system").put("subtype", "task_started").put("task_id", task).put("tool_use_id", call)
        .put("description", "Run the tests").put("is_backgrounded", true).put("task_type", "local_bash"));
    result(call, "Command running in background with ID: " + task + ".", false);
    background = new Background(call, task, commands);
  }

  /** A turn Claude takes by itself: the notice it reads, here the commands it then runs. */
  private static ObjectNode ownTurn(String commands) {
    ObjectNode own = object().put("type", "user");
    own.putObject("message").put("role", "user").putArray("content").addObject().put("type", "text")
        .put("text", commands);
    return own;
  }

  /**
   * A subagent in the background ({@code agentbg}): it works while {@code agent.hold} is next to the program, then
   * reads a file and ends, and Claude takes a turn by itself to read what it found. Stopping its task or an interrupt
   * stops it instead, and Claude takes no turn for that.
   */
  private static void backgroundAgent(String call, String task, String description) {
    Path home = Path.of(System.getProperty("fake.claude.home", "."));
    Path hold = home.resolve("agent.hold");
    Path own = home.resolve("agent-" + description + ".hold");
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
    String after;
    try {
      while ((Files.exists(hold) || Files.exists(own)) && !task.equals(stopTask) && !interrupt
          && System.nanoTime() < until) {
        Thread.sleep(20);
      }
      Path commands = home.resolve("agent.after");
      after = Files.exists(commands) ? Files.readString(commands).strip() : "say Heard from " + description;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return;
    } catch (IOException e) {
      throw new IllegalStateException(e);
    }
    boolean stopped = task.equals(stopTask) || interrupt;
    if (!stopped) {
      String read = id("toolu_");
      assistant(id("msg_"), toolUse(read, "Read", object().put("file_path", "README.md")), call);
      result(read, "# Read me", false, call);
    }
    synchronized (BACKGROUND) {
      emit(object().put("type", "system").put("subtype", "task_notification").put("task_id", task)
          .put("tool_use_id", call).put("status", stopped ? "stopped" : "completed")
          .put("summary", stopped ? "Stopped" : "Reviewed " + description));
      if (!stopped) TURNS.add(ownTurn(after));
      backgroundEnded(task);
    }
    if (stopped) idleUnlessBusy();
  }

  /** Waits, up to two seconds, for its subagents in the background to stop after an interrupt. */
  private static void awaitBackgroundStopped() {
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
    while (System.nanoTime() < until) {
      synchronized (BACKGROUND) {
        if (BACKGROUND.values().stream().allMatch(t -> "local_bash".equals(t.path("task_type").asString()))) return;
      }
      try {
        Thread.sleep(10);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        return;
      }
    }
  }

  /** Reports the session's state when it changes, if the host reads it. */
  private static synchronized void state(String next) {
    if (!STATES || next.equals(state)) return;
    state = next;
    emit(object().put("type", "system").put("subtype", "session_state_changed").put("state", next)
        .put("sdk_host_only", true).put("session_id", session));
  }

  /**
   * Idle once no turn waits and no work of its own goes on in the background, as Claude Code reports it: a shell
   * command in the background doesn't keep the session running.
   */
  private static void idleUnlessBusy() {
    synchronized (BACKGROUND) {
      boolean working = BACKGROUND.values().stream().anyMatch(t -> !"local_bash".equals(t.path("task_type").asString()));
      if (!working && TURNS.isEmpty()) state("idle");
    }
  }

  private static void backgroundStarted(String task, String type, String description) {
    synchronized (BACKGROUND) {
      BACKGROUND.put(task, object().put("task_id", task).put("task_type", type).put("description", description));
      backgroundChanged();
    }
  }

  private static void backgroundEnded(String task) {
    synchronized (BACKGROUND) {
      if (BACKGROUND.remove(task) != null) backgroundChanged();
    }
  }

  /** What runs in the background now. Under {@link #BACKGROUND}. */
  private static void backgroundChanged() {
    ObjectNode f = object().put("type", "system").put("subtype", "background_tasks_changed").put("session_id", session);
    ArrayNode tasks = f.putArray("tasks");
    BACKGROUND.values().forEach(tasks::add);
    emit(f);
  }

  /** The check a separate session makes, by what its first message asks of it. */
  private static String check(String text) {
    return text.contains("You test the work by its test plan.") ? "tests"
        : text.contains("You review the code.") ? "code-review" : "security";
  }

  /** A stage session's turn, as the files of its stage next to the program say. */
  private static void stageTurn(JsonNode turn, String stage) throws Exception {
    Path home = Path.of(System.getProperty("fake.claude.home", "."));
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
    while (Files.exists(home.resolve(stage + ".hold")) && !interrupt && System.nanoTime() < until) {
      Thread.sleep(20);
    }
    if (interrupt) {
      cancelled();
      return;
    }
    if (Files.exists(home.resolve(stage + ".limit"))) {
      limited();
      return;
    }
    Path write = home.resolve(stage + ".write");
    if (Files.exists(write)) {
      // A session that tries to change a file in its worktree, as the tests check might to add a test.
      JsonNode answer = tool("Write", object().put("file_path", Files.readString(write).strip())
          .put("content", "added by a check\n"), null);
      if (answer == null) {
        cancelled();
        return;
      }
      boolean allowed = "allow".equals(answer.get("behavior").asString());
      result(last(), allowed ? "File created" : answer.get("message").asString(), !allowed);
    }
    Path bash = home.resolve(stage + ".bash");
    if (Files.exists(bash)) {
      // A command of the session, such as a branch action's look at the target: GateRook decides it as it asks.
      String command = Files.readString(bash).strip();
      JsonNode answer = tool("Bash", object().put("command", command).put("description", "Run " + command), null);
      if (answer == null) {
        cancelled();
        return;
      }
      boolean allowed = "allow".equals(answer.get("behavior").asString());
      result(last(), allowed ? "ran " + command : answer.get("message").asString(), !allowed);
    }
    Path report = home.resolve(stage + ".json");
    boolean check = List.of("tests", "code-review", "security").contains(stage);
    String tool = check ? "report_check" : "report_" + stage.replace('-', '_');
    say(Files.exists(report) ? stage + " " + report(tool, JSON.readTree(Files.readString(report))) : "no report");
    turnResult(List.of(turn), 0);
  }

  /** The turn ends at the account's usage limit, as Claude Code ends one: it resets at 2030-03-17T17:46:40Z. */
  private static void limited() {
    ObjectNode limit = object().put("type", "rate_limit_event");
    limit.putObject("rate_limit_info").put("status", "rejected").put("rateLimitType", "five_hour")
        .put("utilization", 1.0).put("resetsAt", 1_900_000_000L);
    emit(limit);
    emit(object().put("type", "assistant").put("session_id", session).put("error", "rate_limit")
        .putNull("parent_tool_use_id"));
    emit(object().put("type", "result").put("subtype", "error_during_execution").put("is_error", true)
        .put("result", "You've hit your limit").put("session_id", session));
  }

  /**
   * Calls a tool of GateRook's ticket server as Claude would, at the address and with the token of its MCP
   * configuration: the answer's {@code next}, or {@code error: } and what GateRook said.
   */
  private static String report(String tool, JsonNode args) throws Exception {
    JsonNode server = JSON.readTree(Files.readString(Path.of(mcpConfig))).path("mcpServers")
        .path(AgentSession.Endpoint.TICKET_SERVER);
    ObjectNode call = object().put("jsonrpc", "2.0").put("id", IDS.incrementAndGet()).put("method", "tools/call");
    call.putObject("params").put("name", tool).set("arguments", args);
    HttpRequest request = HttpRequest.newBuilder(URI.create(server.get("url").asString()))
        .header("Authorization", server.at("/headers/Authorization").asString())
        .header("Content-Type", "application/json").header("Accept", "application/json, text/event-stream")
        .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(call))).build();
    try (HttpClient http = HttpClient.newHttpClient()) {
      JsonNode answer = JSON.readTree(http.send(request, HttpResponse.BodyHandlers.ofString()).body());
      JsonNode result = answer.path("result");
      // A report's answer says what comes next; a merge's says what was merged.
      return answer.has("error") ? "error: " + answer.at("/error/message").asString()
          : result.path("isError").asBoolean() ? "error: " + result.at("/content/0/text").asString()
          : result.path("structuredContent").has("next") ? result.at("/structuredContent/next").asString()
          : result.at("/structuredContent/message").asString();
    }
  }

  private static void lifecycle(JsonNode user, String state) {
    emit(object().put("type", "command_lifecycle").put("command_uuid", user.path("uuid").asString())
        .put("state", state).put("session_id", session));
  }

  private static void turnResult(List<JsonNode> messages, int queued) {
    ObjectNode done = object().put("type", "result").put("subtype", "success").put("is_error", false)
        .put("result", "done").put("session_id", session).put("total_cost_usd", 0.0123);
    done.put("queued_turn_count", queued);
    ArrayNode ids = done.putArray("user_message_uuids");
    for (JsonNode message : messages) ids.add(message.path("uuid").asString());
    done.putObject("usage").put("input_tokens", 10).put("output_tokens", 5);
    if ("usage-fixture".equals(model)) {
      String folder = record.getFileName().toString();
      String billed = folder.endsWith("-test-plan") ? "fixture-test-plan"
          : folder.endsWith("-plan-review") ? "fixture-plan-review" : "fixture-main";
      done.putObject("modelUsage").putObject(billed).put("inputTokens", 10).put("cacheReadInputTokens", 4)
          .put("outputTokens", 5).put("costUSD", 0.0123);
    }
    emit(done);
  }

  private static String lastTool;

  private static String last() {
    return lastTool;
  }

  /** Streams a tool call, asks GateRook, and returns its answer, or {@code null} when interrupted meanwhile. */
  private static JsonNode tool(String name, ObjectNode input, String blocked) throws Exception {
    String id = id("toolu_");
    lastTool = id;
    String msg = id("msg_");
    stream(msg, object().put("type", "message_start").set("message", object().put("id", msg)));
    ObjectNode start = object().put("type", "content_block_start").put("index", 0);
    start.set("content_block", object().put("type", "tool_use").put("id", id).put("name", name).set("input",
        object()));
    stream(msg, start);
    String whole = JSON.writeValueAsString(input);
    for (String part : List.of(whole.substring(0, whole.length() / 2), whole.substring(whole.length() / 2))) {
      ObjectNode delta = object().put("type", "content_block_delta").put("index", 0);
      delta.set("delta", object().put("type", "input_json_delta").put("partial_json", part));
      stream(msg, delta);
    }
    assistant(msg, toolUse(id, name, input), null);
    stream(msg, object().put("type", "content_block_stop").put("index", 0));
    stream(msg, object().put("type", "message_stop"));
    String requestId = id("req-");
    ObjectNode request = object().put("subtype", "can_use_tool").put("tool_name", name).put("display_name", name)
        .put("tool_use_id", id);
    request.set("input", input);
    request.putArray("permission_suggestions").addObject().put("type", "addDirectories").put("destination",
        "session").putArray("directories").add("/");
    if (blocked != null) {
      request.put("blocked_path", blocked);
    }
    CompletableFuture<JsonNode> reply = new CompletableFuture<>();
    REPLIES.put(requestId, reply);
    ObjectNode frame = object().put("type", "control_request").put("request_id", requestId);
    frame.set("request", request);
    emit(frame);
    while (!reply.isDone()) {
      if (interrupt) {
        REPLIES.remove(requestId);
        emit(object().put("type", "control_cancel_request").put("request_id", requestId));
        return null;
      }
      Thread.sleep(10);
    }
    return reply.get().get("response");
  }

  private static void say(String text) {
    String msg = id("msg_");
    stream(msg, object().put("type", "message_start").set("message", object().put("id", msg)));
    stream(msg, object().put("type", "content_block_start").put("index", 0).set("content_block",
        object().put("type", "text").put("text", "")));
    for (String part : List.of(text.substring(0, text.length() / 2), text.substring(text.length() / 2))) {
      ObjectNode delta = object().put("type", "content_block_delta").put("index", 0);
      delta.set("delta", object().put("type", "text_delta").put("text", part));
      stream(msg, delta);
    }
    assistant(msg, object().put("type", "text").put("text", text), null);
    stream(msg, object().put("type", "content_block_stop").put("index", 0));
    stream(msg, object().put("type", "message_stop"));
  }

  private static void result(String toolUseId, String text, boolean error) {
    result(toolUseId, text, error, null);
  }

  private static void result(String toolUseId, String text, boolean error, String parent) {
    result(toolUseId, text, error, parent, null);
  }

  /** A tool's result; {@code toolUseResult} is the structured result Claude Code adds beside the text. */
  private static void result(String toolUseId, String text, boolean error, String parent, JsonNode toolUseResult) {
    ObjectNode user = object().put("type", "user").put("session_id", session);
    if (parent == null) {
      user.putNull("parent_tool_use_id");
    } else {
      user.put("parent_tool_use_id", parent);
    }
    ObjectNode message = user.putObject("message").put("role", "user");
    message.putArray("content").addObject().put("type", "tool_result").put("tool_use_id", toolUseId)
        .put("content", text).put("is_error", error);
    if (toolUseResult != null) {
      user.set("tool_use_result", toolUseResult);
    }
    emit(user);
  }

  /**
   * A workflow's run after its turn, as Claude Code 2.1 reports it: its agents in the {@code workflow_progress} of its
   * {@code task_progress} frames, the whole list again now and then, and its {@code task_notification} at the end,
   * with the agents' last states when it completed. {@code waits}: it runs until GateRook stops its task.
   */
  private static void workflowRuns(String call, String task, boolean waits) throws InterruptedException {
    long now = System.currentTimeMillis();
    ArrayNode working = JSON.createArrayNode();
    working.addObject().put("type", "workflow_phase").put("index", 0).put("title", "Review");
    working.addObject().put("type", "workflow_agent").put("index", 0).put("label", "API logic").put("phaseIndex", 0)
        .put("phaseTitle", "Review").put("state", "progress").put("startedAt", now).put("toolCalls", 3)
        .put("lastToolName", "Read");
    working.addObject().put("type", "workflow_agent").put("index", 1).put("label", "UI rules").put("phaseIndex", 0)
        .put("phaseTitle", "Review").put("state", "done").put("startedAt", now).put("resultPreview", "No findings");
    working.addObject().put("type", "workflow_agent").put("index", 2).put("label", "Copy").put("state", "start")
        .put("queuedAt", now);
    for (boolean resent : List.of(false, true)) {
      ObjectNode progress = object().put("type", "system").put("subtype", "task_progress").put("task_id", task)
          .put("tool_use_id", call).put("description", "Review: API logic").put("last_tool_name", "API logic");
      progress.putObject("usage").put("total_tokens", 1200).put("tool_uses", 3).put("duration_ms", 900);
      progress.set("workflow_progress", working);
      if (resent) progress.put("resent", true);
      emit(progress);
    }
    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
    while (waits && !task.equals(stopTask) && !interrupt && System.nanoTime() < until) {
      Thread.sleep(20);
    }
    ObjectNode end = object().put("type", "system").put("subtype", "task_notification").put("task_id", task)
        .put("tool_use_id", call).put("status", waits ? "stopped" : "completed")
        .put("summary", waits ? "Dynamic workflow" : "Found 2 issues").put("output_file", "");
    if (!waits) {
      ArrayNode last = working.deepCopy();
      ((ObjectNode) last.get(1)).put("state", "done").put("resultPreview", "Two findings");
      ((ObjectNode) last.get(3)).put("state", "done").put("startedAt", now).put("resultPreview", "Copy reads well");
      end.set("workflow_progress", last);
    }
    emit(end);
  }

  private static void cancelled() {
    emit(object().put("type", "result").put("subtype", "error_during_execution").put("is_error", true)
        .put("session_id", session));
  }

  private static ObjectNode toolUse(String id, String name, JsonNode input) {
    ObjectNode b = object().put("type", "tool_use").put("id", id).put("name", name);
    b.set("input", input);
    return b;
  }

  private static void assistant(String msg, ObjectNode block, String parent) {
    ObjectNode f = object().put("type", "assistant").put("session_id", session);
    if (parent == null) {
      f.putNull("parent_tool_use_id");
    } else {
      f.put("parent_tool_use_id", parent);
    }
    ObjectNode message = f.putObject("message").put("id", msg).put("role", "assistant");
    message.putArray("content").add(block);
    emit(f);
  }

  private static void stream(String msg, JsonNode event) {
    ObjectNode f = object().put("type", "stream_event").put("session_id", session);
    f.putNull("parent_tool_use_id");
    f.set("event", event);
    emit(f);
  }

  private static void emit(JsonNode frame) {
    synchronized (OUT) {
      OUT.println(JSON.writeValueAsString(frame));
      OUT.flush();
    }
  }

  private static synchronized void append(String file, JsonNode line) {
    try {
      Files.writeString(record.resolve(file), JSON.writeValueAsString(line) + "\n", StandardOpenOption.CREATE,
          StandardOpenOption.APPEND);
    } catch (IOException e) {
      throw new IllegalStateException(e);
    }
  }

  private static String arg(List<String> argv, String name) {
    int i = argv.indexOf(name);
    return i < 0 || i + 1 >= argv.size() ? null : argv.get(i + 1);
  }

  /** Ids unique across starts, as Claude's API ids are. */
  private static String id(String prefix) {
    return prefix + ProcessHandle.current().pid() + "x" + IDS.incrementAndGet();
  }

  private static ObjectNode object() {
    return JsonNodeFactory.instance.objectNode();
  }
}
