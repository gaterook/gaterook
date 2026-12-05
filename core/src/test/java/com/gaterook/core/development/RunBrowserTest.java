package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.broker.PathPolicy;
import com.gaterook.core.development.internal.broker.PermissionBroker;
import com.gaterook.core.development.internal.browser.Sites;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.ItemWriter;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.session.AgentSession.Endpoint;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.mockito.Mockito;
import org.mockito.invocation.Invocation;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

class RunBrowserTest {
  private final Clock clock = mock(Clock.class);
  private final RunRows rows = mock(RunRows.class);
  private final BrowserHost host = new BrowserHost();
  private final RunBrowser browser = new RunBrowser(host, rows, new LocalListener(() -> 7465), null,
      Masker.standard(), clock, 7466);
  private final List<ObjectNode> commands = new CopyOnWriteArrayList<>();
  private volatile Function<ObjectNode, ObjectNode> answers = c -> ok("Done.");
  private Thread desktop;
  @TempDir
  Path worktree;

  @BeforeEach
  void desktopReadsTheStream() {
    when(clock.instant()).thenReturn(Instant.parse("2026-01-15T00:00:00Z"));
    BrowserHost.Reader reader = host.attach();
    desktop = Thread.ofVirtual().start(() -> {
      try {
        while (true) {
          host.next(reader, Duration.ofMillis(200)).ifPresent(c -> {
            commands.add(c);
            host.answer(c.get("id").asString(), answers.apply(c));
          });
        }
      } catch (InterruptedException | IllegalStateException e) {
        // The test ended.
      }
    });
  }

  @AfterEach
  void stop() {
    desktop.interrupt();
  }

  private static ObjectNode ok(String text) {
    return JsonNodeFactory.instance.objectNode().put("ok", true).put("text", text);
  }

  private record Run(ActiveRun run, ItemWriter items, PermissionBroker broker, RunBrowser.Access access) {

    /** The id of the item of {@code kind} that waits for the person. Read from the mock's record: its put locks. */
    String waiting(String kind) throws InterruptedException {
      return waitingPut(kind).getArgument(0);
    }

    Invocation waitingPut(String kind) throws InterruptedException {
      for (int i = 0; i < 500; i++) {
        for (Invocation call : Mockito.mockingDetails(items).getInvocations()) {
          if (call.getMethod().getName().equals("put") && kind.equals(call.getArgument(1))
              && Boolean.FALSE.equals(call.getArgument(3))) {
            return call;
          }
        }
        Thread.sleep(10);
      }
      throw new AssertionError("No " + kind + " waits for the person");
    }
  }

  private Run run(Mode mode) throws IOException {
    PermissionBroker broker = new PermissionBroker(mode, new PathPolicy(worktree.toRealPath(), List.of()));
    ItemWriter items = mock(ItemWriter.class);
    when(items.agentId(anyString())).thenCallRealMethod();
    ActiveRun run = new ActiveRun("r-" + mode.name().toLowerCase(), items, broker, mock(ActiveRun.Host.class));
    DevelopmentRunEntity row = mock(DevelopmentRunEntity.class);
    when(rows.get(run.id())).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    when(row.getState()).thenReturn("working");
    when(row.getMode()).thenReturn(mode.name().toLowerCase());
    List<Endpoint> endpoints = browser.endpoints(run, List.of());
    assertThat(endpoints).extracting(Endpoint::name).containsExactly(Endpoint.BROWSER_SERVER);
    assertThat(endpoints.getFirst().url()).isEqualTo("http://127.0.0.1:7465/mcp/run/browser");
    return new Run(run, items, broker, browser.authenticate(endpoints.getFirst().token()).orElseThrow());
  }

  private static ObjectNode args(String json) {
    return (ObjectNode) JsonMapper.builder().build().readTree(json);
  }

  private static String code(Runnable call) {
    try {
      call.run();
    } catch (BrowserHost.Failure e) {
      return e.code();
    }
    return "none";
  }

  private List<String> ops() {
    return commands.stream().map(c -> c.get("op").asString()).toList();
  }

  @Test
  void theServerIsOfferedOnlyWhileTheDesktopAppReadsItsStream() {
    ActiveRun run = new ActiveRun("r", null, new PermissionBroker(Mode.EDIT, null), null);
    assertThat(browser.endpoints(run, List.of())).hasSize(1);
    RunBrowser without = new RunBrowser(new BrowserHost(), rows, new LocalListener(() -> 7465), null,
        Masker.standard(), clock, 0);
    assertThat(without.endpoints(run, List.of())).isEmpty();
    assertThat(without.authenticate("gwt_run_" + "x".repeat(43))).isEmpty();
    assertThat(browser.authenticate("gwt_run_" + "x".repeat(43))).isEmpty();
  }

