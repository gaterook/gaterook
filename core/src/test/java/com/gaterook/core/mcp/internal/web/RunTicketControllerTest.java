package com.gaterook.core.mcp.internal.web;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.RepositoryWorkflow;
import com.gaterook.core.development.RunConversation;
import com.gaterook.core.development.RunService;
import com.gaterook.core.development.RunTickets;
import com.gaterook.core.development.TaskSkills;
import com.gaterook.core.development.WorkflowNote;
import com.gaterook.core.mcp.internal.Era;
import com.gaterook.core.mcp.internal.EraResolver;
import com.gaterook.core.mcp.internal.JsonRpc;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.SchemaValidator;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.stream.IntStream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.ResponseEntity;
import org.springframework.mock.web.MockHttpServletRequest;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class RunTicketControllerTest {
  private final JsonMapper json = JsonMapper.builder().build();
  private final RunTickets tickets = mock(RunTickets.class);
  private final RunTickets.Access access = mock(RunTickets.Access.class);
  private final RunService runs = mock(RunService.class);
  private final RunTicketController controller = new RunTicketController(tickets, runs,
      new RequestBudget(64 * 1024, Clock.systemUTC()), json, new SchemaValidator(), false);

  @BeforeEach
  void active() {
    when(tickets.authenticate("active")).thenReturn(Optional.of(access));
    when(access.runId()).thenReturn("run-1");
  }

  @Test
  void bearerAuthenticationComesBeforeReadingTheBodyAndBodiesAreBounded() throws Exception {
    MockHttpServletRequest request = http(rpc("tools/list"));
    request.setContent(new byte[McpPostBody.MAX_BODY + 1]);
    request.removeHeader("Authorization");
    request.setParameter("access_token", "active");
    assertThat(controller.post(request).getStatusCode().value()).isEqualTo(401);
    request.addHeader("Authorization", "Bearer expired");
    assertThat(controller.post(request).getStatusCode().value()).isEqualTo(401);
    request.removeHeader("Authorization");
    request.addHeader("Authorization", "Bearer active");
    assertThat(controller.post(request).getStatusCode().value()).isEqualTo(413);
    request.setContent(new byte[65 * 1024]);
    assertThat(controller.post(request).getStatusCode().value()).isEqualTo(429);
  }

  @Test
  void legacyAndModernClientsDiscoverTheTaskTools() throws Exception {
    JsonNode init = post(rpc("initialize"));
    assertThat(init.at("/result/protocolVersion").asString()).isEqualTo(Era.LEGACY_VERSION);
    assertThat(init.at("/result/capabilities").propertyNames()).containsExactly("tools");
    assertThat(post(rpc("tools/list")).at("/result/tools")).extracting(t -> t.path("name").asString())
        .containsExactly("list_tickets", "get_ticket", "add_comment", "list_skills", "get_skill",
            "update_plan", "store_memory", "search_memories", "get_workflow_notes", "save_workflow_note",
            "suggest_next_steps", "read_conversation", "queue_merge", "merge_checkpoint", "wait_for_merge", "report_merge_progress", "report_merge_checks");
    assertThat(post(rpc("tools/list")).at("/result/tools").valueStream()
        .filter(t -> "get_workflow_notes".equals(t.path("name").asString())).findFirst().orElseThrow()
        .at("/annotations/readOnlyHint").asBoolean()).isTrue();
    assertThat(post(rpc("tools/list")).at("/result/tools").valueStream()
        .filter(t -> "read_conversation".equals(t.path("name").asString())).findFirst().orElseThrow()
        .at("/annotations/readOnlyHint").asBoolean()).isTrue();
    ObjectNode discover = rpc("server/discover");
    ObjectNode meta = discover.putObject("params").putObject("_meta");
    meta.put(EraResolver.META_VERSION, Era.MODERN_VERSION);
    meta.putObject(EraResolver.META_CAPABILITIES);
    MockHttpServletRequest request = http(discover);
    request.addHeader("MCP-Protocol-Version", Era.MODERN_VERSION);
    assertThat(controller.post(request).getStatusCode().value()).isEqualTo(400);
    request = http(discover);
    request.addHeader("MCP-Protocol-Version", Era.MODERN_VERSION);
    request.addHeader("Mcp-Method", "server/discover");
    assertThat(json.readTree(controller.post(request).getBody()).at("/result/resultType").asString())
        .isEqualTo("complete");
  }

  @Test
  void toolReadsAndCommentsUseOnlyTheAuthenticatedRun() throws Exception {
    Issue issue = new Issue("connection", "PAY-2", "Fix the build", "Doing", null, "Ada", null, null, "Steps");
    when(access.list("build", null)).thenReturn(new IssuePage(List.of(issue), "next-page"));
    when(access.get("PAY-2")).thenReturn(issue);
    when(access.comment("PAY-2", "Fixed", "1")).thenReturn(1);

    JsonNode list = post(call("list_tickets", json.createObjectNode().put("query", "build")))
        .at("/result/structuredContent");
    assertThat(list.path("next").asString()).isEqualTo("next-page");
    assertThat(list.at("/items/0/assignee").asString()).isEqualTo("Ada");
    assertThat(list.at("/items/0").has("connectionId")).isFalse();
    assertThat(post(call("get_ticket", json.createObjectNode().put("key", "PAY-2")))
        .at("/result/structuredContent/description").asString()).isEqualTo("Steps");
    assertThat(post(call("add_comment", json.createObjectNode().put("key", "PAY-2").put("body", "Fixed")))
        .at("/result/structuredContent/masked").asInt()).isOne();
    verify(access).comment("PAY-2", "Fixed", "1");
  }

  @Test
  void memoryCallsRejectClientSuppliedProvenanceBeforeDispatch() throws Exception {
    ObjectNode args = json.createObjectNode().put("content", "Use the offline fixture");
    for (String field : List.of("project", "connectionId", "issueKey", "agent", "runId")) {
      assertThat(post(call("store_memory", args.deepCopy().put(field, "spoofed"))).at("/error/code").asInt())
          .isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    assertThat(post(call("store_memory", args.deepCopy().put("content", "x".repeat(RunTickets.MAX_MEMORY_CONTENT + 1))))
        .at("/error/code").asInt()).isEqualTo(JsonRpc.INVALID_PARAMS);
    verify(access, never()).storeMemory(any(), any(), any());
  }

  @Test
  void workflowNotesAreReadAndWrittenThroughTheAuthenticatedRunWithoutItsRunOrRepositoryId() throws Exception {
    Instant at = Instant.parse("2026-12-15T10:00:00Z");
    var test = new WorkflowNote("test", "Run npm test -w ui.", WorkflowNote.AGENT, "codex", "PAY-1", "dr_1", at);
    var prod = new WorkflowNote("prod", "Ask the release owner.", WorkflowNote.PERSON, null, null, null, at);
    when(access.workflowNotes(null)).thenReturn(List.of(
        new RepositoryWorkflow("f".repeat(64), "1-shop", "shop", List.of(test, prod))));
    JsonNode read = post(call("get_workflow_notes", json.createObjectNode())).at("/result/structuredContent");
    assertThat(read.at("/repositories/0/repository").asString()).isEqualTo("1-shop");
    assertThat(read.at("/repositories/0/folder").asString()).isEqualTo("shop");
    assertThat(read.at("/repositories/0/notes/0/title").asString()).isEqualTo("Testing");
    assertThat(read.at("/repositories/0/notes/0/agent").asString()).isEqualTo("codex");
    assertThat(read.at("/repositories/0/notes/1/author").asString()).isEqualTo("person");
    assertThat(read.at("/repositories/0/notes/1").has("agent")).isFalse();
    assertThat(read.toString()).doesNotContain("dr_1", "f".repeat(64));

    when(access.saveWorkflowNote("1-shop", "review", "Merge into develop.")).thenReturn(
        new WorkflowNote("review", "Merge into develop.", WorkflowNote.AGENT, "codex", "PAY-1", "dr_1", at));
    JsonNode saved = post(call("save_workflow_note", json.createObjectNode().put("repository", "1-shop")
        .put("kind", "review").put("text", "Merge into develop."))).at("/result/structuredContent");
    assertThat(saved.at("/note/text").asString()).isEqualTo("Merge into develop.");
    // An empty text clears the note.
    JsonNode cleared = post(call("save_workflow_note", json.createObjectNode().put("kind", "test").put("text", "")))
        .at("/result/structuredContent");
    assertThat(cleared.path("note").isNull()).isTrue();
    verify(access).saveWorkflowNote(null, "test", "");

    for (JsonNode invalid : List.of(json.createObjectNode().put("kind", "deploy").put("text", "x"),
        json.createObjectNode().put("kind", "test"),
        json.createObjectNode().put("kind", "test").put("text", "x".repeat(RunTickets.MAX_WORKFLOW_NOTE + 1)),
        json.createObjectNode().put("kind", "test").put("text", "x").put("author", "person"),
        json.createObjectNode().put("kind", "test").put("text", "x").put("runId", "dr_other"))) {
      assertThat(post(call("save_workflow_note", invalid)).at("/error/code").asInt()).isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    verify(access, times(2)).saveWorkflowNote(any(), any(), any());
  }

  @Test
  void nextStepsGoToTheAuthenticatedRunAndTheirShapeIsCheckedBeforeDispatch() throws Exception {
    when(runs.suggestNextSteps(any(), any(), any(), any())).thenReturn(true);
    ObjectNode args = json.createObjectNode().put("stage", "review").put("question", "What next?");
    args.putArray("actions").add(json.createObjectNode().put("label", "Merge into develop")
        .put("description", "A local merge, no push")).add(json.createObjectNode().put("label", "Open a pull request"));
    JsonNode shown = post(call("suggest_next_steps", args)).at("/result/structuredContent");
    assertThat(shown.path("shown").asBoolean()).isTrue();
    verify(runs).suggestNextSteps(access, "review", "What next?", List.of(
        new RunService.NextStep("Merge into develop", "A local merge, no push"),
        new RunService.NextStep("Open a pull request", null)));

    ObjectNode five = json.createObjectNode().put("stage", "test");
    var fiveSteps = five.putArray("actions");
    IntStream.range(0, 5).forEach(i -> fiveSteps.add(json.createObjectNode().put("label", "Step " + i)));
    ObjectNode none = json.createObjectNode().put("stage", "test");
    none.putArray("actions");
    ObjectNode badStage = args.deepCopy().put("stage", "deploy");
    ObjectNode longLabel = json.createObjectNode().put("stage", "test");
    longLabel.putArray("actions").add(json.createObjectNode().put("label", "x".repeat(RunService.MAX_NEXT_LABEL + 1)));
    ObjectNode extra = json.createObjectNode().put("stage", "test");
    extra.putArray("actions").add(json.createObjectNode().put("label", "Run the tests").put("send", "rm -rf /"));
    for (JsonNode invalid : List.of(five, none, badStage, longLabel, extra, args.deepCopy().put("runId", "dr_other"))) {
      assertThat(post(call("suggest_next_steps", invalid)).at("/error/code").asInt())
          .isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    verify(runs, times(1)).suggestNextSteps(any(), any(), any(), any());
    when(runs.suggestNextSteps(any(), any(), any(), any())).thenThrow(ProblemException.conflict("Turn ended",
        "Offer next steps during the current turn."));
    JsonNode refused = post(call("suggest_next_steps", args)).path("result");
    assertThat(refused.path("isError").asBoolean()).isTrue();
    assertThat(refused.at("/content/0/text").asString()).isEqualTo("Offer next steps during the current turn.");
  }

  @Test
  void skillSearchContinuesAfterTheLastIdEvenIfItWasDisconnected() throws Exception {
    var skills = IntStream.range(0, 13)
        .mapToObj(i -> new TaskSkills.Skill("/set:item-" + (10 + i), "Set", "Item", "Description")).toList();
    when(access.listSkills("item")).thenReturn(skills.reversed());
    ObjectNode args = json.createObjectNode().put("query", "item");
    JsonNode first = post(call("list_skills", args)).at("/result/structuredContent");
    assertThat(first.path("skills")).hasSize(12);
    assertThat(first.at("/skills/0/id").asString()).isEqualTo(skills.getFirst().id());
    String next = first.path("next").asString();
    assertThat(next).isEqualTo(first.at("/skills/11/id").asString());
    when(access.listSkills("item")).thenReturn(List.of(skills.getLast()));
    JsonNode last = post(call("list_skills", args.put("after", next))).at("/result/structuredContent");
    assertThat(last.path("skills")).hasSize(1);
    assertThat(last.at("/skills/0/id").asString()).isEqualTo(skills.getLast().id());
    assertThat(last.path("next").isNull()).isTrue();
  }

  @Test
  void longSkillReferencesCanBeReadInFullAndEveryPartRequiresFreshAccess() throws Exception {
    String id = "/set:workflow";
    String ref = "examples.md";
    String body = "x".repeat(8191) + "📋 examples";
    when(access.skillInstructions(id, ref)).thenReturn(body);
    ObjectNode args = json.createObjectNode().put("id", id).put("reference", ref);
    JsonNode first = post(call("get_skill", args)).at("/result/structuredContent");
    assertThat(first.path("instructions").asString()).isEqualTo(body.substring(0, 8191));
    JsonNode last = post(call("get_skill", args.put("offset", first.path("next").intValue())))
        .at("/result/structuredContent");
    assertThat(last.path("instructions").asString()).isEqualTo("📋 examples");
    assertThat(last.path("next").isNull()).isTrue();
    for (int invalid : List.of(8192, Integer.MAX_VALUE)) {
      assertThat(post(call("get_skill", args.put("offset", invalid))).at("/result/isError").asBoolean()).isTrue();
    }
    assertThat(post(call("get_skill", args.put("offset", -1))).at("/error/code").asInt())
        .isEqualTo(JsonRpc.INVALID_PARAMS);
    when(access.skillInstructions(id, ref)).thenThrow(ProblemException.conflict("Ended", "Skill access ended."));
    assertThat(post(call("get_skill", args.put("offset", 8191))).at("/result/isError").asBoolean()).isTrue();
  }

  @Test
  void theConversationIsReadThroughTheAuthenticatedRunOnlyAndPagesBackToItsSummary() throws Exception {
    Instant at = Instant.parse("2026-12-10T05:41:55Z");
    var page = new RunConversation.Page(List.of(
        new RunConversation.Entry(7, "person", at, "Round refunds up.", null, List.of("Screenshot.png"), false),
        new RunConversation.Entry(9, "question", at.plusSeconds(5), "Which base?", "develop", List.of(), true)),
        7L, null);
    when(runs.conversation(access, "round", 12L)).thenReturn(page);
    when(runs.conversation(access, null, 7L)).thenReturn(new RunConversation.Page(List.of(), null, "Saved summary"));

    JsonNode read = post(call("read_conversation", json.createObjectNode().put("query", "round").put("before", 12)))
        .at("/result/structuredContent");
    assertThat(read.at("/entries/0/position").asLong()).isEqualTo(7);
    assertThat(read.at("/entries/0/role").asString()).isEqualTo("person");
    assertThat(read.at("/entries/0/at").asString()).isEqualTo("2026-12-10T05:41:55Z");
    assertThat(read.at("/entries/0/attachments/0").asString()).isEqualTo("Screenshot.png");
    assertThat(read.at("/entries/0").has("answer")).isFalse();
    assertThat(read.at("/entries/0").has("truncated")).isFalse();
    assertThat(read.at("/entries/1/answer").asString()).isEqualTo("develop");
    assertThat(read.at("/entries/1/truncated").asBoolean()).isTrue();
    assertThat(read.path("earlier").asLong()).isEqualTo(7);
    assertThat(read.has("summary")).isFalse();
    JsonNode start = post(call("read_conversation", json.createObjectNode().put("before", 7)))
        .at("/result/structuredContent");
    assertThat(start.path("entries")).isEmpty();
    assertThat(start.path("earlier").isNull()).isTrue();
    assertThat(start.path("summary").asString()).isEqualTo("Saved summary");

    // The run, its generation and the project come from the token, never from the arguments.
    for (JsonNode invalid : List.of(json.createObjectNode().put("before", 0),
        json.createObjectNode().put("before", "7"), json.createObjectNode().put("before", 1.5),
        json.createObjectNode().put("query", "x".repeat(RunConversation.MAX_QUERY + 1)),
        json.createObjectNode().put("runId", "dr_other"), json.createObjectNode().put("generation", 0))) {
      assertThat(post(call("read_conversation", invalid)).at("/error/code").asInt()).isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    verify(runs, times(2)).conversation(any(), any(), any());
    when(runs.conversation(access, null, null)).thenThrow(ProblemException.conflict("Agent changed",
        "Review the current agent before sending this request."));
    JsonNode refused = post(call("read_conversation", json.createObjectNode())).path("result");
    assertThat(refused.path("isError").asBoolean()).isTrue();
    assertThat(refused.at("/content/0/text").asString()).isEqualTo("Review the current agent before sending this request.");
  }

  @Test
  void mergeMessagesAndCheckResultsBelongToTheAuthenticatedRun() throws Exception {
    JsonNode tools = post(rpc("tools/list")).at("/result/tools");
    for (String name : List.of("queue_merge", "merge_checkpoint", "wait_for_merge", "report_merge_progress", "report_merge_checks")) {
      JsonNode tool = tools.valueStream().filter(t -> name.equals(t.path("name").asString())).findFirst().orElseThrow();
      assertThat(tool.at("/annotations/readOnlyHint").asBoolean()).isEqualTo(name.equals("wait_for_merge"));
    }
    String sha = "c".repeat(40);
    var queued = new RunService.MergeMessage("m1", 1, "queued", "Waiting for other tasks.", null);
    var test = new RunService.MergeMessage("m1", 2, "test", "Check the combined changes.", sha);
    var done = new RunService.MergeMessage("m1", 3, "merged", "Merged into develop.", sha);
    when(runs.queueMerge(access, "1-shop", "develop", "1"))
        .thenReturn(new RunService.MergeMessage("m1", 1, "direct", "Merge yourself.", null));
    when(runs.mergeCheckpoint(access, "m1", "before_checks")).thenReturn(queued);
    when(runs.reportMergeProgress(access, "m1", sha, "unit")).thenReturn(true);
    when(runs.waitForMerge(access, null, 0, true)).thenReturn(queued);
    when(runs.waitForMerge(access, "m1", 1, false)).thenReturn(test);
    when(runs.reportMergeChecks(access, "m1", sha, true, "Unit tests passed.")).thenReturn(done);

    ObjectNode queue = json.createObjectNode().put("target", "develop").put("repository", "1-shop");
    assertThat(post(call("queue_merge", queue)).at("/result/structuredContent/state").asString()).isEqualTo("direct");
    var checkpoint = json.createObjectNode().put("requestId", "m1").put("action", "before_checks");
    assertThat(post(call("merge_checkpoint", checkpoint)).at("/result/structuredContent/state").asString()).isEqualTo("queued");
    assertThat(post(call("wait_for_merge", json.createObjectNode())).at("/result/structuredContent/state").asString())
        .isEqualTo("queued");
    ObjectNode wait = json.createObjectNode().put("requestId", "m1").put("after", 1).put("wait", false);
    JsonNode assignment = post(call("wait_for_merge", wait)).at("/result/structuredContent");
    assertThat(assignment.path("revision").asLong()).isEqualTo(2);
    assertThat(assignment.path("sha").asString()).isEqualTo(sha);
    assertThat(assignment.path("message").asString()).isEqualTo(test.message());
    var progress = json.createObjectNode().put("requestId", "m1").put("sha", sha).put("phase", "unit");
    assertThat(post(call("report_merge_progress", progress)).at("/result/structuredContent/updated").asBoolean()).isTrue();
    ObjectNode report = json.createObjectNode().put("requestId", "m1").put("sha", sha).put("passed", true)
        .put("summary", "Unit tests passed.");
    assertThat(post(call("report_merge_checks", report)).at("/result/structuredContent/state").asString())
        .isEqualTo("merged");

    when(runs.queueMerge(access, null, "main", "1")).thenThrow(ProblemException.conflict("Declined", "Merge declined."));
    JsonNode denied = post(call("queue_merge", json.createObjectNode().put("target", "main"))).path("result");
    assertThat(denied.path("isError").asBoolean()).isTrue();
    assertThat(denied.at("/content/0/text").asString()).isEqualTo("Merge declined.");
  }

  @Test
  void mergeToolsRejectInvalidArgumentsAndForeignRunIdsBeforeDispatch() throws Exception {
    ObjectNode queue = json.createObjectNode().put("target", "main");
    ObjectNode report = json.createObjectNode().put("requestId", "m1").put("sha", "d".repeat(64))
        .put("passed", false).put("summary", "Tests failed.");
    for (ObjectNode request : List.of(
        call("queue_merge", json.createObjectNode()), call("queue_merge", queue.deepCopy().put("runId", "other")),
        call("merge_checkpoint", json.createObjectNode().put("requestId", "m1").put("action", "force")),
        call("merge_checkpoint", json.createObjectNode().put("action", "finished")),
        call("report_merge_progress", json.createObjectNode().put("requestId", "m1").put("sha", "d".repeat(40))
            .put("phase", "arbitrary message")),
        call("report_merge_progress", json.createObjectNode().put("requestId", "m1").put("sha", "bad").put("phase", "unit")),
        call("wait_for_merge", json.createObjectNode().put("after", -1)),
        call("wait_for_merge", json.createObjectNode().put("after", 1.5)),
        call("wait_for_merge", json.createObjectNode().put("runId", "other")),
        call("wait_for_merge", json.createObjectNode().put("wait", "true")),
        call("report_merge_checks", report.deepCopy().put("runId", "other")),
        call("report_merge_checks", report.deepCopy().put("passed", "false")),
        call("report_merge_checks", report.deepCopy().put("sha", "main")),
        call("report_merge_checks", report.deepCopy().put("summary", "a".repeat(1001))),
        call("report_merge_checks", report.deepCopy().put("requestId", "")))) {
      assertThat(post(request).at("/error/code").asInt()).isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    verifyNoInteractions(runs);
  }

  @Test
  void nativeGitToolsAreAbsentAndACachedToolNameCannotDispatch() throws Exception {
    for (String name : List.of("merge_branch", "update_from_branch")) {
      assertThat(post(call(name, json.createObjectNode().put("target", "develop"))).at("/error/code").asInt())
          .isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    verify(runs, never()).mergeForAgent(any(), any(), any());
    verify(runs, never()).bringInForAgent(any(), any(), any());
  }

  @Test
  void invalidArgumentsAndNotificationsCannotAppendAComment() throws Exception {
    ObjectNode args = json.createObjectNode().put("key", "PAY-2").put("body", "Fixed");
    ObjectNode notification = call("add_comment", args);
    notification.remove("id");
    ResponseEntity<byte[]> ack = controller.post(http(notification));
    assertThat(ack.getStatusCode().value()).isEqualTo(202);
    assertThat(ack.getBody()).isNull();
    ObjectNode asynchronous = call("add_comment", args);
    ((ObjectNode) asynchronous.get("params")).putObject("task");
    assertThat(post(asynchronous).at("/error/code").asInt()).isEqualTo(JsonRpc.INVALID_PARAMS);
    for (JsonNode invalid : List.of(args.deepCopy().put("connectionId", "other"), args.deepCopy().put("scope", "OPS"),
        args.deepCopy().put("body", 42), json.createObjectNode().put("body", "Fixed"), json.createArrayNode())) {
      assertThat(post(call("add_comment", invalid)).at("/error/code").asInt()).isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    verify(access, never()).comment("PAY-2", "Fixed", "1");
  }

  @Test
  void aCancellationNamesOnlyTheAuthenticatedGrantAndPreservesTheRequestIdType() throws Exception {
    RunTickets.Access later = mock(RunTickets.Access.class);
    when(later.runId()).thenReturn("run-1");
    when(tickets.authenticate("later")).thenReturn(Optional.of(later));
    ObjectNode cancel = rpc("notifications/cancelled");
    cancel.remove("id");
    cancel.putObject("params").put("requestId", "1");
    MockHttpServletRequest request = http(cancel);
    request.removeHeader("Authorization");
    request.addHeader("Authorization", "Bearer later");
    assertThat(controller.post(request).getStatusCode().value()).isEqualTo(202);
    verify(later).cancelWrite("\"1\"");
    verify(access, never()).cancelWrite("\"1\"");
    cancel.putObject("params").put("requestId", 1);
    assertThat(controller.post(http(cancel)).getStatusCode().value()).isEqualTo(202);
    verify(access).cancelWrite("1");
    verify(later, never()).cancelWrite("1");
  }

  @Test
  void aRefusedTicketCallGivesTheAgentAnActionableToolError() throws Exception {
    when(access.get("PAY-3")).thenThrow(ProblemException.notFound("Issue unavailable", "Choose another issue."));
    JsonNode result = post(call("get_ticket", json.createObjectNode().put("key", "PAY-3"))).path("result");
    assertThat(result.path("isError").asBoolean()).isTrue();
    assertThat(result.at("/content/0/text").asString()).isEqualTo("Choose another issue.");
  }

  private ObjectNode rpc(String method) {
    return json.createObjectNode().put("jsonrpc", "2.0").put("id", 1).put("method", method);
  }

  private ObjectNode call(String name, JsonNode args) {
    ObjectNode request = rpc("tools/call");
    request.putObject("params").put("name", name).set("arguments", args);
    return request;
  }

  private MockHttpServletRequest http(ObjectNode body) {
    MockHttpServletRequest request = new MockHttpServletRequest("POST", RunTickets.PATH);
    request.addHeader("Authorization", "Bearer active");
    request.setContentType("application/json");
    request.setContent(json.writeValueAsBytes(body));
    return request;
  }

  private JsonNode post(ObjectNode body) throws Exception {
    return json.readTree(controller.post(http(body)).getBody());
  }
}
