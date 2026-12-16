package com.gaterook.core.development.internal.session;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.agents.AgentSpec;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.development.internal.session.AgentSession.Endpoint;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.AgentSession.Settings;
import com.gaterook.core.development.internal.session.AgentSession.Spec;
import com.gaterook.plugin.protocol.GppJson;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Function;
import java.util.function.Predicate;
import tools.jackson.databind.JsonNode;

/** Runs {@link FakeAgent} as an agent's program and records what a session reports. */
final class FakeAgents {

  static final String TOKEN = "gwt_live_7Hq2Ld9Xw3Rk8Pz5Vt1Nm4Bc6Yj0Sa";
  static final Endpoint ENDPOINT = new Endpoint("dev-db", "http://127.0.0.1:47811/mcp/dev-db", TOKEN);
  static final Duration WAIT = Duration.ofSeconds(20);

  private final Path dir;
  private final Path script;
  private final Path transcript;

  FakeAgents(Path dir) throws Exception {
    this.dir = dir;
    this.script = dir.resolve("script.json");
    this.transcript = dir.resolve("transcript.jsonl");
    Files.createDirectories(dir.resolve("worktree"));
    Files.createDirectories(dir.resolve("run"));
  }

  Path worktree() {
    return dir.resolve("worktree");
  }

  Path runDir() {
    return dir.resolve("run");
  }

  AgentProcessLauncher launcher() {
    return new AgentProcessLauncher(new ProcessReaper(dir.resolve("reaper/processes.json")), System::getenv,
        program -> "/usr/bin:/bin", Duration.ofMillis(300));
  }

  /** Writes the script the fake follows: JSON steps, with {@code '} for {@code "} so tests stay readable. */
  void script(String... steps) throws Exception {
    Files.writeString(script, "[" + String.join(",", steps).replace('\'', '"') + "]", StandardCharsets.UTF_8);
  }

  /** The catalog's agent with the fake as its program; {@code id} picks the dialect. */
  AgentSpec agent(String id) {
    AgentSpec real = AgentCatalog.find(id).orElseThrow();
    List<String> args = List.of("-cp", System.getProperty("java.class.path"), FakeAgent.class.getName(),
        script.toString(), transcript.toString());
    return new AgentSpec(real.id(), real.name(), real.programs(), real.protocol(), real.accountEnv(),
        real.loginArgs(), real.minimum(), real.folderName(), real.folderEnv(), args, real.launchEnv(),
        real.dropEnv(), real.maxAccounts());
  }

  Spec spec(String agentId, Mode mode, String resumeId) {
    return spec(agentId, new Settings(mode, null, null), resumeId);
  }

  Spec spec(String agentId, Settings settings, String resumeId) {
    return spec(agentId, settings, resumeId, Map.of());
  }

  Spec spec(String agentId, Settings settings, String resumeId, Map<String, String> accountEnv) {
    return new Spec("run-1", agent(agentId), Path.of(System.getProperty("java.home"), "bin", "java"), worktree(),
        runDir(), accountEnv, settings, List.of(ENDPOINT), List.of(), resumeId);
  }

  /** What the session sent, one message per line, as the fake received it. */
  List<JsonNode> sent() throws Exception {
    List<JsonNode> out = new ArrayList<>();
    if (Files.exists(transcript)) {
      for (String line : Files.readAllLines(transcript, StandardCharsets.UTF_8)) {
        out.add(GppJson.MAPPER.readTree(line));
      }
    }
    return out;
  }

  /** The first message the session sent with this method. */
  JsonNode sent(String method) throws Exception {
    return sent().stream().filter(m -> method.equals(m.path("method").asString(""))).findFirst()
        .orElseThrow(() -> new AssertionError("nothing sent as " + method));
  }

  /** The session's answer to the fake's request {@code id}. */
  JsonNode answer(String id) throws Exception {
    return sent().stream().filter(m -> !m.has("method") && id.equals(m.path("id").asString(""))).findFirst()
        .orElseThrow(() -> new AssertionError("no answer to " + id));
  }

  String transcriptText() throws Exception {
    return Files.exists(transcript) ? Files.readString(transcript) : "";
  }

  /** Waits until {@code condition} holds. */
  static void until(String what, java.util.function.BooleanSupplier condition) throws InterruptedException {
    long end = System.nanoTime() + WAIT.toNanos();
    while (!condition.getAsBoolean()) {
      if (System.nanoTime() > end) {
        throw new AssertionError("timed out waiting for " + what);
      }
      Thread.sleep(20);
    }
  }