  @Test
  void aNewSiteWaitsForThePersonAndThenTravelsWithEveryCommand() throws Exception {
    Run r = run(Mode.EDIT);
    answers = c -> ok("Opened.").set("page", JsonNodeFactory.instance.objectNode().put("tabId", "t1")
        .put("url", "http://localhost:5173/").put("title", "App"));
    var navigation = CompletableFuture.supplyAsync(() -> r.access.call("browser_navigate",
        args("{\"url\":\"http://localhost:5173/\"}"), "1"));
    String permission = r.waiting("permission");
    assertThat(commands).isEmpty();
    r.broker.answer(permission, "allow");
    assertThat(navigation.get(5, TimeUnit.SECONDS).text()).isEqualTo("Opened.");
    ObjectNode sent = commands.getFirst();
    assertThat(sent.get("op").asString()).isEqualTo("navigate");
    assertThat(sent.get("runId").asString()).isEqualTo(r.run.id());
    assertThat(sent.at("/policy/sites/0").asString()).isEqualTo("http://localhost:5173");
    assertThat(sent.at("/policy/any").asBoolean()).isFalse();
    assertThat(sent.at("/policy/blocked").toString()).isEqualTo("[7465,7466]");
    assertThat(browser.view(r.run.id()).sites()).containsExactly(new RunBrowser.Site("http://localhost:5173", true));
    // The page shows in the conversation.
    verify(r.items).put(anyString(), eq("browser"), any(), eq(true));

    // The site stays allowed: the next call asks nobody.
    r.access.call("browser_navigate", args("{\"url\":\"http://localhost:5173/signup\"}"), "2");
    assertThat(r.broker.anyWaiting()).isFalse();
    browser.revoke(r.run.id(), "http://localhost:5173");
    for (int i = 0; i < 200 && !ops().contains("policy"); i++) {
      Thread.sleep(10);
    }
    assertThat(commands.getLast().get("op").asString()).isEqualTo("policy");
    assertThat(commands.getLast().at("/policy/sites").isEmpty()).isTrue();
    assertThat(commands.getLast().at("/policy").has("any")).isFalse();
  }

  @Test
  void aDeclinedSiteIsNotOpened() throws Exception {
    Run r = run(Mode.ASK);
    var access = CompletableFuture.supplyAsync(() -> r.access.call("browser_request_access",
        args("{\"sites\":[\"https://docs.example.com/guide\"],\"reason\":\"Read the API guide\"}"), "1"));
    r.broker.answer(r.waiting("permission"), "deny");
    assertThatThrownBy(() -> access.get(5, TimeUnit.SECONDS)).hasRootCauseMessage(
        "The person declined access to https://docs.example.com.");
    assertThat(browser.view(r.run.id()).sites()).isEmpty();
    assertThat(commands).isEmpty();
  }

  @Test
  void gaterooksOwnPortsAndOtherSchemesNeverOpen() throws IOException {
    Run r = run(Mode.BYPASS);
    assertThat(code(() -> r.access.call("browser_navigate", args("{\"url\":\"http://127.0.0.1:7465/api\"}"), "1")))
        .isEqualTo("blocked_address");
    assertThat(code(() -> r.access.call("browser_navigate", args("{\"url\":\"https://example.com:7466/\"}"), "2")))
        .isEqualTo("blocked_address");
    assertThat(code(() -> r.access.call("browser_navigate", args("{\"url\":\"file:///etc/passwd\"}"), "3")))
        .isEqualTo("blocked_address");
    assertThat(code(() -> r.access.call("browser_navigate", args("{\"url\":\"https://user:pw@example.com/\"}"),
        "4"))).isEqualTo("blocked_address");
    assertThat(commands).isEmpty();
  }

  @Test
  void planOnlyLooksButNeverActs() throws IOException {
    Run r = run(Mode.PLAN);
    assertThat(code(() -> r.access.call("browser_click", args("{\"ref\":\"e1\"}"), "1"))).isEqualTo("plan_only");
    assertThat(code(() -> r.access.call("browser_evaluate", args("{\"function\":\"() => 1\"}"), "2")))
        .isEqualTo("plan_only");
    assertThat(commands).isEmpty();
    assertThat(r.access.call("browser_snapshot", args("{}"), "3").text()).isEqualTo("Done.");
    assertThat(ops()).containsExactly("snapshot");
  }

  @Test
  void bypassOpensAnySiteWithoutAsking() throws IOException {
    Run r = run(Mode.BYPASS);
    assertThat(r.access.call("browser_navigate", args("{\"url\":\"https://example.com/\"}"), "1").text())
        .isEqualTo("Done.");
    assertThat(commands.getFirst().at("/policy/any").asBoolean()).isTrue();
    assertThat(r.broker.anyWaiting()).isFalse();
  }

