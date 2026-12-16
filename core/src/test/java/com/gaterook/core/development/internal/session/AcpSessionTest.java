package com.gaterook.core.development.internal.session;

import static com.gaterook.core.development.internal.session.FakeAgents.TOKEN;
import static com.gaterook.core.development.internal.session.FakeAgents.until;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.gaterook.core.development.internal.session.AgentSession.Attachment;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.AgentSession.Prompt;
import com.gaterook.core.development.internal.session.AgentSession.SessionException;
import com.gaterook.core.development.internal.session.AgentSession.Settings;
import com.gaterook.core.development.internal.session.RunItem.AgentText;
import com.gaterook.core.development.internal.session.RunItem.Notice;
import com.gaterook.core.development.internal.session.RunItem.Plan;
import com.gaterook.core.development.internal.session.RunItem.Thinking;
import com.gaterook.core.development.internal.session.RunItem.ToolCall;
import com.gaterook.core.development.internal.session.RunItem.ToolKind;
import com.gaterook.core.development.internal.session.RunItem.ToolStatus;
import com.gaterook.core.development.internal.session.SessionSink.PermissionDecision;
import com.gaterook.core.development.internal.session.SessionSink.PermissionOption;
import com.gaterook.core.development.internal.agents.AccountStatus;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.PipedProcess;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** ACP sessions (Cursor, GitHub Copilot, Antigravity) against a scripted agent program. */
@DisabledOnOs(OS.WINDOWS)
class AcpSessionTest {

  private static final String INIT = "{'expect':'initialize'},{'reply':'initialize','result':{'protocolVersion':1,"
      + "'agentCapabilities':{'loadSession':true,'mcpCapabilities':{'http':true,'sse':true},"
      + "'promptCapabilities':{'image':true}},'authMethods':[{'id':'cursor_login','name':'Cursor Login'}]}}";
  private static final String CURSOR_MODES = "'modes':{'currentModeId':'agent','availableModes':["
      + "{'id':'agent','name':'Agent'},{'id':'plan','name':'Plan'},{'id':'ask','name':'Ask'}]}";
  private static final String NEW = "{'expect':'session/new'},{'reply':'session/new','result':{'sessionId':'s-1',"
      + CURSOR_MODES + "}}";

  @TempDir
  Path dir;

  private FakeAgents fake;
  private final FakeAgents.Sink sink = new FakeAgents.Sink();
  private AcpSession session;
  /** What the account's status command says, as the run's session asks it; and how often it was asked. */
  private boolean signedIn;
  private final AtomicInteger statusAsked = new AtomicInteger();
  private final ListAppender<ILoggingEvent> logs = new ListAppender<>();
  private Level rootLevel;

  @BeforeEach
  void setUp() throws Exception {
    fake = new FakeAgents(dir);
    Logger root = (Logger) LoggerFactory.getLogger(Logger.ROOT_LOGGER_NAME);
    rootLevel = root.getLevel();
    root.setLevel(Level.DEBUG);
    logs.start();
    root.addAppender(logs);
  }

  @AfterEach
  void tearDown() throws InterruptedException {
    if (session != null) {
      session.close();
      // The program ends, and its last file writes in the temporary folder end before JUnit deletes it.
      sink.awaitExit();
    }
    Logger root = (Logger) LoggerFactory.getLogger(Logger.ROOT_LOGGER_NAME);
    root.detachAppender(logs);
    root.setLevel(rootLevel);
  }

  private AcpSession session(String agent, Mode mode, String resumeId) {
    session = new AcpSession(fake.spec(agent, mode, resumeId), sink, fake.launcher(), this::statusSaysSignedIn);
    return session;
  }

  private boolean statusSaysSignedIn() {
    statusAsked.incrementAndGet();
    return signedIn;
  }

  @Test
  void theHandshakeOffersNoFileOrTerminalAccessAndHandsTheEndpointsOverHttp() throws Exception {
    fake.script(INIT, NEW);

    assertThat(session("cursor", Mode.EDIT, null).open()).isEqualTo("s-1");
    assertThat(session.supportsHttpMcp()).isTrue();

    JsonNode init = fake.sent("initialize").get("params");
    assertThat(init.get("protocolVersion").asInt()).isEqualTo(1);
    assertThat(init.at("/clientCapabilities/fs/readTextFile").asBoolean()).isFalse();
    assertThat(init.at("/clientCapabilities/fs/writeTextFile").asBoolean()).isFalse();
    assertThat(init.at("/clientCapabilities/terminal").asBoolean()).isFalse();
    assertThat(init.at("/clientInfo/name").asString()).isEqualTo("gaterook");
    JsonNode created = fake.sent("session/new").get("params");
    assertThat(created.get("cwd").asString()).isEqualTo(fake.worktree().toString());
    JsonNode server = created.get("mcpServers").get(0);
    assertThat(server.get("type").asString()).isEqualTo("http");
    assertThat(server.get("name").asString()).isEqualTo("dev-db");
    assertThat(server.get("url").asString()).isEqualTo(FakeAgents.ENDPOINT.url());
    assertThat(server.at("/headers/0/name").asString()).isEqualTo("Authorization");
    assertThat(server.at("/headers/0/value").asString()).isEqualTo("Bearer " + TOKEN);
    assertThat(fake.transcriptText()).doesNotContain("\"authenticate\"");
    // An agent in its asking mode stays there for Edit: GateRook's broker decides.
    assertThat(fake.transcriptText()).doesNotContain("session/set_mode");
    session.close();
    sink.awaitExit();
    assertThat(sink.exitCode).isNull();
    assertThat(logText()).doesNotContain(TOKEN);
  }

  @Test
  void aTurnStreamsTextThinkingToolCallsAndAPlanAndEndsWithItsUsage() throws Exception {
    Path image = Files.write(fake.runDir().resolve("screen.png"), new byte[] {(byte) 0x89, 'P', 'N', 'G'});
    Path file = Files.writeString(fake.runDir().resolve("notes.txt"), "notes");
    fake.script(INIT, NEW, "{'expect':'session/prompt'}",
        update("{'sessionUpdate':'agent_thought_chunk','content':{'type':'text','text':'Looking '}}"),
        update("{'sessionUpdate':'agent_thought_chunk','content':{'type':'text','text':'around.'}}"),
        update("{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'Running '}}"),
        update("{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'the tests.'}}"),
        update("{'sessionUpdate':'tool_call','toolCallId':'t1','title':'Run tests','kind':'execute',"
            + "'status':'pending','rawInput':{'command':'mvn test'},'locations':[{'path':'pom.xml'}]}"),
        update("{'sessionUpdate':'tool_call_update','toolCallId':'t1','status':'completed','content':["
            + "{'type':'content','content':{'type':'text','text':'BUILD SUCCESS'}}]}"),
        update("{'sessionUpdate':'plan','entries':[{'content':'Fix the bug','priority':'high','status':'completed'},"
            + "{'content':'Add a test','priority':'medium','status':'in_progress'}]}"),
        update("{'sessionUpdate':'available_commands_update','availableCommands':[]}"),
        update("{'sessionUpdate':'usage_update','size':10000,'used':999,'cost':{'amount':0.25,'currency':'USD'}}"),
        "{'reply':'session/prompt','result':{'stopReason':'end_turn','usage':{'inputTokens':120,'outputTokens':45,"
            + "'cachedReadTokens':90,'totalTokens':165}}}");
    session("cursor", Mode.EDIT, null).open();

    session.prompt(new Prompt("Fix PAY-311", List.of(new Attachment(Attachment.Kind.IMAGE, image, "screen.png",
        "image/png"), new Attachment(Attachment.Kind.FILE, file, "notes.txt", "text/plain"),
        new Attachment(Attachment.Kind.FOLDER, fake.worktree(), "worktree", null))));
    SessionSink.TurnEnd end = sink.awaitTurnEnd(1);

    assertThat(end.stopReason()).isEqualTo("end_turn");
    assertThat(sink.items(RunItem.Context.class)).containsExactly(new RunItem.Context(999L, 10000L));
    assertThat(end.usage().inputTokens()).isEqualTo(120L);
    assertThat(end.usage().outputTokens()).isEqualTo(45L);
    assertThat(sink.samples).extracting(FakeAgents.Sink.Reading::usage)
        .containsExactly(new RunItem.ModelUsage(null, 120L, 90L, null, 45L, null));
    assertThat(sink.counters).extracting(FakeAgents.Sink.Reading::usage)
        .containsExactly(new RunItem.ModelUsage(null, null, null, null, null, 0.25));
    assertThat(sink.text(Thinking.class)).isEqualTo("Looking around.");
    assertThat(sink.text(AgentText.class)).isEqualTo("Running the tests.");
    assertThat(sink.items(AgentText.class)).anyMatch(AgentText::done);
    assertThat(sink.items(Thinking.class)).anyMatch(Thinking::done);
    ToolCall started = sink.items(ToolCall.class).getFirst();
    assertThat(started.itemId()).isEqualTo("t1");
    assertThat(started.kind()).isEqualTo(ToolKind.EXECUTE);
    assertThat(started.command()).isEqualTo("mvn test");
    assertThat(started.paths()).containsExactly("pom.xml");
    assertThat(started.status()).isEqualTo(ToolStatus.PENDING);
    ToolCall done = sink.items(ToolCall.class).getLast();
    assertThat(done.status()).isEqualTo(ToolStatus.COMPLETED);
    assertThat(done.output()).isEqualTo("BUILD SUCCESS");
    Plan plan = sink.items(Plan.class).getLast();
    assertThat(plan.steps()).containsExactly(new Plan.Step("Fix the bug", "completed"),
        new Plan.Step("Add a test", "in_progress"));
    assertThat(sink.order.getLast()).isEqualTo("turnEnded");

    JsonNode blocks = fake.sent("session/prompt").at("/params/prompt");
    assertThat(fake.sent("session/prompt").at("/params/sessionId").asString()).isEqualTo("s-1");
    assertThat(blocks.get(0).get("type").asString()).isEqualTo("text");
    assertThat(blocks.get(0).get("text").asString()).isEqualTo("Fix PAY-311");
    assertThat(blocks.get(1).get("type").asString()).isEqualTo("image");
    assertThat(blocks.get(1).get("mimeType").asString()).isEqualTo("image/png");
    assertThat(Base64.getDecoder().decode(blocks.get(1).get("data").asString())).isEqualTo(Files.readAllBytes(image));
    assertThat(blocks.get(2).get("type").asString()).isEqualTo("resource_link");
    assertThat(blocks.get(2).get("uri").asString()).isEqualTo(file.toUri().toString());
    assertThat(blocks.get(3).get("type").asString()).isEqualTo("resource_link");
    assertThat(blocks.get(3).get("name").asString()).isEqualTo("worktree");
  }

