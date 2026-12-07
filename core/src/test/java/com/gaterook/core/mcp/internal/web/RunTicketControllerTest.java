package com.gaterook.core.mcp.internal.web;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.RunService;
import com.gaterook.core.development.RunTickets;
import com.gaterook.core.development.TaskSkills;
import com.gaterook.core.mcp.internal.Era;
import com.gaterook.core.mcp.internal.EraResolver;
import com.gaterook.core.mcp.internal.JsonRpc;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.SchemaValidator;
import java.time.Clock;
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
      new RequestBudget(64 * 1024, Clock.systemUTC()), json, new SchemaValidator());

  @BeforeEach
  void active() {
    when(tickets.authenticate("active")).thenReturn(Optional.of(access));
    when(access.runId()).thenReturn("run-1");
    when(access.role()).thenReturn(RunTickets.Role.MAIN);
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
        .containsExactly("list_tickets", "get_ticket", "add_comment", "list_skills", "get_skill", "merge_branch",
            "update_from_branch", "report_brief", "report_plan", "report_work", "report_environment", "report_retro");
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
  void mergesGoThroughGateRookForTheAuthenticatedRunAndConflictsTellTheAgentWhatToDo() throws Exception {
    when(runs.mergeForAgent(access, null, "develop")).thenReturn("Merged task into develop as abc.");
    when(runs.bringInForAgent(access, "api", "develop"))
        .thenReturn(new RunService.BroughtIn(null, "r1", "develop", null, List.of("app.js")));
    assertThat(post(call("merge_branch", json.createObjectNode().put("target", "develop")))
        .at("/result/structuredContent/message").asString()).isEqualTo("Merged task into develop as abc.");
    JsonNode brought = post(call("update_from_branch", json.createObjectNode().put("target", "develop")
        .put("repository", "api"))).at("/result/structuredContent");
    assertThat(brought.at("/conflicts/0").asString()).isEqualTo("app.js");
    assertThat(brought.path("next").asString()).contains("Resolve the conflict markers", "don't run git yourself");
    when(runs.mergeForAgent(access, null, "main")).thenThrow(ProblemException.conflict("Declined", "The person declined."));
    JsonNode declined = post(call("merge_branch", json.createObjectNode().put("target", "main"))).path("result");
    assertThat(declined.path("isError").asBoolean()).isTrue();
    assertThat(declined.at("/content/0/text").asString()).isEqualTo("The person declined.");
    assertThat(post(call("merge_branch", json.createObjectNode())).at("/error/code").asInt())
        .isEqualTo(JsonRpc.INVALID_PARAMS);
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
    verify(later).cancelComment("\"1\"");
    verify(access, never()).cancelComment("\"1\"");
    cancel.putObject("params").put("requestId", 1);
    assertThat(controller.post(http(cancel)).getStatusCode().value()).isEqualTo(202);
    verify(access).cancelComment("1");
    verify(later, never()).cancelComment("1");
  }

  @Test
  void aSessionThatReviewsThePlanOnlyReadsAndReportsItsReview() throws Exception {
    when(access.role()).thenReturn(RunTickets.Role.PLAN_REVIEW);
    assertThat(post(rpc("tools/list")).at("/result/tools")).extracting(t -> t.path("name").asString())
        .containsExactly("list_tickets", "get_ticket", "list_skills", "get_skill", "report_plan_review");
    ObjectNode args = json.createObjectNode().put("key", "PAY-2").put("body", "Fixed").put("target", "main");
    for (String other : List.of("add_comment", "merge_branch", "update_from_branch", "report_brief", "report_plan")) {
      assertThat(post(call(other, args)).at("/error/code").asInt()).as(other).isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    ObjectNode review = json.createObjectNode().put("verdict", "no-blockers");
    review.putArray("notes").add("Name the rounding mode in the test");
    when(runs.reportStage(access, "report_plan_review", review)).thenReturn("GateRook has your review.");
    assertThat(post(call("report_plan_review", review)).at("/result/structuredContent/next").asString())
        .isEqualTo("GateRook has your review.");
    verify(access, never()).comment(any(), any(), any());
    verify(runs, never()).mergeForAgent(any(), any(), any());
  }

  @Test
  void aReportReachesTheRunOnlyAsItsSchemaAllowsAndTheAnswerSaysWhatComesNext() throws Exception {
    ObjectNode brief = json.createObjectNode().put("goal", "Round refunds half up").put("risk", "low")
        .put("riskReason", "One function changes");
    brief.putArray("criteria").add("0.005 rounds to 0.01");
    when(runs.reportStage(access, "report_brief", brief)).thenReturn("GateRook has the brief. Next, the plan.");
    JsonNode answer = post(call("report_brief", brief)).at("/result/structuredContent");
    assertThat(answer.path("recorded").asBoolean()).isTrue();
    assertThat(answer.path("next").asString()).isEqualTo("GateRook has the brief. Next, the plan.");

    JsonNode missing = post(call("report_brief", json.createObjectNode().put("goal", "x"))).path("result");
    assertThat(missing.path("isError").asBoolean()).isTrue();
    assertThat(missing.at("/content/0/text").asString()).startsWith("Fix these fields and call report_brief again:");
    assertThat(post(call("report_brief", brief.deepCopy().put("approved", true))).at("/result/isError").asBoolean())
        .as("a field the tool doesn't take").isTrue();
    verify(runs, times(1)).reportStage(any(), eq("report_brief"), any());

    ObjectNode plan = json.createObjectNode().put("now", "Truncates").put("threats", "None").put("rollback", "Revert");
    plan.putArray("steps").add("Write the failing test");
    when(runs.reportStage(access, "report_plan", plan)).thenThrow(ProblemException.conflict("Brief first",
        "Report the brief with report_brief before the plan."));
    JsonNode refused = post(call("report_plan", plan)).path("result");
    assertThat(refused.path("isError").asBoolean()).isTrue();
    assertThat(refused.at("/content/0/text").asString()).isEqualTo("Report the brief with report_brief before the "
        + "plan.");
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