  @Test
  void askMeAsksForEachActionWithWhatItWouldDo() throws Exception {
    Run r = run(Mode.ASK);
    answers = c -> c.get("op").asString().equals("describe") ? (ObjectNode) ok("").put("url", "http://localhost:5173/")
        .set("labels", JsonNodeFactory.instance.arrayNode().add("button \"Delete\"")) : ok("Clicked.");
    var click = CompletableFuture.supplyAsync(() -> r.access.call("browser_click", args("{\"ref\":\"e4\"}"), "1"));
    String permission = r.waiting("permission");
    ObjectNode fields = r.waitingPut("permission").getArgument(2);
    assertThat(fields.get("title").asString()).isEqualTo("Click button \"Delete\" on localhost:5173");
    assertThat(ops()).containsExactly("describe");
    r.broker.answer(permission, "deny");
    assertThatThrownBy(() -> click.get(5, TimeUnit.SECONDS)).hasRootCauseMessage("The person declined this action.");
    assertThat(ops()).containsExactly("describe");
  }

  @Test
  void askMeNamesATripleClickAndARepeatedKey() throws Exception {
    Run r = run(Mode.ASK);
    answers = c -> c.get("op").asString().equals("describe") ? (ObjectNode) ok("").put("url", "http://localhost:5173/")
        .set("labels", JsonNodeFactory.instance.arrayNode().add("paragraph")) : ok("Done.");
    for (String[] call : new String[][] {
        {"browser_click", "{\"ref\":\"e2\",\"tripleClick\":true}", "Triple-click paragraph on localhost:5173"},
        {"browser_press_key", "{\"key\":\"ArrowDown\",\"repeat\":5}", "Press ArrowDown 5 times on localhost:5173"}}) {
      Mockito.clearInvocations(r.items);
      var done = CompletableFuture.supplyAsync(() -> r.access.call(call[0], args(call[1]), call[0]));
      String permission = r.waiting("permission");
      ObjectNode fields = r.waitingPut("permission").getArgument(2);
      assertThat(fields.get("title").asString()).isEqualTo(call[2]);
      r.broker.answer(permission, "allow");
      assertThat(done.get(5, TimeUnit.SECONDS).text()).isEqualTo("Done.");
    }
  }

  @Test
  void editSendsExportsAsLocalOnlyAndAsksWhenThePageIsElsewhere() throws Exception {
    Run r = run(Mode.EDIT);
    answers = c -> switch (c.get("op").asString()) {
      case "evaluate" -> c.path("localOnly").asBoolean(false) ? JsonNodeFactory.instance.objectNode()
          .put("ok", false).put("code", "not_local").put("message", "Elsewhere.") : ok("42");
      case "describe" -> ok("").put("url", "https://example.com/");
      default -> ok("Done.");
    };
    var evaluation = CompletableFuture.supplyAsync(() -> r.access.call("browser_evaluate",
        args("{\"function\":\"() => 42\"}"), "1"));
    r.broker.answer(r.waiting("permission"), "allow");
    assertThat(evaluation.get(5, TimeUnit.SECONDS).text()).isEqualTo("42");
    assertThat(commands).extracting(c -> c.get("op").asString() + ":" + c.path("localOnly").asBoolean(false))
        .containsExactly("evaluate:true", "describe:false", "evaluate:false");
    // Acts other than the two exports go ahead in Edit.
    assertThat(r.access.call("browser_click", args("{\"ref\":\"e2\"}"), "2").text()).isEqualTo("Done.");
  }

  @Test
  void uploadsComeOnlyFromTheWorktree() throws Exception {
    Run r = run(Mode.BYPASS);
    Path inside = Files.writeString(worktree.resolve("report.csv"), "a,b");
    assertThat(code(() -> r.access.call("browser_file_upload", args("{\"paths\":[\"/etc/hosts\"]}"), "1")))
        .isEqualTo("outside_worktree");
    assertThat(code(() -> r.access.call("browser_file_upload", args("{\"paths\":[\"report.csv\"]}"), "2")))
        .isEqualTo("outside_worktree");
    assertThat(r.access.call("browser_file_upload", args("{\"paths\":[\"" + inside + "\"]}"), "3").text())
        .isEqualTo("Done.");
  }

  @Test
  void aTakeoverIsAQuestionAndIAmDoneGivesThePageBack() throws Exception {
    Run r = run(Mode.BYPASS);
    var takeover = CompletableFuture.supplyAsync(() -> r.access.call("browser_request_takeover",
        args("{\"reason\":\"Sign in to staging\"}"), "1"));
    r.run.answer(r.waiting("question"), "I'm done");
    assertThat(takeover.get(5, TimeUnit.SECONDS).text()).startsWith("done:");
    for (int i = 0; i < 200 && !ops().contains("control"); i++) {
      Thread.sleep(10);
    }
    assertThat(commands.getLast().get("op").asString()).isEqualTo("control");
    assertThat(commands.getLast().at("/args/owner").asString()).isEqualTo("agent");
  }