  /** A sink that records everything; permissions and questions are answered by functions a test sets. */
  static final class Sink implements SessionSink {

    final List<RunItem> items = new CopyOnWriteArrayList<>();
    record Reading(String id, RunItem.ModelUsage usage, boolean resumed) {}
    final List<Reading> samples = new CopyOnWriteArrayList<>();
    final List<Reading> counters = new CopyOnWriteArrayList<>();
    final List<PermissionAsk> asks = new CopyOnWriteArrayList<>();
    final List<Question> questions = new CopyOnWriteArrayList<>();
    final List<TurnEnd> turnEnds = new CopyOnWriteArrayList<>();
    final List<String> order = new CopyOnWriteArrayList<>();
    /** The ids of the items the run holds already. */
    final java.util.Set<String> known = java.util.concurrent.ConcurrentHashMap.newKeySet();
    final List<PermissionAsk> reviewedCommands = new CopyOnWriteArrayList<>();
    @Override
    public PermissionDecision reviewedCommand(PermissionAsk ask) {
      reviewedCommands.add(ask);
      return permission(ask);
    }

    volatile Function<PermissionAsk, PermissionDecision> decide = ask -> PermissionDecision.allow(
        ask.options().getFirst().id());
    volatile Function<Question, String> answer = q -> q.choices().isEmpty() ? "yes" : q.choices().getFirst();
    volatile Integer exitCode;
    volatile List<String> lastLines;
    volatile boolean exited;

    @Override
    public void usage(String id, RunItem.ModelUsage usage) {
      samples.add(new Reading(id, usage, false));
    }

    @Override
    public void cumulativeUsage(String id, RunItem.ModelUsage usage, boolean resumed) {
      counters.add(new Reading(id, usage, resumed));
    }

    @Override
    public void item(RunItem item) {
      items.add(item);
      order.add("item");
    }

    @Override
    public boolean known(String itemId) {
      return itemId != null && known.contains(itemId);
    }

    @Override
    public PermissionDecision permission(PermissionAsk ask) {
      asks.add(ask);
      return decide.apply(ask);
    }

    @Override
    public String question(Question question) {
      questions.add(question);
      return answer.apply(question);
    }

    @Override
    public void turnEnded(TurnEnd end) {
      turnEnds.add(end);
      order.add("turnEnded");
    }

    @Override
    public void exited(Integer code, List<String> lines) {
      exitCode = code;
      lastLines = lines;
      exited = true;
      order.add("exited");
    }

    TurnEnd awaitTurnEnd(int count) throws InterruptedException {
      until(count + " turn ends", () -> turnEnds.size() >= count);
      return turnEnds.get(count - 1);
    }

    void awaitExit() throws InterruptedException {
      until("the program's end", () -> exited);
    }

    <T extends RunItem> List<T> items(Class<T> type) {
      return items.stream().filter(type::isInstance).map(type::cast).toList();
    }

    <T extends RunItem> T awaitItem(Class<T> type, Predicate<T> match) throws InterruptedException {
      until("a " + type.getSimpleName(), () -> items(type).stream().anyMatch(match));
      return items(type).stream().filter(match).findFirst().orElseThrow();
    }

    String text(Class<? extends RunItem> type) {
      StringBuilder b = new StringBuilder();
      for (RunItem i : items) {
        if (type.isInstance(i) && i instanceof RunItem.AgentText t) {
          b.append(t.delta());
        } else if (type.isInstance(i) && i instanceof RunItem.Thinking t) {
          b.append(t.delta());
        }
      }
      return b.toString();
    }

    String notices() {
      return String.join("\n", items(RunItem.Notice.class).stream().map(RunItem.Notice::text).toList());
    }

    void noTokenAnywhere() {
      assertThat(samples.toString()).doesNotContain(TOKEN);
      assertThat(counters.toString()).doesNotContain(TOKEN);
      assertThat(items.toString()).doesNotContain(TOKEN);
      assertThat(turnEnds.toString()).doesNotContain(TOKEN);
      assertThat(asks.toString()).doesNotContain(TOKEN);
      assertThat(questions.toString()).doesNotContain(TOKEN);
    }
  }
}