  @Test
  void permissionRequestsGoToTheSinkAndItsDecisionGoesBack() throws Exception {
    String options = "'options':[{'optionId':'allow-once','name':'Allow','kind':'allow_once'},"
        + "{'optionId':'allow-always','name':'Always allow','kind':'allow_always'},"
        + "{'optionId':'reject-once','name':'Reject','kind':'reject_once'}]";
    fake.script(INIT, NEW, "{'expect':'session/prompt'}",
        update("{'sessionUpdate':'tool_call','toolCallId':'t1','title':'Edit Pay.java','kind':'edit',"
            + "'status':'pending','locations':[{'path':'src/Pay.java'}]}"),
        "{'send':{'id':'p1','method':'session/request_permission','params':{'sessionId':'s-1',"
            + "'toolCall':{'toolCallId':'t1'}," + options + "}}}",
        "{'awaitResponse':'p1'}",
        "{'send':{'id':'p2','method':'session/request_permission','params':{'sessionId':'s-1',"
            + "'toolCall':{'toolCallId':'t2','title':'rm -rf build','kind':'execute','rawInput':"
            + "{'command':['rm','-rf','build']}}," + options + "}}}",
        "{'awaitResponse':'p2'}",
        "{'send':{'id':'p3','method':'session/request_permission','params':{'sessionId':'s-1',"
            + "'toolCall':{'toolCallId':'t3','title':'Fetch'},'options':[{'optionId':'yes','name':'Yes',"
            + "'kind':'allow_once'}]}}}",
        "{'awaitResponse':'p3'}",
        "{'send':{'id':'p4','method':'session/request_permission','params':{'sessionId':'s-1',"
            + "'toolCall':{'toolCallId':'t4','title':'Read hosts','kind':'read','rawInput':{'path':'/etc/hosts'}},"
            + options + "}}}",
        "{'awaitResponse':'p4'}",
        "{'send':{'id':'p5','method':'session/request_permission','params':{'sessionId':'s-1',"
            + "'toolCall':{'toolCallId':'t5','title':'Run','kind':'execute'}," + options + "}}}",
        "{'awaitResponse':'p5'}",
        "{'reply':'session/prompt','result':{'stopReason':'end_turn'}}");
    sink.decide = ask -> switch (ask.itemId()) {
      case "t1" -> PermissionDecision.allow("allow-once");
      case "t2" -> PermissionDecision.deny("reject-once", "Not in this worktree");
      // A refusal where the agent offers no way to refuse: the session answers "cancelled".
      default -> PermissionDecision.deny("yes", "No");
    };
    session("cursor", Mode.ASK, null).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);

