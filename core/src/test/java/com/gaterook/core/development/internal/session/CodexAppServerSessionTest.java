package com.gaterook.core.development.internal.session;

import static com.gaterook.core.development.internal.session.FakeAgents.TOKEN;
import static com.gaterook.core.development.internal.session.FakeAgents.until;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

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
import com.gaterook.plugin.protocol.GppJson;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.JsonNode;

/** Codex app-server sessions against a scripted agent program. */
@DisabledOnOs(OS.WINDOWS)
class CodexAppServerSessionTest {

  private static final String INIT = "{'expect':'initialize'},{'reply':'initialize','result':"
      + "{'userAgent':'codex/0.162.1'}},{'expect':'initialized'}";
  private static final String START = "{'expect':'thread/start'},{'reply':'thread/start','result':"
      + "{'thread':{'id':'th-1'},'model':'gpt-5.5'}}";
  private static final String TURN = "{'expect':'turn/start'},{'reply':'turn/start','result':"
      + "{'turn':{'id':'tu-1','status':'inProgress','items':[]}}}";

  @TempDir
  Path dir;

  private FakeAgents fake;
  private final FakeAgents.Sink sink = new FakeAgents.Sink();
  private CodexAppServerSession session;

  @BeforeEach
  void setUp() throws Exception {
    fake = new FakeAgents(dir);
  }

  @AfterEach
  void tearDown() throws InterruptedException {
    if (session != null) {
      session.close();
      // The program ends, and its last file writes in the temporary folder end before JUnit deletes it.
      sink.awaitExit();
    }
  }

  private CodexAppServerSession session(Settings settings, String resumeId) {
    session = new CodexAppServerSession(fake.spec("codex", settings, resumeId), sink, fake.launcher());
    return session;
  }

  private CodexAppServerSession session(Mode mode) {
    return session(new Settings(mode, null, null), null);
  }