  @Test
  void aCancelledCallWithdrawsItsRequest() throws Exception {
    Run r = run(Mode.EDIT);
    var navigation = CompletableFuture.supplyAsync(() -> code(() -> r.access.call("browser_navigate",
        args("{\"url\":\"https://example.com/\"}"), "7")));
    r.waiting("permission");
    r.access.cancel("7");
    assertThat(navigation.get(5, TimeUnit.SECONDS)).isEqualTo("cancelled");
    for (int i = 0; i < 200 && r.broker.anyWaiting(); i++) {
      Thread.sleep(10);
    }
    assertThat(r.broker.anyWaiting()).isFalse();
    assertThat(commands).isEmpty();
  }

  @Test
  void aBatchRunsItsStepsInOrderAndStopsAtTheFirstThatFails() throws IOException {
    Run r = run(Mode.EDIT);
    answers = c -> c.get("op").asString().equals("click") ? JsonNodeFactory.instance.objectNode().put("ok", false)
        .put("code", "stale_ref").put("message", "Take a new snapshot.") : ok(c.get("op").asString() + " done.");
    RunBrowser.Batch batch = r.access.batch(List.of(new RunBrowser.Step("browser_snapshot", args("{}")),
        new RunBrowser.Step("browser_click", args("{\"ref\":\"e9\"}")),
        new RunBrowser.Step("browser_snapshot", args("{}"))), "1");
    assertThat(batch.done()).extracting(RunBrowser.Result::text).containsExactly("snapshot done.");
    assertThat(batch.failure().code()).isEqualTo("stale_ref");
    assertThat(ops()).containsExactly("snapshot", "click");
  }

  @Test
  void aBatchHoldsNoRequestToThePersonAndStartsNoStepAfterThreeMinutes() throws IOException {
    Run r = run(Mode.BYPASS);
    assertThat(code(() -> r.access.batch(List.of(new RunBrowser.Step("browser_snapshot", args("{}")),
        new RunBrowser.Step("browser_request_takeover", args("{\"reason\":\"Sign in\"}"))), "1"))).isEqualTo("invalid");
    assertThat(commands).isEmpty();
    Instant start = Instant.parse("2026-01-15T00:00:00Z");
    AtomicBoolean late = new AtomicBoolean();
    when(clock.instant()).thenAnswer(i -> late.get() ? start.plus(Duration.ofMinutes(4)) : start);
    answers = c -> {
      late.set(true);
      return ok("Done.");
    };
    RunBrowser.Batch batch = r.access.batch(List.of(new RunBrowser.Step("browser_snapshot", args("{}")),
        new RunBrowser.Step("browser_snapshot", args("{}"))), "2");
    assertThat(batch.done()).hasSize(1);
    assertThat(batch.failure().code()).isEqualTo("timeout");
    assertThat(ops()).containsExactly("snapshot");
  }

  @Test
  void anEndedProgramOrAChangedRecordEndsAccess() throws IOException {
    Run r = run(Mode.EDIT);
    browser.close(r.run);
    assertThat(code(() -> r.access.call("browser_snapshot", args("{}"), "1"))).isEqualTo("unavailable");
    Run other = run(Mode.PLAN);
    when(rows.verified(rows.get(other.run.id()))).thenReturn(false);
    assertThatThrownBy(() -> other.access.call("browser_snapshot", args("{}"), "1"))
        .isInstanceOf(ProblemException.class);
    assertThat(commands).isEmpty();
  }

  @Test
  void sitesAreOriginsWithoutTheirDefaultPorts() {
    assertThat(Sites.of("HTTPS://Docs.Example.com.:443/a?b")).contains("https://docs.example.com");
    assertThat(Sites.of("http://localhost:5173/x")).contains("http://localhost:5173");
    assertThat(Sites.of("http://[::1]:8080/")).contains("http://[::1]:8080");
    assertThat(Sites.of("ftp://example.com/")).isEmpty();
    assertThat(Sites.of("http://example.com:70000/")).isEmpty();
    assertThat(Sites.port("https://docs.example.com")).isEqualTo(443);
    assertThat(Sites.port("http://[::1]:8080")).isEqualTo(8080);
    assertThat(Sites.local("http://localhost:5173")).isTrue();
    assertThat(Sites.local("http://app.localhost")).isTrue();
    assertThat(Sites.local("http://192.168.1.4:3000")).isTrue();
    assertThat(Sites.local("http://[::1]:8080")).isTrue();
    assertThat(Sites.local("http://100.64.0.1")).isTrue();
    assertThat(Sites.local("https://example.com")).isFalse();
    assertThat(Sites.local("http://8.8.8.8")).isFalse();
  }
}