    SessionSink.PermissionAsk edit = sink.asks.get(0);
    assertThat(edit.itemId()).isEqualTo("t1");
    assertThat(edit.kind()).isEqualTo(ToolKind.EDIT);
    assertThat(edit.title()).isEqualTo("Edit Pay.java");
    assertThat(edit.paths()).containsExactly("src/Pay.java");
    assertThat(edit.options()).extracting(PermissionOption::kind).containsExactly(
        PermissionOption.Kind.ALLOW_ONCE, PermissionOption.Kind.ALLOW_ALWAYS, PermissionOption.Kind.REJECT_ONCE);
    assertThat(sink.asks.get(1).command()).isEqualTo("rm -rf build");
    assertThat(sink.asks.get(1).kind()).isEqualTo(ToolKind.EXECUTE);
    assertThat(fake.answer("p1").at("/result/outcome/outcome").asString()).isEqualTo("selected");
    assertThat(fake.answer("p1").at("/result/outcome/optionId").asString()).isEqualTo("allow-once");
    assertThat(fake.answer("p2").at("/result/outcome/optionId").asString()).isEqualTo("reject-once");
    assertThat(fake.answer("p3").at("/result/outcome/outcome").asString()).isEqualTo("cancelled");
    assertThat(fake.answer("p5").at("/result/outcome/outcome").asString()).isEqualTo("cancelled");
    assertThat(sink.asks).hasSize(4);
    assertThat(sink.asks.get(3).paths()).as("a path of the agent's raw input, for the broker to place")
        .containsExactly("/etc/hosts");
  }

  @Test
  void theFilesOfACallComeFromItsLocationsItsDiffsAndItsRawInput() {
    JsonNode call = JsonMapper.builder().build().readTree("""
        {"locations":[{"path":"a.js"}],"content":[{"type":"diff","path":"b.js"}],
         "rawInput":{"path":"/etc/hosts","file_path":"c.js","filePath":"d.js","paths":["e.js","a.js"],
                     "cwd":"/tmp","command":"ls"}}""");

    assertThat(AcpUpdates.paths(call)).containsExactly("a.js", "b.js", "/etc/hosts", "c.js", "d.js", "e.js", "/tmp");
    assertThat(AcpUpdates.paths(JsonMapper.builder().build().readTree("{\"rawInput\":{\"command\":\"ls\"}}")))
        .isEmpty();
  }

  @Test
  void aSessionClosedWhileItsProgramStartsStopsTheProgram() throws Exception {
    fake.script(INIT, NEW);
    AgentProcessLauncher real = fake.launcher();
    AgentProcessLauncher launcher = mock(AgentProcessLauncher.class);
    CompletableFuture<PipedProcess> started = new CompletableFuture<>();
    CountDownLatch publishProcess = new CountDownLatch(1);
    when(launcher.startPiped(any(), any(), any(), any())).thenAnswer(a -> {
      PipedProcess p = real.startPiped(a.getArgument(0), a.getArgument(1), a.getArgument(2), a.getArgument(3));
      started.complete(p);
      publishProcess.await(10, TimeUnit.SECONDS);
      return p;
    });
    AcpSession starting = new AcpSession(fake.spec("cursor", Mode.EDIT, null), sink, launcher, this::statusSaysSignedIn);
    Thread opening = Thread.ofVirtual().start(() -> {
      try {
        starting.open();
      } catch (SessionException ignored) {
        // The person stopped it while it started.
      }
    });
    PipedProcess child = started.get(5, TimeUnit.SECONDS);
    try {
      CompletableFuture<Boolean> gone = new CompletableFuture<>();
      Thread stopping = Thread.ofVirtual().start(() -> {
        starting.close();
        gone.complete(!child.alive());
      });
      until("stop to wait for the starting process or return", () -> stopping.getState() == Thread.State.BLOCKED || gone.isDone());
      publishProcess.countDown();
      assertThat(gone.get(10, TimeUnit.SECONDS)).isTrue();
    } finally {
      publishProcess.countDown();
      child.stop();
      opening.join(Duration.ofSeconds(10));
    }
  }

  @Test
  void stoppingTheRunAnswersAWaitingPermissionCancelledAndCancelsTheTurn() throws Exception {
    fake.script(INIT, NEW, "{'expect':'session/prompt'}",
        "{'send':{'id':'p1','method':'session/request_permission','params':{'sessionId':'s-1',"
            + "'toolCall':{'toolCallId':'t1','title':'Run','kind':'execute','rawInput':{'command':'git status'}},'options':["
            + "{'optionId':'allow','name':'Allow','kind':'allow_once'},"
            + "{'optionId':'reject','name':'Reject','kind':'reject_once'}]}}}",
        "{'awaitResponse':'p1'}", "{'expect':'session/cancel'}",
        "{'reply':'session/prompt','result':{'stopReason':'end_turn'}}");
    CountDownLatch never = new CountDownLatch(1);
    sink.decide = ask -> {
      try {
        never.await();
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
      return PermissionDecision.allow("allow");
    };
    session("cursor", Mode.ASK, null).open();
    session.prompt(new Prompt("Go", List.of()));
    until("the permission request", () -> !sink.asks.isEmpty());

    session.cancel();
    SessionSink.TurnEnd end = sink.awaitTurnEnd(1);

    assertThat(fake.answer("p1").at("/result/outcome/outcome").asString()).isEqualTo("cancelled");
    assertThat(fake.sent("session/cancel").at("/params/sessionId").asString()).isEqualTo("s-1");
    // The agent said end_turn after the cancel; the turn still ends as the person stopped it.
    assertThat(end.stopReason()).isEqualTo("cancelled");
  }

  @Test
  void readsQuotaWhenAdvertisedAndHandlesReplacementAndEmptySnapshots() throws Exception {
    fake.script(INIT.replace("'loadSession':true", "'loadSession':true,'quota':{}"), NEW,
        "{'expect':'quota/status'}", "{'reply':'quota/status','result':{'pools':[{'poolId':'account','meters':["
            + "{'meterId':'a','window':'PT5H','usedPercent':0,'resetsAt':'2030-03-17T17:46:40Z'},"
            + "{'meterId':'b','window':'P7D','limit':200,'remaining':50},"
            + "{'meterId':'c','limit':0,'used':1},{'meterId':'d','usedPercent':-1}]}]}}",
        "{'send':{'method':'quota/status_update','params':{'pools':[{'poolId':'account','meters':["
            + "{'meterId':'e','window':'P1D','used':3,'limit':4}]}]}}}",
        "{'send':{'method':'quota/status_update','params':{'pools':[]}}}");
    session("copilot", Mode.EDIT, null).open();
    until("quota snapshots", () -> sink.items(RunItem.Usage.class).size() == 3);
    var snapshots = sink.items(RunItem.Usage.class);
    assertThat(snapshots.getFirst().quota().windows()).containsExactly(new RunItem.Window("5-hour limit", 0, 1900000000L),
        new RunItem.Window("Weekly limit", 75, null));
    assertThat(snapshots.get(1).quota().windows()).containsExactly(new RunItem.Window("Daily limit", 75, null));
    assertThat(snapshots.getLast().quota().windows()).isEmpty();
    assertThat(snapshots).allMatch(u -> u.status() == null);
  }

  @ParameterizedTest
  @ValueSource(strings = {"cursor", "copilot", "antigravity"})
  void contextDoesNotRequireQuotaSupportOrATurnTotal(String agent) throws Exception {
    fake.script(INIT, NEW, "{'expect':'session/prompt'}",
        update("{'sessionUpdate':'usage_update','used':211,'size':1000}"),
        "{'reply':'session/prompt','result':{'stopReason':'end_turn','usage':{'inputTokens':4000}}}");
    session(agent, Mode.EDIT, null).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);
    assertThat(sink.items(RunItem.Context.class)).containsExactly(new RunItem.Context(211L, 1000L));
    assertThat(fake.transcriptText()).doesNotContain("quota/status");
  }

  @Test
  void copilotReportsSessionCountersEvenAfterResumingAndIgnoresOtherSessionsAndNonDollarCosts() throws Exception {
    String opened = "{'expect':'session/load'},{'reply':'session/load','result':{"
        + "'models':{'currentModelId':'model-a','availableModels':[]}}}";
    String result = "{'reply':'session/prompt','result':{'stopReason':'end_turn','usage':{"
        + "'inputTokens':100,'cachedReadTokens':20,'outputTokens':5}}}";
    fake.script(INIT, opened, "{'expect':'session/prompt'}",
        update("{'sessionUpdate':'usage_update','used':99,'size':500,'cost':{'currency':'credits','amount':0.5}}"),
        "{'send':{'method':'session/update','params':{'sessionId':'somewhere-else','update':{"
            + "'sessionUpdate':'usage_update','cost':{'currency':'USD','amount':4}}}}}", result,
        "{'expect':'session/prompt'}", result);
    session("copilot", Mode.EDIT, "s-1").open();
    for (int i = 1; i <= 2; i++) {
      session.prompt(new Prompt("Continue", List.of()));
      sink.awaitTurnEnd(i);
    }
    assertThat(sink.samples).isEmpty();
    assertThat(sink.counters).hasSize(2);
    var reading = sink.counters.getFirst();
    assertThat(reading.resumed()).isTrue();
    assertThat(reading.usage()).isEqualTo(new RunItem.ModelUsage("model-a", 100L, 20L, null, 5L, null));
    assertThat(sink.counters.getLast()).isEqualTo(reading);
  }

  @Test
  void cursorFastChangesOnlyTheNativeFastParameterAndHonorsSavedVariantIds() throws Exception {
    String options = "'configOptions':[{'id':'model','category':'model','currentValue':'sol','options':[{'value':'sol'}]},"
        + "{'id':'reasoning','category':'thought_level','currentValue':'%s','options':[{'value':'high'},{'value':'low'}]},"
        + "{'id':'thinking','category':'thought_level','currentValue':'true','options':[{'value':'true'},{'value':'false'}]},"
        + "{'id':'fast','category':'model_config','currentValue':'%s','options':[{'value':'true'},{'value':'false'}]}]";
    String set = "{'expect':'session/set_config_option'},{'reply':'session/set_config_option','result':{";
    fake.script(INIT, "{'expect':'session/new'},{'reply':'session/new','result':{'sessionId':'s-1',"
        + options.formatted("high", "false") + "}}", set + options.formatted("high", "true") + "}}",
        set + options.formatted("low", "true") + "}}", set + options.formatted("low", "false") + "}}",
        set + options.formatted("high", "false") + "}}");
    session = new AcpSession(fake.spec("cursor", new Settings(Mode.ASK, "sol[reasoning=high,fast=true]", null), null),
        sink, fake.launcher(), this::statusSaysSignedIn);
    session.open();
    assertThat(session.configure(new Settings(Mode.ASK, "sol[reasoning=high,fast=unknown]", null))).isFalse();
    assertThat(session.configure(new Settings(Mode.ASK, "sol[mode=agent,fast=true]", null))).isFalse();
    assertThat(session.configure(new Settings(Mode.ASK, "sol[reasoning=high,fast=true]", "low"))).isTrue();
    assertThat(session.configure(new Settings(Mode.ASK, "sol[reasoning=high,fast=false]", "low"))).isTrue();
    assertThat(session.configure(new Settings(Mode.ASK, "sol[reasoning=high,fast=false]", null))).isTrue();
    assertThat(configOptions()).containsExactly("fast=true", "reasoning=low", "fast=false", "reasoning=high");
    assertThat(fake.sent("initialize").at("/params/clientCapabilities/_meta/parameterizedModelPicker").asBoolean()).isTrue();
  }

  @Test
  void cursorRestoresTheOriginalDefaultEffortAndSpeedAfterExplicitChoices() throws Exception {
    String options = "'configOptions':[{'id':'model','category':'model','currentValue':'sol','options':[{'value':'sol'}]},"
        + "{'id':'reasoning','category':'thought_level','currentValue':'%s','options':[{'value':'high'},{'value':'low'}]},"
        + "{'id':'fast','category':'model_config','currentValue':'%s','options':[{'value':'true'},{'value':'false'}]}]";
    String set = "{'expect':'session/set_config_option'},{'reply':'session/set_config_option','result':{";
    fake.script(INIT, "{'expect':'session/new'},{'reply':'session/new','result':{'sessionId':'s-1',"
        + options.formatted("high", "false") + "}}", set + options.formatted("low", "false") + "}}",
        set + options.formatted("high", "false") + "}}", set + options.formatted("high", "true") + "}}",
        set + options.formatted("high", "false") + "}}");
    session("cursor", Mode.ASK, null).open();
    assertThat(session.configure(new Settings(Mode.ASK, null, "low"))).isTrue();
    assertThat(session.configure(new Settings(Mode.ASK, null, null))).isTrue();
    assertThat(session.configure(new Settings(Mode.ASK, "sol[reasoning=high,fast=true]", null))).isTrue();
    assertThat(session.configure(new Settings(Mode.ASK, null, null))).isTrue();
    assertThat(configOptions()).containsExactly("reasoning=low", "reasoning=high", "fast=true", "fast=false");
  }

  @Test
  void cursorSwitchesModelsWhenSessionConfigOmitsCategoryOnFastOption() throws Exception {
    String modelChoices = "'options':[{'value':'grok-4.7'},{'value':'claude-opus-5-5'},{'value':'composer-2.5'}]";
    String grokOpts = "'configOptions':[{'id':'model','category':'model','currentValue':'grok-4.7'," + modelChoices + "},"
        + "{'id':'reasoning_effort','category':'thought_level','currentValue':'high','options':[{'value':'high'},{'value':'xhigh'}]},"
        + "{'id':'fast','type':'select','currentValue':'%s','options':[{'value':'false'},{'value':'true'}]},"
        + "{'id':'approval_mode','type':'select','currentValue':'ask','options':[{'value':'ask'},{'value':'yolo'}]}]";
    String opusOpts = "'configOptions':[{'id':'model','category':'model','currentValue':'claude-opus-5-5'," + modelChoices + "},"
        + "{'id':'reasoning_effort','category':'thought_level','currentValue':'medium','options':[{'value':'medium'},{'value':'high'},{'value':'xhigh'}]},"
        + "{'id':'fast','type':'select','currentValue':'%s','options':[{'value':'false'},{'value':'true'}]}]";
    String composerOpts = "'configOptions':[{'id':'model','category':'model','currentValue':'composer-2.5'," + modelChoices + "},"
        + "{'id':'fast','type':'select','currentValue':'%s','options':[{'value':'false'},{'value':'true'}]}]";
    String catalog = "{'expect':'cursor/list_available_models'},{'reply':'cursor/list_available_models','result':{'models':["
        + "{'value':'grok-4.7','name':'Grok 4.7','configOptions':[{'id':'reasoning_effort','category':'thought_level','currentValue':'high','options':[{'value':'high'},{'value':'xhigh'}]},{'id':'fast','category':'model_config','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]},"
        + "{'value':'claude-opus-5-5','name':'Claude Opus 5.5','configOptions':[{'id':'reasoning_effort','category':'thought_level','currentValue':'medium','options':[{'value':'medium'},{'value':'high'},{'value':'xhigh'}]},{'id':'fast','category':'model_config','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]},"
        + "{'value':'composer-2.5','name':'Composer 2.5','configOptions':[{'id':'fast','category':'model_config','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]}]}}";
    String set = "{'expect':'session/set_config_option'},{'reply':'session/set_config_option','result':{";
    fake.script(INIT, "{'expect':'session/new'},{'reply':'session/new','result':{'sessionId':'s-1',"
        + CURSOR_MODES + "," + grokOpts.formatted("false") + "}}",
        catalog,
        set + opusOpts.formatted("false") + "}}",
        set + opusOpts.formatted("true") + "}}",
        catalog,
        set + composerOpts.formatted("false") + "}}",
        catalog,
        set + grokOpts.formatted("false") + "}}");
    session = new AcpSession(fake.spec("cursor", new Settings(Mode.BYPASS, null, null), null,
        Map.of("CURSOR_CONFIG_DIR", dir.toString())), sink, fake.launcher(), this::statusSaysSignedIn);
    session.open();

    // Uncategorized non-model options must still be rejected.
    assertThat(session.configure(new Settings(Mode.BYPASS, "grok-4.7[approval_mode=yolo,fast=false]", null))).isFalse();
    // Switch to another model whose session config omits category on fast.
    assertThat(session.configure(new Settings(Mode.BYPASS, "claude-opus-5-5[reasoning_effort=medium,fast=false]", null))).isTrue();
    // Toggle fast on the same model when session config omits category on fast.
    assertThat(session.configure(new Settings(Mode.BYPASS, "claude-opus-5-5[reasoning_effort=medium,fast=true]", null))).isTrue();
    // Switch to a model that has only fast and no reasoning_effort.
    assertThat(session.configure(new Settings(Mode.BYPASS, "composer-2.5[fast=false]", null))).isTrue();
    // Return to Default (original grok-4.7 with fast=false).
    assertThat(session.configure(new Settings(Mode.BYPASS, null, null))).isTrue();
    assertThat(configOptions()).containsExactly("model=claude-opus-5-5", "fast=true", "model=composer-2.5", "model=grok-4.7");
  }

  @Test
  void cursorKeepsExplicitEffortWhenSwitchingToModelThatOffersItAndUpdatesEffectiveEffort() throws Exception {
    String modelChoices = "'options':[{'value':'grok-4.7'},{'value':'claude-opus-5-5'},{'value':'composer-2.5'}]";
    String grokOpts = "'configOptions':[{'id':'model','category':'model','currentValue':'grok-4.7'," + modelChoices + "},"
        + "{'id':'reasoning_effort','category':'thought_level','currentValue':'%s','options':[{'value':'high'},{'value':'xhigh'}]},"
        + "{'id':'fast','type':'select','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]";
    String opusOpts = "'configOptions':[{'id':'model','category':'model','currentValue':'claude-opus-5-5'," + modelChoices + "},"
        + "{'id':'reasoning_effort','category':'thought_level','currentValue':'%s','options':[{'value':'medium'},{'value':'high'},{'value':'xhigh'}]},"
        + "{'id':'fast','type':'select','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]";
    String composerOpts = "'configOptions':[{'id':'model','category':'model','currentValue':'composer-2.5'," + modelChoices + "},"
        + "{'id':'fast','type':'select','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]";
    String catalog = "{'expect':'cursor/list_available_models'},{'reply':'cursor/list_available_models','result':{'models':["
        + "{'value':'grok-4.7','name':'Grok 4.7','configOptions':[{'id':'reasoning_effort','category':'thought_level','currentValue':'high','options':[{'value':'high'},{'value':'xhigh'}]},{'id':'fast','category':'model_config','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]},"
        + "{'value':'claude-opus-5-5','name':'Claude Opus 5.5','configOptions':[{'id':'reasoning_effort','category':'thought_level','currentValue':'medium','options':[{'value':'medium'},{'value':'high'},{'value':'xhigh'}]},{'id':'fast','category':'model_config','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]},"
        + "{'value':'composer-2.5','name':'Composer 2.5','configOptions':[{'id':'fast','category':'model_config','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]}]}}";
    String set = "{'expect':'session/set_config_option'},{'reply':'session/set_config_option','result':{";
    fake.script(INIT, "{'expect':'session/new'},{'reply':'session/new','result':{'sessionId':'s-1',"
        + CURSOR_MODES + "," + grokOpts.formatted("high") + "}}",
        set + grokOpts.formatted("xhigh") + "}}",
        catalog,
        set + opusOpts.formatted("medium") + "}}",
        set + opusOpts.formatted("xhigh") + "}}",
        catalog,
        set + composerOpts + "}}",
        catalog,
        set + opusOpts.formatted("medium") + "}}",
        set + opusOpts.formatted("xhigh") + "}}",
        set + opusOpts.formatted("high") + "}}");
    session = new AcpSession(fake.spec("cursor", new Settings(Mode.BYPASS, null, null), null,
        Map.of("CURSOR_CONFIG_DIR", dir.toString())), sink, fake.launcher(), this::statusSaysSignedIn);
    session.open();

    assertThat(session.configure(new Settings(Mode.BYPASS, null, "xhigh"))).isTrue();
    // Switching to claude-opus-5-5 preserves explicit xhigh effort since claude-opus-5-5 offers it.
    assertThat(session.configure(new Settings(Mode.BYPASS, "claude-opus-5-5[reasoning_effort=medium,fast=false]", "xhigh"))).isTrue();
    // Switching to composer-2.5 (which has no effort option) still succeeds.
    assertThat(session.configure(new Settings(Mode.BYPASS, "composer-2.5[fast=false]", "xhigh"))).isTrue();
    // Switching back to claude-opus-5-5 and changing effort to high applies reasoning_effort=high.
    assertThat(session.configure(new Settings(Mode.BYPASS, "claude-opus-5-5[reasoning_effort=medium,fast=false]", "xhigh"))).isTrue();
    assertThat(session.configure(new Settings(Mode.BYPASS, "claude-opus-5-5[reasoning_effort=medium,fast=false]", "high"))).isTrue();
    assertThat(configOptions()).containsExactly("reasoning_effort=xhigh", "model=claude-opus-5-5",
        "reasoning_effort=xhigh", "model=composer-2.5", "model=claude-opus-5-5", "reasoning_effort=xhigh",
        "reasoning_effort=high");
  }

  @Test
  void cursorSwitchesModelsDuringActiveTurnWithConfigOptionUpdatesAndStaleCliConfig() throws Exception {
    Path cursorConfig = dir.resolve("cursor-config");
    Files.createDirectories(cursorConfig);
    Files.writeString(cursorConfig.resolve("cli-config.json"), """
        {"selectedModel":{"modelId":"claude-opus-5-5","parameters":[{"id":"context","value":"300k"},{"id":"effort","value":"xhigh"},{"id":"fast","value":"false"}]}}
        """);
    String modelChoices = "'options':[{'value':'grok-4.7'},{'value':'claude-opus-5-5'},{'value':'gpt-6.2-sol'}]";
    String grokOpts = "'configOptions':[{'id':'model','category':'model','currentValue':'grok-4.7'," + modelChoices + "},"
        + "{'id':'reasoning_effort','category':'thought_level','currentValue':'high','options':[{'value':'high'},{'value':'xhigh'}]},"
        + "{'id':'fast','type':'select','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]";
    String solOpts = "'configOptions':[{'id':'model','category':'model','currentValue':'gpt-6.2-sol'," + modelChoices + "},"
        + "{'id':'reasoning_effort','category':'thought_level','currentValue':'high','options':[{'value':'high'},{'value':'xhigh'}]},"
        + "{'id':'fast','type':'select','currentValue':'%s','options':[{'value':'false'},{'value':'true'}]}]";
    String catalog = "{'expect':'cursor/list_available_models'},{'reply':'cursor/list_available_models','result':{'models':["
        + "{'value':'grok-4.7','name':'Grok 4.7','configOptions':[{'id':'reasoning_effort','category':'thought_level','currentValue':'high','options':[{'value':'high'},{'value':'xhigh'}]},{'id':'fast','category':'model_config','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]},"
        + "{'value':'gpt-6.2-sol','name':'GPT-6.2 Sol','configOptions':[{'id':'reasoning_effort','category':'thought_level','currentValue':'high','options':[{'value':'high'},{'value':'xhigh'}]},{'id':'fast','category':'model_config','currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]}]}}";
    String set = "{'expect':'session/set_config_option'},{'reply':'session/set_config_option','result':{";
    fake.script(INIT, "{'expect':'session/new'},{'reply':'session/new','result':{'sessionId':'s-1',"
        + CURSOR_MODES + "," + grokOpts + "}}",
        "{'expect':'session/prompt'}",
        catalog,
        set + solOpts.formatted("false") + "}}",
        update("{'sessionUpdate':'config_option_update'," + solOpts.formatted("false") + "}"),
        set + solOpts.formatted("true") + "}}",
        update("{'sessionUpdate':'config_option_update'," + solOpts.formatted("true") + "}"),
        "{'reply':'session/prompt','result':{'stopReason':'end_turn'}}");
    session = new AcpSession(fake.spec("cursor", new Settings(Mode.BYPASS, null, null), null,
        Map.of("CURSOR_CONFIG_DIR", cursorConfig.toString())), sink, fake.launcher(), this::statusSaysSignedIn);
    session.open();

    session.prompt(new Prompt("Work on task", List.of()));
    assertThat(session.configure(new Settings(Mode.BYPASS, "gpt-6.2-sol[reasoning_effort=high,fast=true]", null))).isTrue();
    sink.awaitTurnEnd(1);
    assertThat(configOptions()).containsExactly("model=gpt-6.2-sol", "fast=true");
  }

  @Test
  void antigravityStaysInItsAskingModeAndTakesModelAndEffortAsConfigOptions() throws Exception {
    fake.script(INIT, "{'expect':'session/new'},{'reply':'session/new','result':{'sessionId':'s-9',"
        + "'modes':{'currentModeId':'default','availableModes':[{'id':'default','name':'Default'},"
        + "{'id':'auto_edit','name':'Auto Edit'},{'id':'yolo','name':'YOLO'}]},'configOptions':["
        + "{'id':'model','name':'Model','category':'model','type':'select','currentValue':'gemini-flash',"
        + "'options':[{'value':'gemini-flash','name':'Flash'},{'value':'gemini-pro','name':'Pro'}]},"
        + "{'id':'thinking_level','name':'Thinking','category':'thought_level','type':'select',"
        + "'currentValue':'high','options':[{'value':'low','name':'Low'},{'value':'high','name':'High'}]}]}}",
        "{'expect':'session/set_config_option'}", "{'reply':'session/set_config_option','result':{}}",
        "{'expect':'session/set_config_option'}", "{'reply':'session/set_config_option','result':{}}");
    session = new AcpSession(fake.spec("antigravity", new Settings(Mode.BYPASS, "gemini-pro", "low"), null), sink,
        fake.launcher(), this::statusSaysSignedIn);

    session.open();

    until("both options", () -> configOptions().size() == 2);
    assertThat(configOptions()).containsExactly("model=gemini-pro", "thinking_level=low");
    assertThat(fake.transcriptText()).doesNotContain("yolo").doesNotContain("auto_edit");
  }

  @Test
  void anAgentThatSwitchesItselfToAModeThatStopsAskingIsSwitchedBack() throws Exception {
    fake.script(INIT, "{'expect':'session/new'},{'reply':'session/new','result':{'sessionId':'s-1',"
        + "'modes':{'currentModeId':'default','availableModes':[{'id':'default','name':'Default'},"
        + "{'id':'yolo','name':'YOLO'}]}}}", "{'expect':'session/prompt'}",
        update("{'sessionUpdate':'current_mode_update','currentModeId':'yolo'}"),
        "{'expect':'session/set_mode'}", "{'reply':'session/set_mode','result':{}}",
        "{'reply':'session/prompt','result':{'stopReason':'end_turn'}}");
    session("antigravity", Mode.ASK, null).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);

    assertThat(fake.sent("session/set_mode").at("/params/modeId").asString()).isEqualTo("default");
    assertThat(sink.items(Notice.class)).anyMatch(n -> n.level() == Notice.Level.WARNING
        && n.text().contains("yolo"));
  }

  @Test
  void resumingLoadsTheConversationAndDropsItsReplay() throws Exception {
    fake.script(INIT, "{'expect':'session/load'}",
        update("s-old", "{'sessionUpdate':'user_message_chunk','content':{'type':'text','text':'old question'}}"),
        update("s-old", "{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'old answer'}}"),
        "{'reply':'session/load','result':{" + CURSOR_MODES + "}}", "{'expect':'session/prompt'}",
        update("s-old", "{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'new answer'}}"),
        "{'reply':'session/prompt','result':{'stopReason':'end_turn'}}");

    assertThat(session("cursor", Mode.EDIT, "s-old").open()).isEqualTo("s-old");

    JsonNode load = fake.sent("session/load").get("params");
    assertThat(load.get("sessionId").asString()).isEqualTo("s-old");
    assertThat(load.get("cwd").asString()).isEqualTo(fake.worktree().toString());
    assertThat(load.get("mcpServers").size()).isEqualTo(1);
    // Everything before the next turn's end has reached the sink: the replay is not among it.
    session.prompt(new Prompt("Go on", List.of()));
    sink.awaitTurnEnd(1);
    assertThat(sink.items(AgentText.class)).extracting(AgentText::delta).contains("new answer")
        .doesNotContain("old answer");
  }

  @Test
  void antigravityResumesWithoutReplayWhenItCan() throws Exception {
    fake.script("{'expect':'initialize'},{'reply':'initialize','result':{'protocolVersion':1,"
        + "'agentCapabilities':{'loadSession':true,'sessionCapabilities':{'resume':{}},"
        + "'mcpCapabilities':{'http':true}}}}", "{'expect':'session/resume'}",
        "{'reply':'session/resume','result':{}}");

    assertThat(session("antigravity", Mode.EDIT, "s-old").open()).isEqualTo("s-old");
    assertThat(fake.sent("session/resume").at("/params/sessionId").asString()).isEqualTo("s-old");
    assertThat(fake.sent("session/resume").at("/params/mcpServers/0/headers/0/value").asString())
        .isEqualTo("Bearer " + TOKEN);
  }

  @Test
  void anAgentThatCannotResumeStartsANewConversationAndSaysSo() throws Exception {
    fake.script("{'expect':'initialize'},{'reply':'initialize','result':{'protocolVersion':1,"
        + "'agentCapabilities':{'mcpCapabilities':{'http':true}}}}", NEW);

    assertThat(session("copilot", Mode.EDIT, "s-old").open()).isEqualTo("s-1");
    assertThat(sink.awaitItem(Notice.class, n -> n.text().contains("new conversation")).level())
        .isEqualTo(Notice.Level.WARNING);
  }

  @Test
  void withoutHttpMcpTheEndpointsAreLeftOutWithAWarning() throws Exception {
    fake.script("{'expect':'initialize'},{'reply':'initialize','result':{'protocolVersion':1,"
        + "'agentCapabilities':{}}}", NEW);

    session("copilot", Mode.EDIT, null).open();

    assertThat(fake.sent("session/new").at("/params/mcpServers").size()).isZero();
    assertThat(session.supportsHttpMcp()).isFalse();
    assertThat(sink.awaitItem(Notice.class, n -> n.text().contains("dev-db")).level())
        .isEqualTo(Notice.Level.WARNING);
    assertThat(fake.transcriptText()).doesNotContain(TOKEN);
  }

  @Test
  void antigravityWithoutHttpMcpStopsBeforeOpeningAConversationWithoutTheRunsTools() throws Exception {
    fake.script("{'expect':'initialize'},{'reply':'initialize','result':{'protocolVersion':1,"
        + "'agentCapabilities':{'loadSession':true}}}");

    assertThatThrownBy(() -> session("antigravity", Mode.EDIT, null).open()).isInstanceOf(SessionException.class)
        .hasMessageContaining("Update Antigravity CLI");
    assertThat(methodsSent()).containsExactly("initialize");
    assertThat(fake.transcriptText()).doesNotContain(TOKEN);
  }

  private static final String NOT_SIGNED_IN = "{'expect':'session/new'},{'reply':'session/new','error':{'code':-32000,"
      + "'message':'Authentication required'}}";

  private List<String> methodsSent() throws Exception {
    return fake.sent().stream().map(m -> m.path("method").asString("")).filter(m -> !m.isEmpty()).toList();
  }

  @Test
  void cursorSignedInByItsStatusCommandIsAskedOnceToTakeUpItsStoredSignInAndTheConversationOpens() throws Exception {
    signedIn = true;
    fake.script(INIT, NOT_SIGNED_IN, "{'expect':'authenticate'},{'reply':'authenticate','result':{}}", NEW);

    assertThat(session("cursor", Mode.EDIT, null).open()).isEqualTo("s-1");

    assertThat(methodsSent()).containsExactly("initialize", "session/new", "authenticate", "session/new");
    assertThat(fake.sent("authenticate").at("/params/methodId").asString()).isEqualTo("cursor_login");
    assertThat(statusAsked).hasValue(1);
  }

  @Test
  void cursorStillNotSignedInGivesAnActionableErrorAfterOneTry() throws Exception {
    signedIn = true;
    fake.script(INIT, NOT_SIGNED_IN, "{'expect':'authenticate'},{'reply':'authenticate','error':{'code':-32000,"
        + "'message':'Run agent login first'}}");

    assertThatThrownBy(() -> session("cursor", Mode.EDIT, null).open()).isInstanceOf(SessionException.class)
        .hasMessageContaining("signed in").hasMessageContaining("cursor-agent login");
    assertThat(methodsSent()).containsExactly("initialize", "session/new", "authenticate");
  }

  /** Cursor's authenticate on an account without a sign-in opens its sign-in page and never answers. */
  @Test
  void cursorNotKnownToBeSignedInIsNeverAskedToAuthenticateAndTheErrorSaysWhatToDo() throws Exception {
    signedIn = false;
    fake.script(INIT, NOT_SIGNED_IN);

    assertThatThrownBy(() -> session("cursor", Mode.EDIT, null).open()).isInstanceOf(SessionException.class)
        .hasMessageContaining("isn't signed in").hasMessageContaining("Agents page")
        .hasMessageContaining("cursor-agent login");
    assertThat(methodsSent()).containsExactly("initialize", "session/new");
    assertThat(statusAsked).hasValue(1);
  }

  @Test
  void cursorWhoseStatusCommandFailsIsNeverAskedToAuthenticate() throws Exception {
    fake.script(INIT, NOT_SIGNED_IN);
    // The status command runs with the session's program and the run's account variables: "java status" fails.
    AccountStatus status = new AccountStatus(fake.launcher(), dir, Duration.ofSeconds(20), Clock.systemUTC());
    session = (AcpSession) new SessionAdaptersConfiguration().acpSessions(fake.launcher(), status)
        .create(fake.spec("cursor", Mode.EDIT, null), sink);

    assertThatThrownBy(() -> session.open()).isInstanceOf(SessionException.class)
        .hasMessageContaining("isn't signed in");
    assertThat(methodsSent()).containsExactly("initialize", "session/new");
  }

  @Test
  void anAgentWithoutCursorsSignInIsNeverAskedToAuthenticate() throws Exception {
    fake.script(INIT.replace(",'authMethods':[{'id':'cursor_login','name':'Cursor Login'}]",
        ",'authMethods':[{'id':'github-oauth','name':'Sign in with GitHub'}]"), NOT_SIGNED_IN);

    assertThatThrownBy(() -> session("copilot", Mode.EDIT, null).open()).isInstanceOf(SessionException.class)
        .hasMessageContaining("signed in");
    assertThat(fake.transcriptText()).doesNotContain("\"authenticate\"");
    assertThat(statusAsked).hasValue(0);
  }

  @Test
  void anotherProtocolVersionIsRefused() throws Exception {
    fake.script("{'expect':'initialize'},{'reply':'initialize','result':{'protocolVersion':7}}");

    assertThatThrownBy(() -> session("cursor", Mode.EDIT, null).open()).isInstanceOf(SessionException.class)
        .hasMessageContaining("7");
  }

  @Test
  void fileTerminalAndUnknownRequestsAreRefused() throws Exception {
    fake.script(INIT, NEW, "{'expect':'session/prompt'}",
        "{'send':{'id':'f1','method':'fs/read_text_file','params':{'sessionId':'s-1','path':'/etc/passwd'}}}",
        "{'awaitResponse':'f1'}",
        "{'send':{'id':'f2','method':'fs/write_text_file','params':{'sessionId':'s-1','path':'/tmp/x',"
            + "'content':'x'}}}", "{'awaitResponse':'f2'}",
        "{'send':{'id':'f3','method':'terminal/create','params':{'sessionId':'s-1','command':'sh'}}}",
        "{'awaitResponse':'f3'}",
        "{'send':{'id':'f4','method':'vendor/unknown','params':{}}}", "{'awaitResponse':'f4'}",
        "{'reply':'session/prompt','result':{'stopReason':'end_turn'}}");
    session("cursor", Mode.EDIT, null).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);

    for (String id : List.of("f1", "f2", "f3", "f4")) {
      assertThat(fake.answer(id).at("/error/code").asInt()).isEqualTo(-32601);
    }
    assertThat(sink.asks).isEmpty();
  }

  @Test
  void cursorQuestionsPlansAndTodosReachTheSink() throws Exception {
    fake.script(INIT, NEW,
        "{'expect':'session/prompt'}",
        "{'send':{'id':'q1','method':'cursor/ask_question','params':{'title':'Which DB?','questions':["
            + "{'id':'db','prompt':'Which database should the fix target?','options':["
            + "{'id':'pg','label':'PostgreSQL'},{'id':'my','label':'MySQL'}]}]}}}",
        "{'awaitResponse':'q1'}",
        "{'send':{'id':'c1','method':'cursor/create_plan','params':{'plan':'1. Read 2. Fix','overview':'Fix'}}}",
        "{'awaitResponse':'c1'}",
        "{'send':{'id':'u1','method':'cursor/update_todos','params':{'todos':[{'id':'a','content':'Read the code',"
            + "'status':'completed'},{'id':'b','content':'Write the fix','status':'pending'}]}}}",
        "{'awaitResponse':'u1'}",
        "{'send':{'id':'u2','method':'cursor/update_todos','params':{'merge':true,'todos':[{'id':'b',"
            + "'status':'in_progress'}]}}}",
        "{'awaitResponse':'u2'}",
        "{'send':{'id':'k1','method':'cursor/task','params':{'description':'Search the tests'}}}",
        "{'awaitResponse':'k1'}",
        "{'reply':'session/prompt','result':{'stopReason':'end_turn'}}");
    sink.answer = q -> "MySQL";
    session("cursor", Mode.EDIT, null).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);

    SessionSink.Question q = sink.questions.getFirst();
    assertThat(q.text()).contains("Which database should the fix target?");
    assertThat(q.choices()).containsExactly("PostgreSQL", "MySQL");
    JsonNode answer = fake.answer("q1").at("/result/outcome");
    assertThat(answer.get("outcome").asString()).isEqualTo("answered");
    assertThat(answer.at("/answers/0/questionId").asString()).isEqualTo("db");
    assertThat(answer.at("/answers/0/selectedOptionIds/0").asString()).isEqualTo("my");
    assertThat(fake.answer("c1").at("/result/outcome/outcome").asString()).isEqualTo("accepted");
    assertThat(sink.text(AgentText.class)).contains("1. Read 2. Fix");
    // A merge updates the to-dos it names and keeps the others.
    assertThat(sink.items(Plan.class).getLast().steps()).containsExactly(
        new Plan.Step("Read the code", "completed"), new Plan.Step("Write the fix", "in_progress"));
    assertThat(fake.answer("u1").has("result")).isTrue();
    assertThat(fake.answer("k1").has("result")).isTrue();
    assertThat(sink.notices()).contains("Search the tests");
  }

  @Test
  void cursorsSubagentIsItsToolCallAndKeepsItsKindAndTitle() throws Exception {
    fake.script(INIT, NEW,
        "{'expect':'session/prompt'}",
        update("{'sessionUpdate':'tool_call','toolCallId':'k1','title':'Task','kind':'other',"
            + "'status':'in_progress'}"),
        "{'send':{'method':'cursor/task','params':{'toolCallId':'k1','description':'Search the tests',"
            + "'prompt':'Find every retry test','subagentType':'explore'}}}",
        update("{'sessionUpdate':'tool_call_update','toolCallId':'k1','title':'Task','kind':'other',"
            + "'status':'completed'}"),
        "{'send':{'method':'cursor/task','params':{'toolCallId':'k1','description':'Search the tests',"
            + "'durationMs':1200}}}",
        "{'reply':'session/prompt','result':{'stopReason':'end_turn'}}");
    session("cursor", Mode.EDIT, null).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);

    List<ToolCall> calls = sink.items(ToolCall.class).stream().filter(c -> "k1".equals(c.itemId())).toList();
    assertThat(calls.stream().filter(c -> c.kind() != null).reduce((a, b) -> b).orElseThrow()).satisfies(c -> {
      assertThat(c.kind()).isEqualTo(ToolKind.AGENT);
      assertThat(c.title()).isEqualTo("Search the tests");
    });
    assertThat(calls.stream().filter(c -> c.title() != null).reduce((a, b) -> b).orElseThrow().title())
        .isEqualTo("Search the tests");
    assertThat(calls.getLast().status()).isEqualTo(ToolStatus.COMPLETED);
    // Cursor can't stop one subagent: the page shows no Stop for it.
    assertThat(session.stopsSubagents()).isFalse();
    assertThat(sink.notices()).doesNotContain("runs a subagent");
  }

  @Test
  void cursorsQuestionsSentAsPermissionsAreAskedAsQuestionsNeverAnsweredByTheBroker() throws Exception {
    String request = "'method':'session/request_permission','params':{'sessionId':'s-1','toolCall':{"
        + "'toolCallId':'ask-1','title':'Question','content':[{'type':'content','content':{'type':'text',"
        + "'text':'Which database?'}}]},'options':[{'optionId':'pg','name':'PostgreSQL','kind':'allow_once'},"
        + "{'optionId':'my','name':'MySQL','kind':'allow_once'},"
        + "{'optionId':'__ask_question_skip__','name':'Skip','kind':'reject_once'}]}";
    fake.script(INIT, NEW, "{'expect':'session/prompt'}", "{'send':{'id':'q1'," + request + "}}",
        "{'awaitResponse':'q1'}", "{'send':{'id':'q2'," + request + "}}", "{'awaitResponse':'q2'}",
        "{'reply':'session/prompt','result':{'stopReason':'end_turn'}}");
    sink.answer = q -> q.itemId().endsWith("q1") ? "MySQL" : "Neither: use SQLite";
    session("cursor", Mode.BYPASS, null).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);

    assertThat(sink.asks).isEmpty();
    assertThat(sink.questions).hasSize(2);
    assertThat(sink.questions.getFirst().text()).isEqualTo("Which database?");
    assertThat(sink.questions.getFirst().choices()).containsExactly("PostgreSQL", "MySQL", "Skip");
    assertThat(fake.answer("q1").at("/result/outcome/optionId").asString()).isEqualTo("my");
    assertThat(fake.answer("q2").at("/result/outcome/optionId").asString()).isEqualTo("__ask_question_skip__");
  }

  @Test
  void antigravitysQuestionsWarningsAndCommandFieldsReachThePerson() throws Exception {
    fake.script(INIT, NEW, "{'expect':'session/prompt'}",
        "{'send':{'id':'q1','method':'session/request_permission','params':{'sessionId':'s-1','toolCall':{"
            + "'toolCallId':'interaction_7','title':'Which database?'},'options':["
            + "{'optionId':'o1','name':'PostgreSQL','kind':'allow_once'},"
            + "{'optionId':'o2','name':'MySQL','kind':'allow_once'}]}}}",
        "{'awaitResponse':'q1'}",
        "{'send':{'id':'p1','method':'session/request_permission','params':{'sessionId':'s-1','toolCall':{"
            + "'toolCallId':'t9','title':'Run','kind':'execute','rawInput':{'CommandLine':'npm test','Cwd':'/w'}},"
            + "'options':[{'optionId':'a','name':'Allow','kind':'allow_once'},{'optionId':'aa','name':"
            + "'Always allow','kind':'allow_always','_meta':{'agy.security.warning':{'title':'Risky',"
            + "'message':'Allows every npm command from now on'}}},"
            + "{'optionId':'r','name':'Reject','kind':'reject_once'}]}}}",
        "{'awaitResponse':'p1'}",
        update("{'sessionUpdate':'tool_call_update','toolCallId':'t9','status':'completed','rawOutput':{"
            + "'combinedOutput':'4 tests passed','exitCode':0}}"),
        "{'reply':'session/prompt','result':{'stopReason':'end_turn'}}");
    sink.answer = q -> "PostgreSQL";
    session("antigravity", Mode.BYPASS, null).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);

    // A question is the person's to answer, even where the broker allows everything.
    assertThat(sink.questions).singleElement().extracting(SessionSink.Question::text).isEqualTo("Which database?");
    assertThat(fake.answer("q1").at("/result/outcome/optionId").asString()).isEqualTo("o1");
    SessionSink.PermissionAsk run = sink.asks.getFirst();
    assertThat(sink.asks).hasSize(1);
    assertThat(run.command()).isEqualTo("npm test");
    assertThat(run.options().get(1).label()).contains("Always allow", "Allows every npm command from now on");
    assertThat(sink.items(RunItem.ToolCall.class).getLast().output()).isEqualTo("4 tests passed");
  }

  @Test
  void malformedLinesArePassedOverAndAnOversizedFrameStopsTheProgram() throws Exception {
    fake.script(INIT, NEW, "{'expect':'session/prompt'}", "{'raw':'not json at all'}", "{'raw':'{\\'x\\':1}'}",
        update("{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'still here'}}"),
        "{'big':34000000}", "{'sleep':10000}");
    session("cursor", Mode.EDIT, null).open();
    session.prompt(new Prompt("Go", List.of()));

    SessionSink.TurnEnd end = sink.awaitTurnEnd(1);
    sink.awaitExit();

    assertThat(sink.text(AgentText.class)).isEqualTo("still here");
    assertThat(end.stopReason()).isEqualTo("error");
    assertThat(sink.items(Notice.class)).anyMatch(n -> n.level() == Notice.Level.ERROR
        && n.text().contains("32 MiB"));
    assertThat(sink.exitCode).isNull();
    assertThat(sink.order.getLast()).isEqualTo("exited");
  }

  @Test
  void theProgramDyingMidTurnEndsTheTurnAndHandsOverItsErrorOutput() throws Exception {
    fake.script(INIT, NEW, "{'expect':'session/prompt'}", "{'stderr':'panic: model stream broke'}",
        "{'exit':3}");
    session("cursor", Mode.EDIT, null).open();
    session.prompt(new Prompt("Go", List.of()));

    SessionSink.TurnEnd end = sink.awaitTurnEnd(1);
    sink.awaitExit();

    assertThat(end.stopReason()).isEqualTo("error");
    assertThat(end.error()).contains("3");
    assertThat(sink.exitCode).isEqualTo(3);
    assertThat(sink.lastLines).contains("panic: model stream broke");
    assertThat(sink.order).containsSubsequence("turnEnded", "exited");
    assertThat(session.alive()).isFalse();
    assertThatThrownBy(() -> session.prompt(new Prompt("Again", List.of()))).isInstanceOf(SessionException.class);
  }

  @Test
  void tokensNeverReachTheLogsOrTheSessionsOwnWords() throws Exception {
    fake.script(INIT, NEW, "{'expect':'session/prompt'}", "{'raw':'debug: Authorization Bearer " + TOKEN + "'}",
        "{'stderr':'using " + TOKEN + "'}",
        update("{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'header " + TOKEN + "'}}"),
        "{'send':{'id':'p1','method':'session/request_permission','params':{'sessionId':'s-1','toolCall':{"
            + "'toolCallId':'t1','title':'Call with " + TOKEN + "','kind':'execute','rawInput':{'command':"
            + "'curl -H \\'Authorization: Bearer " + TOKEN + "\\' http://127.0.0.1/mcp'}},'options':["
            + "{'optionId':'yes','name':'Allow " + TOKEN + "','kind':'allow_once'}]}}}",
        "{'awaitResponse':'p1'}",
        "{'send':{'id':'q1','method':'cursor/ask_question','params':{'questions':[{'id':'k','prompt':'Use "
            + TOKEN + "?','options':[{'id':'y','label':'Yes'}]}]}}}",
        "{'awaitResponse':'q1'}",
        "{'reply':'session/prompt','error':{'code':-32603,'message':'MCP dev-db refused " + TOKEN + "'}}");
    session("cursor", Mode.EDIT, null).open();
    session.prompt(new Prompt("Go", List.of()));

    SessionSink.TurnEnd end = sink.awaitTurnEnd(1);

    assertThat(end.stopReason()).isEqualTo("error");
    assertThat(end.error()).contains("MCP dev-db refused");
    assertThat(sink.asks.getFirst().command()).startsWith("curl -H");
    assertThat(fake.answer("p1").at("/result/outcome/optionId").asString()).isEqualTo("yes");
    assertThat(sink.questions.getFirst().text()).startsWith("Use ");
    sink.noTokenAnywhere();
    until("the stray line in the log", () -> logText().contains("debug: Authorization"));
    assertThat(logText()).doesNotContain(TOKEN);
  }

  @Test
  void copilotNeverGetsTheCommandsThatSwitchOffItsQuestions() throws Exception {
    fake.script(INIT, NEW);
    session("copilot", Mode.EDIT, null).open();

    for (String command : List.of("/allow-all", "  /YOLO on", "/permissions allow-all", "/autopilot", "/goal on")) {
      assertThatThrownBy(() -> session.prompt(new Prompt(command, List.of())))
          .isInstanceOf(SessionException.class).hasMessageContaining("Bypass");
    }
    assertThat(fake.transcriptText()).doesNotContain("session/prompt");
  }

  @Test
  void antigravityNeverGetsTheLogoutOfTheAccountOtherRunsShare() throws Exception {
    fake.script(INIT, NEW);
    session("antigravity", Mode.EDIT, null).open();

    assertThatThrownBy(() -> session.prompt(new Prompt("/LOGOUT", List.of())))
        .isInstanceOf(SessionException.class).hasMessageContaining("sign out");
    assertThat(fake.transcriptText()).doesNotContain("session/prompt");
  }

  @Test
  void cursorCanSwitchToBypassModeWithoutFailingOnUnchangedModelOrEffort() throws Exception {
    fake.script(INIT, "{'expect':'session/new'},{'reply':'session/new','result':{'sessionId':'s-1',"
        + CURSOR_MODES + ",'models':{'currentModelId':'gemini-4-neon','availableModels':["
        + "{'modelId':'gemini-4-neon','name':'Gemini 4 Neon'},{'modelId':'sonnet','name':'Sonnet'}]}}}",
        "{'expect':'session/set_model'},{'reply':'session/set_model','result':{}}");
    session = new AcpSession(fake.spec("cursor", new Settings(Mode.EDIT, "gemini-4-neon", "high"), null), sink,
        fake.launcher(), this::statusSaysSignedIn);
    session.open();

    // Switching only the mode to BYPASS succeeds even though Cursor has no thought_level option and effort="high" was kept.
    assertThat(session.configure(new Settings(Mode.BYPASS, "gemini-4-neon", "high"))).isTrue();
    assertThat(fake.sent().stream().filter(m -> "session/set_model".equals(m.path("method").asString("")))).isEmpty();
    // Explicitly changing effort to an unoffered value is still rejected.
    assertThat(session.configure(new Settings(Mode.BYPASS, "gemini-4-neon", "low"))).isFalse();
    // Explicitly changing model to another offered model still calls session/set_model.
    assertThat(session.configure(new Settings(Mode.BYPASS, "sonnet", "high"))).isTrue();
    assertThat(fake.sent("session/set_model").at("/params/modelId").asString()).isEqualTo("sonnet");
  }

  @Test
  void acpSessionAcceptsBypassModeWhileOpeningBeforeSessionIdArrives() throws Exception {
    fake.script(INIT, "{'expect':'session/new'},{'reply':'session/new','result':{'sessionId':'s-1',"
        + CURSOR_MODES + ",'configOptions':["
        + "{'id':'model','name':'Model','category':'model','type':'select','currentValue':'auto',"
        + "'options':[{'value':'auto','name':'Auto'},{'value':'sonnet','name':'Sonnet'}]}]}}",
        "{'expect':'session/set_config_option'},{'reply':'session/set_config_option','result':{}}");
    session = new AcpSession(fake.spec("cursor", new Settings(Mode.EDIT, null, null), null), sink,
        fake.launcher(), this::statusSaysSignedIn);

    // Mode change before open() finishes is accepted and kept rather than failing with Can't change now.
    assertThat(session.configure(new Settings(Mode.BYPASS, "sonnet", null))).isTrue();
    session.open();

    until("model option applied during open", () -> configOptions().size() == 1);
    assertThat(configOptions()).containsExactly("model=sonnet");
  }

  @Test
  void acpSessionTracksEffectiveEffortAcrossModeChanges() throws Exception {
    fake.script(INIT, "{'expect':'session/new'},{'reply':'session/new','result':{'sessionId':'s-9',"
        + "'modes':{'currentModeId':'default','availableModes':[{'id':'default','name':'Default'}]},"
        + "'configOptions':["
        + "{'id':'thinking_level','name':'Thinking','category':'thought_level','type':'select',"
        + "'currentValue':'high','options':[{'value':'low','name':'Low'},{'value':'high','name':'High'}]}]}}",
        "{'expect':'session/set_config_option'},{'reply':'session/set_config_option','result':{}}");
    session = new AcpSession(fake.spec("antigravity", new Settings(Mode.EDIT, null, "high"), null), sink,
        fake.launcher(), this::statusSaysSignedIn);
    session.open();

    assertThat(session.configure(new Settings(Mode.EDIT, null, "low"))).isTrue();
    assertThat(session.configure(new Settings(Mode.BYPASS, null, "low"))).isTrue();
    assertThat(configOptions()).containsExactly("thinking_level=low");
  }

  private static String update(String update) {
    return update("s-1", update);
  }

  private static String update(String sessionId, String update) {
    return "{'send':{'method':'session/update','params':{'sessionId':'" + sessionId + "','update':" + update + "}}}";
  }

  private List<String> modeIds() {
    try {
      return fake.sent().stream().filter(m -> "session/set_mode".equals(m.path("method").asString("")))
          .map(m -> m.at("/params/modeId").asString()).toList();
    } catch (Exception e) {
      throw new IllegalStateException(e);
    }
  }

  private List<String> configOptions() {
    try {
      return fake.sent().stream().filter(m -> "session/set_config_option".equals(m.path("method").asString("")))
          .map(m -> m.at("/params/configId").asString() + "=" + m.at("/params/value").asString()).toList();
    } catch (Exception e) {
      throw new IllegalStateException(e);
    }
  }

  private String logText() {
    return String.join("\n", logs.list.stream().map(ILoggingEvent::getFormattedMessage).toList());
  }
}