  @Test
  void aThreadStartsInTheWorktreeWithApprovalsComingToGateRookAndTheEndpointsAsHttpServers() throws Exception {
    fake.script(INIT, START);

    assertThat(session(new Settings(Mode.EDIT, "gpt-5.5", "high"), null).open()).isEqualTo("th-1");

    assertThat(fake.sent("initialize").at("/params/clientInfo/name").asString()).isEqualTo("gaterook");
    JsonNode start = fake.sent("thread/start").get("params");
    assertThat(start.get("cwd").asString()).isEqualTo(fake.worktree().toString());
    assertThat(start.get("model").asString()).isEqualTo("gpt-5.5");
    assertThat(start.get("approvalPolicy").asString()).isEqualTo("on-request");
    assertThat(start.get("approvalsReviewer").asString()).isEqualTo("user");
    assertThat(start.get("sandbox").asString()).isEqualTo("workspace-write");
    assertThat(start.get("config").get("features.default_mode_request_user_input").asBoolean()).isTrue();
    assertThat(start.get("config").get("tools.experimental_request_user_input.enabled").asBoolean()).isTrue();
    JsonNode server = start.at("/config").get("mcp_servers.dev-db");
    assertThat(server.get("url").asString()).isEqualTo(FakeAgents.ENDPOINT.url());
    assertThat(server.at("/http_headers/Authorization").asString()).isEqualTo("Bearer " + TOKEN);
    assertThat(server.has("tools")).isFalse();
    assertThat(start.at("/config").has("skills.include_instructions")).isFalse();
    // The worktree's own Codex settings never run programs outside the sandbox, and trust is never saved for it.
    assertThat(start.at("/config/projects").get(fake.worktree().toString()).get("trust_level").asString())
        .isEqualTo("untrusted");
    assertThat(start.at("/config/project_root_markers").isArray()).isTrue();
    assertThat(start.at("/config/project_root_markers").size()).isZero();
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void compactsAtFourHundredThousandTokensOfActiveContextOnStartAndResume(boolean resume) throws Exception {
    fake.script(INIT, resume ? "{'expect':'thread/resume'},{'reply':'thread/resume','result':{'thread':{'id':'th-old'}}}"
        : START);
    session(new Settings(Mode.EDIT, null, null), resume ? "th-old" : null).open();

    JsonNode config = fake.sent(resume ? "thread/resume" : "thread/start").at("/params/config");
    assertThat(config.path("model_auto_compact_token_limit").asLong(0)).isEqualTo(400_000);
    assertThat(config.path("model_auto_compact_token_limit_scope").asString("")).isEqualTo("total");
    assertThat(config.has("model_context_window")).isFalse();
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void taskThreadsDiscoverSkillsOnDemandAndDelegateOnlyTicketToolsToGateRook(boolean resume) throws Exception {
    AgentSession.Spec base = fake.spec("codex", Mode.ASK, resume ? "th-old" : null);
    AgentSession.Endpoint tickets = AgentSession.Endpoint.tickets("http://127.0.0.1:9/mcp/run/tickets", "ticket-token");
    AgentSession.Spec spec = new AgentSession.Spec(base.runId(), base.agent(), base.program(), base.worktree(),
        base.runDir(), base.accountEnv(), base.settings(), List.of(FakeAgents.ENDPOINT, tickets), List.of(),
        base.resumeId());
    String method = resume ? "thread/resume" : "thread/start";
    fake.script(INIT, resume ? "{'expect':'thread/resume'},{'reply':'thread/resume','result':{'thread':{'id':'th-old'}}}"
        : START);
    session = new CodexAppServerSession(spec, sink, fake.launcher());
    session.open();

    JsonNode config = fake.sent(method).at("/params/config");
    assertThat(config.get("skills.include_instructions").booleanValue()).isFalse();
    JsonNode server = config.get("mcp_servers.gaterook_tickets");
    assertThat(server.path("url").asString()).isEqualTo(tickets.url());
    assertThat(server.at("/http_headers/Authorization").asString()).isEqualTo("Bearer ticket-token");
    JsonNode tools = server.get("tools");
    assertThat(tools.propertyNames()).containsExactlyInAnyOrder("list_tickets", "get_ticket", "add_comment",
        "list_skills", "get_skill", "update_plan", "store_memory", "search_memories", "read_conversation",
        "queue_merge", "merge_checkpoint", "wait_for_merge", "report_merge_progress", "report_merge_checks");
    tools.forEach(tool -> assertThat(tool.path("approval_mode").asString()).isEqualTo("approve"));
    assertThat(config.get("mcp_servers.dev-db").has("tools")).isFalse();
  }

  @Test
  void editAllowsBothMemberWorktreesAndTheScratchpadAndTreatsTheirSettingsAsUntrusted() throws Exception {
    Path one = Files.createDirectory(fake.worktree().resolve("1-api"));
    Path two = Files.createDirectory(fake.worktree().resolve("2-web"));
    Path scratch = fake.worktree().getParent().resolve("scratch");
    AgentSession.Spec base = fake.spec("codex", Mode.EDIT, null);
    AgentSession.Spec shared = new AgentSession.Spec(base.runId(), base.agent(), base.program(), base.worktree(),
        base.runDir(), base.accountEnv(), base.settings(), base.endpoints(), base.readOnly(), null, List.of(one, two),
        scratch);
    fake.script(INIT, START, TURN, note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    session = new CodexAppServerSession(shared, sink, fake.launcher());
    session.open();
    session.prompt(new Prompt("Review both", List.of()));
    sink.awaitTurnEnd(1);

    JsonNode trust = fake.sent("thread/start").at("/params/config/projects");
    for (Path folder : List.of(fake.worktree(), one, two)) {
      assertThat(trust.get(folder.toString()).get("trust_level").asString()).isEqualTo("untrusted");
    }
    assertThat(fake.sent("turn/start").at("/params/sandboxPolicy/writableRoots")).extracting(JsonNode::asString)
        .containsExactly(one.toString(), two.toString(), scratch.toString());
  }

  @Test
  void ultraUsesNativeReasoningEffortAndSwitchingOffRestoresTheChosenLevel() throws Exception {
    String done = note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}");
    fake.script(INIT, START, TURN, done, TURN, done);
    session(new Settings(Mode.EDIT, "model-a", "high", true), null).open();
    session.prompt(new Prompt("First", List.of()));
    sink.awaitTurnEnd(1);
    assertThat(session.configure(new Settings(Mode.EDIT, "model-a", "high", false))).isTrue();
    session.prompt(new Prompt("Second", List.of()));
    sink.awaitTurnEnd(2);
    assertThat(fake.sent().stream().filter(m -> "turn/start".equals(m.path("method").asString(""))))
        .extracting(m -> m.at("/params/effort").asString()).containsExactly("ultra", "high");
  }

  @Test
  void fastModeUsesTheNativeServiceTierWithoutChangingEffort() throws Exception {
    String done = note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}");
    fake.script(INIT, START, TURN, done, TURN, done, TURN, done);
    session(new Settings(Mode.EDIT, "model-a", "high"), null).open();
    session.prompt(new Prompt("Inherited speed", List.of()));
    sink.awaitTurnEnd(1);
    for (boolean fast : List.of(true, false)) {
      assertThat(session.configure(new Settings(Mode.EDIT, "model-a", "high", true, fast))).isTrue();
      session.prompt(new Prompt("Selected speed", List.of()));
      sink.awaitTurnEnd(fast ? 2 : 3);
    }
    var turns = fake.sent().stream().filter(m -> "turn/start".equals(m.path("method").asString(""))).toList();
    assertThat(turns.getFirst().path("params").has("serviceTier")).isFalse();
    assertThat(turns.subList(1, 3)).extracting(m -> m.at("/params/serviceTier").asString())
        .containsExactly("priority", "default");
    assertThat(turns).extracting(m -> m.at("/params/effort").asString()).containsExactly("high", "ultra", "ultra");
  }

  @Test
  void disablingInheritedUltraUsesTheSelectedModelsDefaultWhenNoRegularLevelWasChosen() throws Exception {
    fake.script(INIT, START,
        "{'expect':'config/read'},{'reply':'config/read','result':{'config':{'model_reasoning_effort':'ultra'}}}",
        "{'expect':'model/list'},{'reply':'model/list','result':{'data':[{'model':'gpt-5.5','defaultReasoningEffort':'medium'}]}}",
        TURN, note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    session(new Settings(Mode.EDIT, null, null, false), null).open();
    session.prompt(new Prompt("Use the default effort", List.of()));
    sink.awaitTurnEnd(1);
    assertThat(fake.sent("turn/start").at("/params/effort").asString()).isEqualTo("medium");
  }

  @Test
  void aTurnMapsItsItemsAndEndsWithUsageAndTheAccountsLimit() throws Exception {
    Path image = Files.write(fake.runDir().resolve("screen.png"), new byte[] {1, 2, 3});
    fake.script(INIT, START, TURN,
        note("turn/started", "'turn':{'id':'tu-1','status':'inProgress','items':[]}"),
        note("item/started", "'turnId':'tu-1','item':{'type':'reasoning','id':'r1','summary':[],'content':[]}"),
        note("item/reasoning/summaryTextDelta", "'turnId':'tu-1','itemId':'r1','delta':'Thinking.','summaryIndex':0"),
        note("item/completed", "'turnId':'tu-1','item':{'type':'reasoning','id':'r1','summary':['Thinking.'],"
            + "'content':[]}"),
        note("item/started", "'turnId':'tu-1','item':{'type':'commandExecution','id':'c1','command':'mvn test',"
            + "'cwd':'/w','status':'inProgress','commandActions':[]}"),
        note("item/completed", "'turnId':'tu-1','item':{'type':'commandExecution','id':'c1','command':'mvn test',"
            + "'cwd':'/w','status':'failed','aggregatedOutput':'BUILD FAILURE','exitCode':1,'commandActions':[]}"),
        note("item/started", "'turnId':'tu-1','item':{'type':'fileChange','id':'f1','status':'inProgress',"
            + "'changes':[{'path':'src/Pay.java','kind':{'type':'update'},'diff':'@@'}]}"),
        note("item/completed", "'turnId':'tu-1','item':{'type':'fileChange','id':'f1','status':'completed',"
            + "'changes':[{'path':'src/Pay.java','kind':{'type':'update'},'diff':'@@'}]}"),
        note("item/started", "'turnId':'tu-1','item':{'type':'mcpToolCall','id':'m1','server':'dev-db',"
            + "'tool':'sql_query','status':'inProgress','arguments':{}}"),
        note("turn/plan/updated", "'turnId':'tu-1','plan':[{'step':'Reproduce','status':'completed'},"
            + "{'step':'Fix','status':'inProgress'}]"),
        note("item/started", "'turnId':'tu-1','item':{'type':'agentMessage','id':'a1','text':''}"),
        note("item/agentMessage/delta", "'turnId':'tu-1','itemId':'a1','delta':'Fixed '"),
        note("item/agentMessage/delta", "'turnId':'tu-1','itemId':'a1','delta':'it.'"),
        note("item/completed", "'turnId':'tu-1','item':{'type':'agentMessage','id':'a1','text':'Fixed it.'}"),
        note("item/completed", "'turnId':'tu-1','item':{'type':'agentMessage','id':'a2','text':'Also done.'}"),
        note("thread/tokenUsage/updated", "'turnId':'old-turn','tokenUsage':{'total':{'inputTokens':999999}}"),
        child("thread/tokenUsage/updated", "'turnId':'other','tokenUsage':{'total':{'inputTokens':999999}}"),
        note("model/rerouted", "'turnId':'tu-1','toModel':'gpt-6.1-sol'"),
        note("thread/tokenUsage/updated", "'turnId':'tu-1','tokenUsage':{'modelContextWindow':200000,'last':{"
            + "'inputTokens':900,"
            + "'outputTokens':80,'cachedInputTokens':0,'reasoningOutputTokens':10,'totalTokens':980},'total':"
            + "{'inputTokens':1500,'outputTokens':180,'cachedInputTokens':1200,'cacheWriteInputTokens':100,"
            + "'reasoningOutputTokens':10,'totalTokens':1680}}"),
        "{'send':{'method':'account/rateLimits/updated','params':{'rateLimits':{'primary':{'usedPercent':42,"
            + "'windowDurationMins':300}}}}}",
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    session(Mode.EDIT).open();

    session.prompt(new Prompt("Fix PAY-311", List.of(new Attachment(Attachment.Kind.IMAGE, image, "screen.png",
        "image/png"), new Attachment(Attachment.Kind.FOLDER, fake.runDir(), "run", null))));
    SessionSink.TurnEnd end = sink.awaitTurnEnd(1);

    JsonNode turn = fake.sent("turn/start").get("params");
    assertThat(turn.get("threadId").asString()).isEqualTo("th-1");
    assertThat(turn.at("/input/0/type").asString()).isEqualTo("text");
    assertThat(turn.at("/input/0/text").asString()).startsWith("Fix PAY-311").contains(fake.runDir().toString());
    assertThat(turn.at("/input/1/type").asString()).isEqualTo("localImage");
    assertThat(turn.at("/input/1/path").asString()).isEqualTo(image.toString());
    assertThat(turn.at("/sandboxPolicy/type").asString()).isEqualTo("workspaceWrite");
    assertThat(turn.at("/sandboxPolicy/writableRoots/0").asString()).isEqualTo(fake.worktree().toString());
    assertThat(turn.at("/sandboxPolicy/writableRoots").size()).isEqualTo(1);
    assertThat(turn.at("/sandboxPolicy/networkAccess").asBoolean()).isFalse();
    assertThat(turn.at("/approvalPolicy").asString()).isEqualTo("on-request");
    assertThat(turn.at("/approvalsReviewer").asString()).isEqualTo("user");

    assertThat(end.stopReason()).isEqualTo("end_turn");
    assertThat(sink.items(RunItem.Context.class)).containsExactly(new RunItem.Context(980L, 200000L));
    assertThat(end.usage().inputTokens()).isEqualTo(900L);
    assertThat(end.usage().outputTokens()).isEqualTo(80L);
    assertThat(end.usage().limit()).contains("42%");
    assertThat(sink.counters).extracting(FakeAgents.Sink.Reading::usage)
        .containsExactly(new RunItem.ModelUsage("gpt-6.1-sol", 1500L, 1200L, 100L, 180L, null));
    assertThat(sink.items(RunItem.Usage.class)).singleElement()
        .satisfies(u -> assertThat(u.status()).isEqualTo(new RunItem.Limit(false, null)));
    assertThat(sink.text(Thinking.class)).isEqualTo("Thinking.");
    assertThat(sink.text(AgentText.class)).isEqualTo("Fixed it.Also done.");
    assertThat(sink.items(AgentText.class)).filteredOn(AgentText::done).extracting(AgentText::itemId)
        .containsExactly("a1", "a2");
    ToolCall command = sink.items(ToolCall.class).stream().filter(t -> t.itemId().equals("c1")).toList().getLast();
    assertThat(command.kind()).isEqualTo(ToolKind.EXECUTE);
    assertThat(command.command()).isEqualTo("mvn test");
    assertThat(command.status()).isEqualTo(ToolStatus.FAILED);
    assertThat(command.output()).isEqualTo("BUILD FAILURE");
    ToolCall edit = sink.items(ToolCall.class).stream().filter(t -> t.itemId().equals("f1")).toList().getLast();
    assertThat(edit.kind()).isEqualTo(ToolKind.EDIT);
    assertThat(edit.paths()).containsExactly("src/Pay.java");
    assertThat(edit.status()).isEqualTo(ToolStatus.COMPLETED);
    ToolCall mcp = sink.items(ToolCall.class).stream().filter(t -> t.itemId().equals("m1")).findFirst()
        .orElseThrow();
    assertThat(mcp.kind()).isEqualTo(ToolKind.MCP);
    assertThat(mcp.title()).contains("sql_query");
    assertThat(sink.items(Plan.class).getLast().steps()).containsExactly(new Plan.Step("Reproduce", "completed"),
        new Plan.Step("Fix", "in_progress"));
  }

  @Test
  void aFollowUpReachesTheActiveTurnWithItsAttachmentsAndKeepsItRunning() throws Exception {
    fake.script(INIT, START, TURN,
        note("turn/started", "'turn':{'id':'tu-1','status':'inProgress'}"),
        note("turn/completed", "'turn':{'id':'earlier-turn','status':'interrupted'}"),
        "{'expect':'turn/steer'},{'reply':'turn/steer','result':{'turnId':'tu-1'}}",
        note("item/completed", "'turnId':'tu-1','item':{'type':'userMessage','id':'u2','clientId':'user-2',"
            + "'content':[{'type':'text','text':'Check this too'}]}"),
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed'}"));
    session(Mode.EDIT).open();
    Path image = fake.runDir().resolve("screen.png");
    Path file = fake.runDir().resolve("change.txt");
    Prompt followUp = new Prompt("Check this too", List.of(new Attachment(Attachment.Kind.IMAGE, image, "screen.png",
        "image/png"), new Attachment(Attachment.Kind.FILE, file, "change.txt", "text/plain")), "user-2");
    assertThat(session.supportsSteering()).isTrue();
    assertThat(session.steer(followUp)).isFalse();
    session.prompt(new Prompt("Work on the change", List.of()));
    assertThat(session.steer(followUp)).isTrue();
    assertThat(sink.awaitTurnEnd(1).stopReason()).isEqualTo("end_turn");
    assertThat(session.steer(followUp)).isFalse();

    JsonNode params = fake.sent("turn/steer").get("params");
    assertThat(params.propertyNames()).containsExactlyInAnyOrder("threadId", "expectedTurnId", "clientUserMessageId", "input");
    assertThat(params.path("threadId").asString()).isEqualTo("th-1");
    assertThat(params.path("expectedTurnId").asString()).isEqualTo("tu-1");
    assertThat(params.path("clientUserMessageId").asString()).isEqualTo("user-2");
    assertThat(params.at("/input/0/text").asString()).isEqualTo("Check this too\n\nAttached file: " + file);
    assertThat(params.at("/input/1/type").asString()).isEqualTo("localImage");
    assertThat(params.at("/input/1/path").asString()).isEqualTo(image.toString());
    assertThat(sink.items(RunItem.UserText.class)).isEmpty();
    assertThat(fake.sent().stream().map(m -> m.path("method").asString("")))
        .containsExactly("initialize", "initialized", "thread/start", "account/rateLimits/read", "turn/start", "turn/steer");
  }

  @Test
  void readsInitialPlanWithoutInferringARejectedTurnAndThenFollowsNotifications() throws Exception {
    fake.script(INIT, START, "{'expect':'account/rateLimits/read'}",
        "{'reply':'account/rateLimits/read','result':{'rateLimits':{'planType':'pro','primary':{'usedPercent':100}}}}",
        TURN, "{'send':{'method':'account/rateLimits/updated','params':{'rateLimits':{'primary':{'usedPercent':8}}}}}");
    session(Mode.EDIT).open();
    until("initial quota", () -> !sink.items(RunItem.Usage.class).isEmpty());
    var initial = sink.items(RunItem.Usage.class).getFirst();
    assertThat(initial.status()).isNull();
    assertThat(initial.quota().plan()).isEqualTo("Pro");
    assertThat(initial.quota().windows()).containsExactly(new RunItem.Window("Primary limit", 100, null));
    session.prompt(new Prompt("Go", List.of()));
    until("live quota", () -> sink.items(RunItem.Usage.class).size() == 2);
    assertThat(sink.items(RunItem.Usage.class).getLast().quota().windows())
        .containsExactly(new RunItem.Window("Primary limit", 8, null));
  }

  @Test
  void steeringDistinguishesARefusalAnUnconfirmedDeliveryAndAnUnsupportedMethod() throws Exception {
    fake.script(INIT, START, TURN,
        "{'expect':'turn/steer'},{'reply':'turn/steer','error':{'code':-32600,'message':'Turn ID mismatch'}}",
        "{'expect':'turn/steer'},{'reply':'turn/steer','result':{'turnId':'different-turn'}}",
        "{'expect':'turn/steer'},{'reply':'turn/steer','error':{'code':-32601,'message':'Unknown method'}}");
    session(Mode.EDIT).open();
    session.prompt(new Prompt("Go", List.of()));
    assertThat(session.steer(new Prompt("Check the log", List.of(), "user-2"))).isFalse();
    assertThatThrownBy(() -> session.steer(new Prompt("Check the diff", List.of(), "user-3"))).isInstanceOf(SessionException.class)
        .hasMessageContaining("did not confirm delivery");
    Prompt message = new Prompt("Update the summary", List.of(), "user-4");
    assertThat(session.steer(message)).isFalse();
    assertThat(session.supportsSteering()).isFalse();
    assertThat(session.steer(message)).isFalse();
    assertThat(fake.sent().stream().filter(m -> "turn/steer".equals(m.path("method").asString("")))).hasSize(3);
    assertThat(sink.turnEnds).isEmpty();
  }

  @Test
  void aFollowUpWaitsForATurnOfItsOwnOnlyAfterANarrowerMode() throws Exception {
    String steer = "{'expect':'turn/steer'},{'reply':'turn/steer','result':{'turnId':'tu-1'}}";
    fake.script(INIT, START, TURN, steer, steer, steer);
    session(new Settings(Mode.EDIT, "model-a", "high"), null).open();
    session.prompt(new Prompt("Go", List.of()));
    Prompt message = new Prompt("Review without editing", List.of(), "user-2");
    assertThat(session.modePending()).isFalse();
    assertThat(session.configure(new Settings(Mode.ASK, "model-a", "high"))).isTrue();
    assertThat(session.modePending()).isTrue();
    assertThat(session.steer(message)).isFalse();
    assertThat(fake.sent().stream().map(m -> m.path("method").asString(""))).doesNotContain("turn/steer");
    // A wider mode, another model and another effort start with the next turn: none of them holds a message back.
    for (Settings next : List.of(new Settings(Mode.BYPASS, "model-a", "high"),
        new Settings(Mode.EDIT, "model-b", "high"), new Settings(Mode.EDIT, "model-a", "low"))) {
      assertThat(session.configure(next)).isTrue();
      assertThat(session.steer(message)).isTrue();
    }
    // Another model or effort is no other mode: there is nothing to apply at once.
    assertThat(session.modePending()).isFalse();
  }

  @Test
  void anExplicitInterruptWhileTheTurnStartsIsSentOnceToThatTurn() throws Exception {
    fake.script(INIT, START, "{'expect':'turn/start'}",
        "{'send':{'id':'a1','method':'item/commandExecution/requestApproval','params':{'threadId':'th-1',"
            + "'turnId':'tu-1','itemId':'c1','command':'make build','cwd':'/w'}}}",
        "{'awaitResponse':'a1'}", "{'reply':'turn/start','result':{'turn':{'id':'tu-1','status':'inProgress'}}}",
        note("turn/started", "'turn':{'id':'tu-1','status':'inProgress'}"),
        "{'expect':'turn/interrupt'},{'reply':'turn/interrupt','result':{}}",
        note("turn/completed", "'turn':{'id':'tu-1','status':'interrupted'}"));
    sink.decide = ask -> {
      session.cancel();
      return PermissionDecision.allow("accept");
    };
    session(Mode.ASK).open();
    session.prompt(new Prompt("Build", List.of()));
    assertThat(sink.awaitTurnEnd(1).stopReason()).isEqualTo("cancelled");
    assertThat(fake.sent().stream().filter(m -> "turn/interrupt".equals(m.path("method").asString("")))
        .map(m -> m.at("/params/turnId").asString())).containsExactly("tu-1");
  }

  @Test
  void aNewTurnWithoutAnIdCannotSteerThePreviousTurn() throws Exception {
    fake.script(INIT, START, TURN, note("turn/completed", "'turn':{'id':'tu-1','status':'completed'}"),
        "{'expect':'turn/start'},{'reply':'turn/start','result':{'turn':{'status':'inProgress'}}}");
    session(Mode.EDIT).open();
    session.prompt(new Prompt("First", List.of()));
    sink.awaitTurnEnd(1);
    session.prompt(new Prompt("Next", List.of()));
    assertThat(session.steer(new Prompt("More context", List.of()))).isFalse();
    assertThat(fake.sent().stream().map(m -> m.path("method").asString(""))).doesNotContain("turn/steer");
  }

  @Test
  void exhaustionComesFromTheTurnErrorCodeAndNotItsMessage() throws Exception {
    fake.script(INIT, START, TURN,
        note("turn/completed", "'turn':{'id':'tu-1','status':'failed','error':{'message':'Try later.',"
            + "'codexErrorInfo':'usageLimitExceeded'}}"), TURN,
        note("turn/completed", "'turn':{'id':'tu-1','status':'failed','error':{'message':'Token limit exceeded',"
            + "'codexErrorInfo':'unauthorized'}}"));
    session(Mode.EDIT).open();
    session.prompt(new Prompt("First", List.of()));
    assertThat(sink.awaitTurnEnd(1).stopReason()).isEqualTo("usage_limit");
    session.prompt(new Prompt("Second", List.of()));
    assertThat(sink.awaitTurnEnd(2).stopReason()).isEqualTo("error");
  }

  @Test
  void accountUsageKeepsBothWindowsBeforeExhaustionAndOnlyKnownPlanNames() {
    var usage = CodexAppServerSession.accountUsage(GppJson.MAPPER.readTree("""
        {"planType":"pro","primary":{"usedPercent":0,"windowDurationMins":300,"resetsAt":1900000000},
          "secondary":{"usedPercent":71,"windowDurationMins":10080,"resetsAt":1900500000}}
        """), null);
    assertThat(usage.status()).isEqualTo(new RunItem.Limit(false, null));
    assertThat(usage.quota()).isEqualTo(new RunItem.Quota("Pro", List.of(
        new RunItem.Window("5-hour limit", 0, 1900000000L), new RunItem.Window("Weekly limit", 71, 1900500000L))));
    var invalid = CodexAppServerSession.accountUsage(GppJson.MAPPER.readTree("""
        {"planType":"private-name","primary":{"usedPercent":-1},"secondary":{"usedPercent":99.8,"resetsAt":-1}}
        """), null);
    assertThat(invalid.quota()).isEqualTo(new RunItem.Quota(null,
        List.of(new RunItem.Window("Secondary limit", 99.8, null))));
  }

  @Test
  void anExhaustedRateWindowReportsItsResetAndIgnoresOtherModelQuotas() {
    JsonNode limits = GppJson.MAPPER.readTree("""
        {"limitId":"special","normalModelSlug":"model-1","primary":{"usedPercent":99.8,"resetsAt":1800000000},
         "secondary":{"usedPercent":100,"resetsAt":1900000000}}
        """);
    assertThat(CodexAppServerSession.accountUsage(limits, "model-1").status())
        .isEqualTo(new RunItem.Limit(true, 1_900_000_000L));
    assertThat(CodexAppServerSession.accountUsage(limits, "other-model")).isNull();
    assertThat(CodexAppServerSession.accountUsage(GppJson.MAPPER.readTree("""
        {"primary":{"usedPercent":99.8}}
        """), null).status().reached()).isFalse();
    assertThat(CodexAppServerSession.accountUsage(GppJson.MAPPER.readTree("""
        {"rateLimitReachedType":"workspace_member_usage_limit_reached"}
        """), null).status()).isEqualTo(new RunItem.Limit(true, null));
  }

  @Test
  void editUsesSingleCommandApprovalsToIntegrateAndRecordALocalBase() throws Exception {
    String tree = fake.worktree().toString();
    String merge = "git -C " + tree + " merge --ff-only refs/heads/develop";
    String upstream = "git -C " + tree + " symbolic-ref refs/worktree/gaterook-base refs/heads/develop";
    fake.script(INIT, START, TURN, commandApproval("merge", merge, tree), "{'awaitResponse':'merge'}",
        commandApproval("upstream", upstream, tree), "{'awaitResponse':'upstream'}",
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    session(Mode.EDIT).open();
    session.prompt(new Prompt("Use develop as the base", List.of()));
    sink.awaitTurnEnd(1);
    assertThat(sink.asks).extracting(SessionSink.PermissionAsk::command).containsExactly(merge, upstream);
    assertThat(fake.answer("merge").at("/result/decision").asString()).isEqualTo("accept");
    assertThat(fake.answer("upstream").at("/result/decision").asString()).isEqualTo("accept");
    assertThat(fake.sent("turn/start").at("/params/approvalPolicy").asString()).isEqualTo("on-request");
    assertThat(fake.sent("turn/start").at("/params/sandboxPolicy/type").asString()).isEqualTo("workspaceWrite");
  }

  @Test
  void theReviewedTurnChecksItsTargetForEscalationEvenInBypass() throws Exception {
    String tree = fake.worktree().toString();
    String command = "git -C " + tree + " merge --ff-only task";
    fake.script(INIT, START, TURN, commandApproval("merge", command, tree), "{'awaitResponse':'merge'}",
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    session(Mode.BYPASS).open();
    session.prompt(new Prompt("Merge the reviewed work", List.of(), "trusted-action", true));
    sink.awaitTurnEnd(1);
    assertThat(sink.reviewedCommands).extracting(SessionSink.PermissionAsk::command).containsExactly(command);
    assertThat(fake.sent("turn/start").at("/params/approvalPolicy").asString()).isEqualTo("untrusted");
    assertThat(fake.sent("turn/start").at("/params/sandboxPolicy/type").asString()).isEqualTo("workspaceWrite");
  }

  private static String commandApproval(String id, String command, String cwd) {
    return "{'send':{'id':'" + id + "','method':'item/commandExecution/requestApproval','params':{'threadId':'th-1',"
        + "'turnId':'tu-1','itemId':'" + id + "','command':'" + command + "','cwd':'" + cwd + "'}}}";
  }

  @Test
  void approvalsGoToTheSinkAndTheirDecisionsGoBack() throws Exception {
    fake.script(INIT, START, TURN,
        note("item/started", "'turnId':'tu-1','item':{'type':'fileChange','id':'f1','status':'inProgress',"
            + "'changes':[{'path':'src/Pay.java','kind':{'type':'update'},'diff':'@@'}]}"),
        "{'send':{'id':'a1','method':'item/commandExecution/requestApproval','params':{'threadId':'th-1',"
            + "'turnId':'tu-1','itemId':'c1','startedAtMs':1,'command':'curl https://example.com',"
            + "'cwd':'/w','reason':'Needs the network'}}}", "{'awaitResponse':'a1'}",
        "{'send':{'id':'a2','method':'item/fileChange/requestApproval','params':{'threadId':'th-1',"
            + "'turnId':'tu-1','itemId':'f1','startedAtMs':1,'grantRoot':'/etc'}}}", "{'awaitResponse':'a2'}",
        "{'send':{'id':'a3','method':'item/permissions/requestApproval','params':{'threadId':'th-1',"
            + "'turnId':'tu-1','itemId':'x1','permissions':{'network':{'enabled':true}}}}}", "{'awaitResponse':'a3'}",
        "{'send':{'id':'a4','method':'item/tool/call','params':{}}}", "{'awaitResponse':'a4'}",
        "{'send':{'id':'missing-cwd','method':'item/commandExecution/requestApproval','params':{'threadId':'th-1',"
            + "'turnId':'tu-1','itemId':'c2','command':'git status'}}}", "{'awaitResponse':'missing-cwd'}",
        "{'send':{'id':'missing-command','method':'item/commandExecution/requestApproval','params':{'threadId':'th-1',"
            + "'turnId':'tu-1','itemId':'c3','cwd':'/w'}}}", "{'awaitResponse':'missing-command'}",
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    sink.decide = ask -> ask.kind() == ToolKind.EXECUTE ? PermissionDecision.allow("accept")
        : PermissionDecision.deny("decline", "Outside the worktree");
    session(Mode.ASK).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);

    SessionSink.PermissionAsk command = sink.asks.get(0);
    assertThat(command.itemId()).isEqualTo("c1");
    assertThat(command.command()).isEqualTo("curl https://example.com");
    assertThat(command.title()).isEqualTo("Needs the network");
    assertThat(command.options()).extracting(PermissionOption::id).containsExactly("accept", "acceptForSession",
        "decline", "cancel");
    assertThat(command.options()).extracting(PermissionOption::kind).containsExactly(
        PermissionOption.Kind.ALLOW_ONCE, PermissionOption.Kind.ALLOW_ALWAYS, PermissionOption.Kind.REJECT_ONCE,
        PermissionOption.Kind.REJECT_ONCE);
    SessionSink.PermissionAsk edit = sink.asks.get(1);
    assertThat(edit.kind()).isEqualTo(ToolKind.EDIT);
    assertThat(edit.paths()).containsExactly("src/Pay.java", "/etc");
    assertThat(fake.answer("a1").at("/result/decision").asString()).isEqualTo("accept");
    assertThat(fake.answer("a2").at("/result/decision").asString()).isEqualTo("decline");
    // A request to widen the sandbox gets nothing, and GateRook says so.
    assertThat(fake.answer("a3").at("/result/permissions").isEmpty()).isTrue();
    assertThat(sink.items(Notice.class)).anyMatch(n -> n.level() == Notice.Level.WARNING);
    assertThat(fake.answer("a4").at("/error/code").asInt()).isEqualTo(-32601);
    for (String id : List.of("missing-cwd", "missing-command")) {
      assertThat(fake.answer(id).at("/result/decision").asString()).isEqualTo("decline");
    }
    assertThat(sink.asks).hasSize(2);
  }

  @Test
  void mcpToolCallApprovalsGoToTheSinkAndOtherFormsAreDeclined() throws Exception {
    String approval = "'threadId':'th-1','turnId':'tu-1','serverName':'dev-db','mode':'form',"
        + "'message':'Allow the dev-db MCP server to run tool sql_execute?',"
        + "'requestedSchema':{'type':'object','properties':{}},'_meta':{'codex_approval_kind':'mcp_tool_call'";
    fake.script(INIT, START, TURN,
        "{'send':{'id':'e1','method':'mcpServer/elicitation/request','params':{" + approval
            + ",'persist':['session','always']}}}}", "{'awaitResponse':'e1'}",
        "{'send':{'id':'e2','method':'mcpServer/elicitation/request','params':{" + approval + "}}}}",
        "{'awaitResponse':'e2'}",
        "{'send':{'id':'e3','method':'mcpServer/elicitation/request','params':{'threadId':'th-1',"
            + "'serverName':'dev-db','mode':'form','message':'Your name?','requestedSchema':{'type':'object',"
            + "'properties':{'name':{'type':'string'}}}}}}", "{'awaitResponse':'e3'}",
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    sink.decide = ask -> ask.options().size() == 3 ? PermissionDecision.allow("acceptForSession")
        : PermissionDecision.deny("cancel", "Not now");
    session(Mode.EDIT).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);

    assertThat(sink.asks).hasSize(2);
    SessionSink.PermissionAsk tool = sink.asks.getFirst();
    assertThat(tool.kind()).isEqualTo(ToolKind.MCP);
    assertThat(tool.title()).contains("sql_execute");
    assertThat(tool.options()).extracting(PermissionOption::id).containsExactly("accept", "acceptForSession",
        "cancel");
    assertThat(sink.asks.get(1).options()).extracting(PermissionOption::id).containsExactly("accept", "cancel");
    assertThat(fake.answer("e1").at("/result/action").asString()).isEqualTo("accept");
    assertThat(fake.answer("e1").at("/result/_meta/persist").asString()).isEqualTo("session");
    assertThat(fake.answer("e2").at("/result/action").asString()).isEqualTo("cancel");
    // A form that asks the person for input isn't an approval: it is declined, and GateRook says so.
    assertThat(fake.answer("e3").at("/result/action").asString()).isEqualTo("decline");
    assertThat(sink.notices()).contains("declined");
  }

  @Test
  void asyncQuestionsKeepTheirChoicesOnTheCompletedMessageAndDoNotBlockTheTurn() throws Exception {
    String question = "'questions':[{'title':'Choose a base','options':['develop','main']},"
        + "{'title':'Explain " + TOKEN + "'}]";
    String async = "'type':'agentMessage','delivery':'async','phase':'final_answer'," + question;
    fake.script(INIT, START, TURN, note("turn/started", "'turn':{'id':'tu-1'}"),
        note("item/agentMessage/delta", "'turnId':'tu-1','itemId':'a1','delta':'Choose a base'"),
        note("item/completed", "'turnId':'tu-1','item':{'id':'a1','text':'Choose a base'," + async + "}"),
        note("item/completed", "'turnId':'old','item':{'id':'stale'," + async + "}"),
        child("item/completed", "'turnId':'other','item':{'id':'foreign'," + async + "}"),
        note("item/completed", "'turnId':'tu-1','item':{'type':'agentMessage','id':'a2','text':'Checking.',"
            + question + "}"),
        note("item/completed", "'turnId':'tu-1','item':{'type':'agentMessage','id':'a3','text':'Malformed',"
            + "'delivery':'async','questions':[{'title':'Base?','options':[{}]}]}"),
        note("item/completed", "'turnId':'tu-1','item':{'type':'agentMessage','id':'a4','text':'Long list',"
            + "'delivery':'async','questions':[{'title':'Base?','options':['" + "a".repeat(10_000) + "']}]}"),
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    session(Mode.EDIT).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);

    assertThat(sink.text(AgentText.class)).isEqualTo("Choose a baseChecking.MalformedLong list");
    assertThat(sink.items(AgentText.class)).filteredOn(AgentText::done).extracting(AgentText::itemId)
        .containsExactly("a1", "a2", "a3", "a4");
    assertThat(sink.items(AgentText.class)).filteredOn(t -> !t.questions().isEmpty()).singleElement()
        .satisfies(item -> {
          assertThat(item.itemId()).isEqualTo("a1");
          assertThat(item.delta()).isEmpty();
          assertThat(item.questions()).hasSize(2);
          assertThat(item.questions().getFirst()).isEqualTo(
              new RunItem.AsyncQuestion("Choose a base", List.of("develop", "main")));
          assertThat(item.questions().get(1).title()).startsWith("Explain ").doesNotContain(TOKEN);
          assertThat(item.questions().get(1).options()).isEmpty();
        });
    assertThat(sink.questions).isEmpty();
  }

  @Test
  void nativeQuestionsShowChoicesAndFreeTextAndReturnAnswersUnderTheirProviderIds() throws Exception {
    fake.script(INIT, START, TURN, note("turn/started", "'turn':{'id':'tu-1'}"),
        input("q1", "th-1", "tu-1", "{'id':'base','header':'Branch','question':'Choose a base',"
            + "'isOther':false,'options':[{'label':'develop','description':'Current development'},"
            + "{'label':'main','description':'Released'}]},"
            + "{'id':'reason','header':'Reason','question':'Why?','options':null}"), "{'awaitResponse':'q1'}",
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    sink.answer = q -> q.choices().isEmpty() ? "First line\nSecond line" : "develop";
    session(Mode.EDIT).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);
    assertThat(sink.questions).hasSize(2);
    var first = sink.questions.getFirst();
    assertThat(first.header()).isEqualTo("Branch");
    assertThat(first.choices()).containsExactly("develop", "main");
    assertThat(first.descriptions()).containsExactly("Current development", "Released");
    assertThat(first.allowOther()).isFalse();
    assertThat(first.multiple()).isFalse();
    assertThat(first.position()).isEqualTo(1);
    assertThat(first.count()).isEqualTo(2);
    assertThat(sink.questions.get(1).allowOther()).isNull();
    assertThat(sink.questions.get(1).position()).isEqualTo(2);
    assertThat(fake.answer("q1").at("/result/answers/base/answers/0").asString()).isEqualTo("develop");
    assertThat(fake.answer("q1").at("/result/answers/reason/answers/0").asString()).isEqualTo("First line\nSecond line");
    assertThat(sink.asks).isEmpty();
  }

  @Test
  void refusesForeignStaleSecretAndDuplicateIdQuestionsBeforeShowingAnyChoice() throws Exception {
    String q = "{'id':'base','header':'Branch','question':'Choose','isOther':true,'options':[]}";
    fake.script(INIT, START, TURN, note("turn/started", "'turn':{'id':'tu-1'}"),
        input("foreign", "another-thread", "tu-1", q), "{'awaitResponse':'foreign'}",
        input("stale", "th-1", "earlier-turn", q), "{'awaitResponse':'stale'}",
        input("duplicate", "th-1", "tu-1", q + "," + q), "{'awaitResponse':'duplicate'}",
        input("secret", "th-1", "tu-1", q + ",{'id':'secret','header':'Key','question':'Enter key','isSecret':true}"),
        "{'awaitResponse':'secret'}", note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    session(Mode.EDIT).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);
    for (String id : List.of("foreign", "stale", "duplicate", "secret")) {
      assertThat(fake.answer(id).at("/error/code").asInt()).as(id).isEqualTo(-32602);
    }
    assertThat(sink.questions).isEmpty();
  }

  @Test
  void resolvingANativeQuestionWithdrawsItWithoutSubmittingAnAnswer() throws Exception {
    String q = "{'id':'base','header':'Branch','question':'Choose','isOther':true,"
        + "'options':[{'label':'develop','description':'Development'}]}";
    fake.script(INIT, START, TURN, note("turn/started", "'turn':{'id':'tu-1'}"),
        input("open", "th-1", "tu-1", q), "{'expect':'test/question-visible'}",
        note("serverRequest/resolved", "'requestId':'open'"), "{'awaitResponse':'open'}",
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    sink.answer = question -> {
      try {
        session.notifyAgent("test/question-visible", null);
        new CountDownLatch(1).await();
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
      return null;
    };
    session(Mode.EDIT).open();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(1);
    assertThat(sink.questions.getFirst().allowOther()).isTrue();
    assertThat(fake.answer("open").at("/result/answers").isEmpty()).isTrue();
  }

  private static String input(String id, String thread, String turn, String questions) {
    return "{'send':{'id':'" + id + "','method':'item/tool/requestUserInput','params':{'threadId':'" + thread
        + "','turnId':'" + turn + "','itemId':'item-" + id + "','isBlocking':false,'questions':[" + questions + "]}}}";
  }

  @Test
  void stoppingTheRunAnswersAWaitingApprovalCancelAndInterruptsTheTurn() throws Exception {
    fake.script(INIT, START, TURN,
        "{'send':{'id':'a1','method':'item/commandExecution/requestApproval','params':{'threadId':'th-1',"
            + "'turnId':'tu-1','itemId':'c1','startedAtMs':1,'command':'make deploy','cwd':'/w'}}}",
        "{'awaitResponse':'a1'}", "{'expect':'turn/interrupt'}", "{'reply':'turn/interrupt','result':{}}",
        note("turn/completed", "'turn':{'id':'tu-1','status':'interrupted','items':[]}"));
    CountDownLatch never = new CountDownLatch(1);
    sink.decide = ask -> {
      try {
        never.await();
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
      return PermissionDecision.allow("accept");
    };
    session(Mode.ASK).open();
    session.prompt(new Prompt("Deploy", List.of()));
    until("the approval", () -> !sink.asks.isEmpty());

    session.cancel();
    SessionSink.TurnEnd end = sink.awaitTurnEnd(1);

    assertThat(fake.answer("a1").at("/result/decision").asString()).isEqualTo("cancel");
    JsonNode interrupt = fake.sent("turn/interrupt").get("params");
    assertThat(interrupt.get("threadId").asString()).isEqualTo("th-1");
    assertThat(interrupt.get("turnId").asString()).isEqualTo("tu-1");
    assertThat(end.stopReason()).isEqualTo("cancelled");
  }

  @Test
  void parentActivityReportsParallelSubagentsWithoutSpawnCallsOrChildThreads() throws Exception {
    fake.script(INIT, START, TURN,
        activity("a1", "child-a", "core", "started"),
        activity("b1", "child-b", "ui", "started"),
        activity("c1", "child-c", "links", "started"),
        // A report is enough to show progress. It does not authorize requests from another thread.
        "{'send':{'id':'foreign','method':'item/commandExecution/requestApproval','params':{'threadId':'child-a',"
            + "'turnId':'tu-7','itemId':'c7','command':'make'}}}", "{'awaitResponse':'foreign'}",
        child("item/completed", "'item':{'type':'subAgentActivity','id':'x','agentThreadId':'unrelated',"
            + "'agentPath':'unrelated','kind':'started'}"),
        "{'send':{'method':'item/completed','params':{'item':{'type':'subAgentActivity','id':'z',"
            + "'agentThreadId':'unscoped','agentPath':'unscoped','kind':'started'}}}}",
        activity("c2", "child-c", "links", "completed"),
        activity("b2", "child-b", "ui", "interrupted"),
        activity("a2", "child-a", "core", "interacted"),
        activity("a3", "child-a", "core", "completed"),
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    session(Mode.ASK).open();
    session.prompt(new Prompt("Review the changes", List.of()));
    sink.awaitTurnEnd(1);

    List<ToolCall> calls = sink.items(ToolCall.class);
    assertThat(calls).extracting(ToolCall::kind).containsOnly(ToolKind.AGENT);
    assertThat(calls).extracting(ToolCall::itemId).containsExactly("subagent-child-a", "subagent-child-b",
        "subagent-child-c", "subagent-child-c", "subagent-child-b", "subagent-child-a");
    assertThat(calls).extracting(ToolCall::title).containsExactly("/root/core", "/root/ui", "/root/links",
        "/root/links", "/root/ui", "/root/core");
    assertThat(calls).extracting(ToolCall::status).containsExactly(ToolStatus.IN_PROGRESS, ToolStatus.IN_PROGRESS,
        ToolStatus.IN_PROGRESS, ToolStatus.COMPLETED, ToolStatus.STOPPED, ToolStatus.COMPLETED);
    assertThat(fake.answer("foreign").at("/error/code").asInt()).isEqualTo(-32602);
    assertThat(sink.asks).isEmpty();
    assertThatThrownBy(() -> session.stopSubagent("subagent-child-a"::equals)).isInstanceOf(SessionException.class);
  }

  @Test
  void anActivityBeforeTheSpawnAnswerKeepsOneRowForTheChildAndItsTools() throws Exception {
    String spawn = "'type':'collabAgentToolCall','id':'s1','tool':'spawnAgent','senderThreadId':'th-1',"
        + "'prompt':'Check the UI'";
    fake.script(INIT, START, TURN,
        note("item/started", "'item':{" + spawn + ",'status':'inProgress','receiverThreadIds':[],'agentsStates':{}}"),
        activity("one", "th-2", "ui", "started"),
        note("item/completed", "'item':{" + spawn + ",'status':'completed','receiverThreadIds':['th-2'],"
            + "'agentsStates':{}}"),
        child("turn/started", "'turn':{'id':'tu-child','status':'inProgress','items':[]}"),
        child("item/completed", "'item':{'type':'commandExecution','id':'c1','command':'ls','status':'completed'}"),
        child("turn/completed", "'turn':{'id':'tu-child','status':'failed','error':{'message':'Failed'}}"),
        activity("two", "th-2", "ui", "completed"),
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    session(Mode.ASK).open();
    session.prompt(new Prompt("Review the UI", List.of()));
    sink.awaitTurnEnd(1);

    List<ToolCall> calls = sink.items(ToolCall.class);
    assertThat(calls).extracting(ToolCall::itemId).containsOnly("subagent-th-2", "c1");
    assertThat(calls).filteredOn(c -> "c1".equals(c.itemId())).singleElement()
        .satisfies(c -> assertThat(c.parent()).isEqualTo("subagent-th-2"));
    assertThat(calls.getLast().status()).isEqualTo(ToolStatus.FAILED);
  }

  private static String activity(String id, String thread, String name, String kind) {
    return note("item/completed", "'turnId':'tu-1','item':{'type':'subAgentActivity','id':'" + id
        + "','agentThreadId':'" + thread + "','agentPath':'/root/" + name + "','kind':'" + kind + "'}");
  }

  @Test
  void aSubagentsThreadShowsUnderItsSpawnAsksLikeTheAgentAndStopsAlone() throws Exception {
    String spawn = "'type':'collabAgentToolCall','id':'s1','tool':'spawnAgent','senderThreadId':'th-1',"
        + "'prompt':'Find the tests\\nin src','model':null,'reasoningEffort':null";
    fake.script(INIT, START, TURN,
        note("item/started", "'turnId':'tu-1','item':{" + spawn + ",'status':'inProgress','receiverThreadIds':[],"
            + "'agentsStates':{}}"),
        "{'send':{'method':'thread/started','params':{'thread':{'id':'th-2','model':'gpt-6.2-sol',"
            + "'parentThreadId':'th-1'}}}}",
        "{'send':{'method':'thread/started','params':{'thread':{'id':'th-7','parentThreadId':'th-6'}}}}",
        child("turn/started", "'turn':{'id':'tu-9','status':'inProgress','items':[]}"),
        child("thread/tokenUsage/updated", "'turnId':'tu-9','tokenUsage':{'last':{'inputTokens':60,'outputTokens':10,"
            + "'cachedInputTokens':25},'total':{'totalTokens':18760}}"),
        note("item/completed", "'turnId':'tu-1','item':{" + spawn + ",'status':'completed',"
            + "'receiverThreadIds':['th-2'],'agentsStates':{'th-2':{'status':'running','message':null}}}"),
        activity("one", "th-2", "tests", "started"),
        child("item/started", "'turnId':'tu-9','item':{'type':'commandExecution','id':'c9','command':'rg retry',"
            + "'cwd':'/w','status':'inProgress','commandActions':[]}"),
        child("item/completed", "'turnId':'tu-9','item':{'type':'agentMessage','id':'m9','text':'Its own words'}"),
        "{'send':{'id':'a9','method':'item/commandExecution/requestApproval','params':{'threadId':'th-2',"
            + "'turnId':'tu-9','itemId':'c9','startedAtMs':1,'command':'rg retry','cwd':'/w'}}}", "{'awaitResponse':'a9'}",
        "{'send':{'id':'a8','method':'item/commandExecution/requestApproval','params':{'threadId':'th-7',"
            + "'turnId':'tu-7','itemId':'c7','startedAtMs':1,'command':'rm -rf /'}}}", "{'awaitResponse':'a8'}",
        "{'expect':'turn/interrupt'}", "{'reply':'turn/interrupt','result':{}}",
        child("turn/completed", "'turn':{'id':'tu-9','status':'interrupted','items':[]}"),
        note("item/completed", "'turnId':'tu-1','item':{'type':'collabAgentToolCall','id':'w1','tool':'wait',"
            + "'senderThreadId':'th-1','receiverThreadIds':['th-2'],'status':'completed',"
            + "'agentsStates':{'th-2':{'status':'interrupted','message':null}}}"),
        note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"));
    sink.decide = ask -> PermissionDecision.allow("accept");
    session(Mode.ASK).open();
    assertThat(session.stopsSubagents()).isTrue();
    session.prompt(new Prompt("Go", List.of()));
    until("the subagent's approval", () -> !sink.asks.isEmpty());

    session.stopSubagent("s1"::equals);
    sink.awaitTurnEnd(1);

    assertThat(sink.samples).extracting(FakeAgents.Sink.Reading::usage)
        .containsExactly(new RunItem.ModelUsage("gpt-6.2-sol", 60L, 25L, null, 10L, null));
    JsonNode interrupt = fake.sent("turn/interrupt").get("params");
    assertThat(interrupt.get("threadId").asString()).isEqualTo("th-2");
    assertThat(interrupt.get("turnId").asString()).isEqualTo("tu-9");
    List<RunItem.ToolCall> calls = sink.items(RunItem.ToolCall.class);
    assertThat(calls).extracting(RunItem::itemId).doesNotContain("subagent-th-2");
    assertThat(calls.getFirst()).satisfies(c -> {
      assertThat(c.itemId()).isEqualTo("s1");
      assertThat(c.kind()).isEqualTo(ToolKind.AGENT);
      assertThat(c.title()).isEqualTo("Find the tests");
      assertThat(c.status()).isEqualTo(ToolStatus.IN_PROGRESS);
    });
    assertThat(calls).filteredOn(c -> "s1".equals(c.itemId())).last()
        .satisfies(c -> assertThat(c.status()).isEqualTo(ToolStatus.STOPPED));
    assertThat(calls).filteredOn(c -> "c9".equals(c.itemId())).first().satisfies(c -> {
      assertThat(c.parent()).isEqualTo("s1");
      assertThat(c.kind()).isEqualTo(ToolKind.EXECUTE);
    });
    assertThat(calls).filteredOn(c -> "w1".equals(c.itemId())).singleElement()
        .satisfies(c -> assertThat(c.title()).isEqualTo("Wait for subagents"));
    // The subagent's own words stay out of the conversation; its approval came to GateRook like the agent's.
    assertThat(sink.items).noneMatch(i -> i.toString().contains("Its own words"));
    assertThat(sink.asks).singleElement().satisfies(a -> assertThat(a.itemId()).isEqualTo("c9"));
    assertThat(fake.answer("a9").at("/result/decision").asString()).isEqualTo("accept");
    // A thread this run didn't start gets nothing.
    assertThat(fake.answer("a8").at("/error/code").asInt()).isEqualTo(-32602);
    assertThatThrownBy(() -> session.stopSubagent("s1"::equals)).isInstanceOf(SessionException.class);
  }

  @Test
  void modesMapToSandboxAndApprovalPolicies() throws Exception {
    fake.script(INIT, START, TURN, note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}"),
        "{'expect':'turn/start'},{'reply':'turn/start','result':{'turn':{'id':'tu-2','status':'inProgress',"
            + "'items':[]}}}", note("turn/completed", "'turn':{'id':'tu-2','status':'completed','items':[]}"),
        "{'expect':'turn/start'},{'reply':'turn/start','result':{'turn':{'id':'tu-3','status':'inProgress',"
            + "'items':[]}}}", note("turn/completed", "'turn':{'id':'tu-3','status':'completed','items':[]}"));
    session(Mode.EDIT).open();

    JsonNode start = fake.sent("thread/start").get("params");
    assertThat(start.get("approvalPolicy").asString()).isEqualTo("on-request");
    assertThat(start.get("sandbox").asString()).isEqualTo("workspace-write");
    session.prompt(new Prompt("Plan it", List.of()));
    sink.awaitTurnEnd(1);
    assertThat(session.configure(new Settings(Mode.ASK, "gpt-5.5-mini", "low"))).isTrue();
    session.prompt(new Prompt("Ask me", List.of()));
    sink.awaitTurnEnd(2);
    assertThat(session.configure(new Settings(Mode.BYPASS, null, null))).isTrue();
    session.prompt(new Prompt("Go", List.of()));
    sink.awaitTurnEnd(3);

    List<JsonNode> turns = fake.sent().stream().filter(m -> "turn/start".equals(m.path("method").asString("")))
        .map(m -> m.get("params")).toList();
    assertThat(turns.get(0).at("/sandboxPolicy/type").asString()).isEqualTo("workspaceWrite");
    assertThat(turns.get(0).get("approvalPolicy").asString()).isEqualTo("on-request");
    assertThat(turns.get(1).at("/sandboxPolicy/type").asString()).isEqualTo("workspaceWrite");
    assertThat(turns.get(1).get("approvalPolicy").asString()).isEqualTo("untrusted");
    assertThat(turns.get(1).get("model").asString()).isEqualTo("gpt-5.5-mini");
    assertThat(turns.get(1).get("effort").asString()).isEqualTo("low");
    assertThat(turns.get(2).at("/sandboxPolicy/type").asString()).isEqualTo("dangerFullAccess");
    assertThat(turns.get(2).get("approvalPolicy").asString()).isEqualTo("never");
    assertThat(turns.get(2).get("approvalsReviewer").asString()).isEqualTo("user");
  }

  @Test
  void resumingAThreadAndFallingBackToANewOne() throws Exception {
    fake.script(INIT, "{'expect':'thread/resume'},{'reply':'thread/resume','result':{'thread':{'id':'th-old'}}}");

    assertThat(session(new Settings(Mode.EDIT, null, null), "th-old").open()).isEqualTo("th-old");
    JsonNode resume = fake.sent("thread/resume").get("params");
    assertThat(resume.get("threadId").asString()).isEqualTo("th-old");
    assertThat(resume.get("approvalsReviewer").asString()).isEqualTo("user");
    assertThat(resume.at("/config").get("mcp_servers.dev-db")).isNotNull();
    session.close();
    sink.awaitExit();

    FakeAgents second = new FakeAgents(dir.resolve("second"));
    second.script(INIT, "{'expect':'thread/resume'},{'reply':'thread/resume','error':{'code':-32600,"
        + "'message':'no rollout found for thread id th-gone'}}", START);
    FakeAgents.Sink other = new FakeAgents.Sink();
    session = new CodexAppServerSession(second.spec("codex", Mode.EDIT, "th-gone"), other, second.launcher());

    assertThat(session.open()).isEqualTo("th-1");
    assertThat(other.awaitItem(Notice.class, n -> n.text().contains("new conversation")).level())
        .isEqualTo(Notice.Level.WARNING);
    session.close();
    other.awaitExit();
  }

  @Test
  void aResumeBringsInTheFinishedTurnsTakenInAnotherAppAndNotTheRunsOwn() throws Exception {
    sink.known.addAll(List.of("a-ours", "user-mx-1"));
    fake.script(INIT, "{'expect':'thread/resume'},{'reply':'thread/resume','result':{'thread':{'id':'th-old',"
        + "'turns':["
        // The run's own turn, known by its answer.
        + "{'id':'t1','status':'interrupted','items':[{'type':'userMessage','id':'u1','content':[{'type':'text',"
        + "'text':'You are working on GR-1'}]},{'type':'agentMessage','id':'a-ours','text':'I will check.'}]},"
        // A turn taken in Cursor.
        + "{'id':'t2','status':'completed','items':[{'type':'userMessage','id':'u-ide','clientId':'d853ec4b',"
        + "'content':[{'type':'text','text':'Which tools do you have?'},{'type':'localImage','path':'/tmp/x.png'}]},"
        + "{'type':'mcpToolCall','id':'m-ide','server':'gaterook-default','tool':'find_tools','status':'completed',"
        + "'arguments':{},'result':{'content':[{'type':'text','text':'2 tools'}]}},"
        + "{'type':'agentMessage','id':'a-ide','text':'Jira through GateRook.'}]},"
        // The run's own turn, stopped before Codex said anything: its message carries the run's item id.
        + "{'id':'t3','status':'interrupted','items':[{'type':'userMessage','id':'u3','clientId':'user-mx-1',"
        + "'content':[{'type':'text','text':'Go on'}]}]},"
        // Still running there: a later resume brings it in whole.
        + "{'id':'t4','status':'inProgress','items':[{'type':'userMessage','id':'u-now','content':[{'type':'text',"
        + "'text':'And now?'}]}]}]}}}");

    assertThat(session(new Settings(Mode.EDIT, null, null), "th-old").open()).isEqualTo("th-old");

    until("the turn taken in Cursor", () -> !sink.items(AgentText.class).isEmpty());
    assertThat(sink.items.getFirst()).isInstanceOfSatisfying(Notice.class,
        n -> assertThat(n.text()).contains("went on in another app"));
    assertThat(sink.items).extracting(RunItem::itemId).containsSubsequence("u-ide", "m-ide", "a-ide")
        .doesNotContain("u1", "a-ours", "u3", "u-now");
    assertThat(sink.items(RunItem.UserText.class)).containsExactly(new RunItem.UserText("u-ide",
        "Which tools do you have?"));
    assertThat(sink.items(ToolCall.class)).singleElement().satisfies(t -> {
      assertThat(t.title()).isEqualTo("gaterook-default: find_tools");
      assertThat(t.status()).isEqualTo(ToolStatus.COMPLETED);
      assertThat(t.output()).isEqualTo("2 tools");
    });
    assertThat(sink.items(AgentText.class)).containsExactly(new AgentText("a-ide", "Jira through GateRook.", true));
    assertThat(sink.items(Notice.class)).hasSize(1);
  }

  @Test
  void aThreadAnotherAppHasOpenIsShownButNeverLeftForANewOne() throws Exception {
    fake.script(INIT, "{'expect':'thread/resume'},{'reply':'thread/resume','error':{'code':-32600,"
        + "'message':'thread th-old already has an active writer'}}",
        "{'expect':'thread/read'},{'reply':'thread/read','result':{'thread':{'id':'th-old','turns':[{'id':'t2',"
            + "'status':'completed','items':[{'type':'userMessage','id':'u-ide','content':[{'type':'text','text':"
            + "'Which tools do you have?'}]},{'type':'agentMessage','id':'a-ide','text':'Jira through GateRook.'}]}]}}}");

    assertThatThrownBy(() -> session(new Settings(Mode.EDIT, null, null), "th-old").open())
        .isInstanceOf(SessionException.class).hasMessageContaining("open in another app");

    JsonNode read = fake.sent("thread/read").get("params");
    assertThat(read.get("threadId").asString()).isEqualTo("th-old");
    assertThat(read.get("includeTurns").asBoolean()).isTrue();
    assertThat(fake.sent()).noneMatch(m -> "thread/start".equals(m.path("method").asString("")));
    // What was said there reached the run before the refusal did.
    assertThat(sink.items(RunItem.UserText.class)).containsExactly(new RunItem.UserText("u-ide",
        "Which tools do you have?"));
    assertThat(sink.items(AgentText.class)).containsExactly(new AgentText("a-ide", "Jira through GateRook.", true));
    assertThat(sink.notices()).doesNotContain("new conversation");
  }

  @Test
  void aStoppedRunReadsTheTurnsTakenInAnotherAppWithoutOpeningTheThreadAndEnds() throws Exception {
    sink.known.add("a-ours");
    fake.script(INIT, "{'expect':'thread/read'},{'reply':'thread/read','result':{'thread':{'id':'th-old','turns':["
        + "{'id':'t1','status':'completed','items':[{'type':'agentMessage','id':'a-ours','text':'I will check.'}]},"
        + "{'id':'t2','status':'completed','items':[{'type':'userMessage','id':'u-ide','content':[{'type':'text',"
        + "'text':'Which tools do you have?'}]},{'type':'agentMessage','id':'a-ide','text':'Jira through GateRook.'}]}"
        + "]}}}");

    session(new Settings(Mode.EDIT, null, null), "th-old").catchUp();

    JsonNode read = fake.sent("thread/read").get("params");
    assertThat(read.get("threadId").asString()).isEqualTo("th-old");
    assertThat(read.get("includeTurns").asBoolean()).isTrue();
    assertThat(fake.sent()).extracting(m -> m.path("method").asString("")).doesNotContain("thread/resume",
        "thread/start", "turn/start");
    assertThat(sink.items).extracting(RunItem::itemId).containsSubsequence("u-ide", "a-ide").doesNotContain("a-ours");
    assertThat(sink.notices()).contains("went on in another app");
    // The program ends once it has read: the other app keeps the conversation.
    sink.awaitExit();
    assertThat(session.alive()).isFalse();
  }

  @Test
  void readingAKnownTurnRecoversItsMissingFinishedSubagentsOnlyOnce() throws Exception {
    sink.known.addAll(List.of("user-first", "legacy-spawn"));
    fake.script(INIT, """
        {'expect':'thread/read'},{'reply':'thread/read','result':{'thread':{'id':'th-old','turns':[
          {'status':'completed','items':[
            {'type':'userMessage','id':'u1','clientId':'user-first','content':[{'type':'text','text':'Review'}]},
            {'type':'subAgentActivity','id':'a1','kind':'started','agentThreadId':'one','agentPath':'/root/core'},
            {'type':'subAgentActivity','id':'a2','kind':'started','agentThreadId':'two','agentPath':'/root/ui'},
            {'type':'subAgentActivity','id':'a3','kind':'started','agentThreadId':'three','agentPath':'/root/tests'},
            {'type':'subAgentActivity','id':'a4','kind':'completed','agentThreadId':'three','agentPath':'/root/tests'},
            {'type':'subAgentActivity','id':'a5','kind':'completed','agentThreadId':'two','agentPath':'/root/ui'},
            {'type':'subAgentActivity','id':'a6','kind':'interacted','agentThreadId':'one','agentPath':'/root/core'},
            {'type':'subAgentActivity','id':'a7','kind':'completed','agentThreadId':'one','agentPath':'/root/core'},
            {'type':'collabAgentToolCall','id':'legacy-spawn','tool':'spawnAgent','receiverThreadIds':['other']},
            {'type':'subAgentActivity','id':'a8','kind':'completed','agentThreadId':'other','agentPath':'/root/other'},
            {'type':'subAgentActivity','id':'a9','kind':'started','agentThreadId':'pending','agentPath':'/root/new'}
          ]},
          {'status':'inProgress','items':[
            {'type':'subAgentActivity','id':'b1','kind':'completed','agentThreadId':'pending','agentPath':'/root/new'}
          ]}
        ]}}}
        """);

    session(new Settings(Mode.EDIT, null, null), "th-old").catchUp();
    sink.awaitExit();

    List<ToolCall> agents = sink.items(ToolCall.class);
    assertThat(agents).extracting(ToolCall::title).containsExactly("/root/core", "/root/ui", "/root/tests");
    assertThat(agents).allSatisfy(agent -> {
      assertThat(agent.kind()).isEqualTo(ToolKind.AGENT);
      assertThat(agent.status()).isEqualTo(ToolStatus.COMPLETED);
      sink.known.add(agent.itemId());
    });
    assertThat(sink.items).hasSize(3);

    session(new Settings(Mode.EDIT, null, null), "th-old").catchUp();
    assertThat(sink.items).hasSize(3);
  }

  @Test
  void aTurnCarriesItsMessagesItemSoThatAResumeKnowsItAsTheRuns() throws Exception {
    String done = note("turn/completed", "'turn':{'id':'tu-1','status':'completed','items':[]}");
    fake.script(INIT, START, TURN, done, TURN, done);
    session(Mode.EDIT).open();

    session.prompt(new Prompt("Go", List.of(), "user-mx-1"));
    sink.awaitTurnEnd(1);
    session.prompt(new Prompt("Again", List.of()));
    sink.awaitTurnEnd(2);

    List<JsonNode> turns = fake.sent().stream().filter(m -> "turn/start".equals(m.path("method").asString("")))
        .map(m -> m.get("params")).toList();
    assertThat(turns.get(0).get("clientUserMessageId").asString()).isEqualTo("user-mx-1");
    assertThat(turns.get(1).has("clientUserMessageId")).isFalse();
  }

  @Test
  void aFailedTurnEndsWithItsErrorAndAnErrorNotificationBecomesANotice() throws Exception {
    fake.script(INIT, START, TURN,
        note("error", "'turnId':'tu-1','willRetry':true,'error':{'message':'Reconnecting 1/5'}"),
        note("turn/completed", "'turn':{'id':'tu-1','status':'failed','items':[],'error':{'message':"
            + "'You have hit your usage limit'}}"));
    session(Mode.EDIT).open();
    session.prompt(new Prompt("Go", List.of()));

    SessionSink.TurnEnd end = sink.awaitTurnEnd(1);

    assertThat(end.stopReason()).isEqualTo("error");
    assertThat(end.error()).isEqualTo("You have hit your usage limit");
    assertThat(sink.items(Notice.class)).anyMatch(n -> n.text().contains("Reconnecting"));
  }

  @Test
  void tokensNeverReachTheSink() throws Exception {
    fake.script(INIT, START, TURN,
        note("item/agentMessage/delta", "'turnId':'tu-1','itemId':'a1','delta':'header " + TOKEN + "'"),
        "{'send':{'id':'a1','method':'item/commandExecution/requestApproval','params':{'threadId':'th-1',"
            + "'turnId':'tu-1','itemId':'c1','startedAtMs':1,'command':'curl -H \\'Authorization: Bearer " + TOKEN
            + "\\' http://127.0.0.1/mcp','cwd':'/w','reason':'Check " + TOKEN + "'}}}", "{'awaitResponse':'a1'}",
        note("error", "'turnId':'tu-1','willRetry':true,'error':{'message':'MCP refused " + TOKEN + "'}"),
        note("turn/completed", "'turn':{'id':'tu-1','status':'failed','items':[],'error':{'message':"
            + "'Unauthorized " + TOKEN + "'}}"));
    session(Mode.ASK).open();
    session.prompt(new Prompt("Go", List.of()));

    SessionSink.TurnEnd end = sink.awaitTurnEnd(1);

    assertThat(end.error()).startsWith("Unauthorized");
    assertThat(sink.asks.getFirst().command()).startsWith("curl -H");
    assertThat(fake.answer("a1").at("/result/decision").asString()).isEqualTo("accept");
    sink.noTokenAnywhere();
  }

  @Test
  void theProgramDyingMidTurnEndsTheTurnAndHandsOverItsErrorOutput() throws Exception {
    fake.script(INIT, START, TURN, "{'stderr':'thread panicked at codex-core'}", "{'exit':101}");
    session(Mode.EDIT).open();
    session.prompt(new Prompt("Go", List.of()));

    SessionSink.TurnEnd end = sink.awaitTurnEnd(1);
    sink.awaitExit();

    assertThat(end.stopReason()).isEqualTo("error");
    assertThat(sink.exitCode).isEqualTo(101);
    assertThat(sink.lastLines).contains("thread panicked at codex-core");
    assertThat(sink.order).containsSubsequence("turnEnded", "exited");
    assertThatThrownBy(() -> session.prompt(new Prompt("Again", List.of()))).isInstanceOf(SessionException.class);
    sink.noTokenAnywhere();
  }

  /** A notification of the subagent's thread {@code th-2}. */
  private static String child(String method, String params) {
    return "{'send':{'method':'" + method + "','params':{'threadId':'th-2'," + params + "}}}";
  }

  private static String note(String method, String params) {
    return "{'send':{'method':'" + method + "','params':{'threadId':'th-1'," + params + "}}}";
  }
}
