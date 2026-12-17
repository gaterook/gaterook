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
import com.gaterook.core.development.internal.browser.DevServers;
import com.gaterook.core.development.internal.browser.Sites;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.ItemWriter;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.session.AgentSession.Endpoint;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.development.internal.session.SessionSink;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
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
  /** Where the launcher records the dev servers it starts; ready before the fields below are made. */
  @TempDir
  static Path records;
  private final DevServers servers = new DevServers(new AgentProcessLauncher(new ProcessReaper(
      records.resolve("run/pids")), System::getenv, program -> System.getenv("PATH"), Duration.ofSeconds(2)),
      name -> Optional.empty(), Duration.ofSeconds(30));
  private final RunBrowser browser = new RunBrowser(host, rows, new LocalListener(() -> 7465), null,
      Masker.standard(), clock, 7466, servers);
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
    servers.stopAll();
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
    return run(mode, List.of(worktree.toRealPath()));
  }

  /** A run of {@code repositories}: the worktree itself, or folders in it when it is a workspace. */
  private Run run(Mode mode, List<Path> repositories) throws IOException {
    return run(mode, repositories, null);
  }

  /** A run with its scratchpad, a real path; without one when it is {@code null}. */
  private Run run(Mode mode, List<Path> repositories, Path scratch) throws IOException {
    PermissionBroker broker = new PermissionBroker(mode, new PathPolicy(worktree.toRealPath(), List.of(),
        repositories, scratch));
    ItemWriter items = mock(ItemWriter.class);
    when(items.agentId(anyString())).thenCallRealMethod();
    ActiveRun run = new ActiveRun("r-" + mode.name().toLowerCase(), items, broker, mock(ActiveRun.Host.class));
    DevelopmentRunEntity row = mock(DevelopmentRunEntity.class);
    when(rows.get(run.id())).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    when(row.getState()).thenReturn("working");
    when(row.getMode()).thenReturn(mode.name().toLowerCase());
    when(row.getTurboConcurrency()).thenReturn(null);
    when(row.getIssueKey()).thenReturn("PROJECT-7");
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
        Masker.standard(), clock, 0, servers);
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

  /** The desktop app's answer to a picture: a JPEG of 4 by 3 pixels in base64. */
  private static ObjectNode picture() {
    ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
    try {
      ImageIO.write(new BufferedImage(4, 3, BufferedImage.TYPE_INT_RGB), "jpg", jpeg);
    } catch (IOException e) {
      throw new AssertionError(e);
    }
    return ok("A picture of the viewport, 4x3 pixels.").put("image", Base64.getEncoder()
        .encodeToString(jpeg.toByteArray())).put("mime", "image/jpeg");
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void everyPictureIsKeptInTheScratchpadUnderANewNameInEveryMode(@TempDir Path temp) throws Exception {
    Path scratch = Files.createDirectory(temp.toRealPath().resolve("scratch"));
    Path elsewhere = Files.createDirectory(temp.toRealPath().resolve("elsewhere"));
    ObjectNode shot = picture();
    answers = c -> shot;
    byte[] jpeg = Base64.getDecoder().decode(shot.get("image").asString());
    for (Mode mode : List.of(Mode.EDIT, Mode.ASK)) {
      Run r = run(mode, List.of(worktree.toRealPath()), scratch);
      String first = r.access.call("browser_take_screenshot", args("{}"), "1").text();
      Path kept = scratch.resolve(mode == Mode.EDIT ? "screenshot-1.jpg" : "screenshot-2.jpg");
      String shown = kept.toString().replace('\\', '/');
      assertThat(first).isEqualTo("A picture of the viewport, 4x3 pixels.\nSaved as " + shown + ". To show it to the "
          + "person, put ![What it shows](" + shown + ") in your message.");
      assertThat(Files.readAllBytes(kept)).isEqualTo(jpeg);
      assertThat(r.broker.anyWaiting()).isFalse();
    }
    // Names the agent took, and a link there, are skipped and never written through.
    Run r = run(Mode.EDIT, List.of(worktree.toRealPath()), scratch);
    Files.writeString(scratch.resolve("screenshot-1.jpg"), "mine");
    Path victim = Files.writeString(elsewhere.resolve("victim.jpg"), "theirs");
    Files.delete(scratch.resolve("screenshot-2.jpg"));
    Files.createSymbolicLink(scratch.resolve("screenshot-2.jpg"), victim);
    assertThat(r.access.call("browser_take_screenshot", args("{}"), "2").text()).contains("screenshot-3.jpg");
    assertThat(Files.readString(scratch.resolve("screenshot-1.jpg"))).isEqualTo("mine");
    assertThat(Files.readString(victim)).isEqualTo("theirs");
    assertThat(worktree).isEmptyDirectory();
    // Cleared by the system, made again for the account alone; made by someone else's link, not written through.
    try (var files = Files.list(scratch)) {
      for (Path f : files.toList()) {
        Files.delete(f);
      }
    }
    Files.delete(scratch);
    assertThat(r.access.call("browser_take_screenshot", args("{}"), "3").text()).contains("screenshot-4.jpg");
    assertThat(PosixFilePermissions.toString(Files.getPosixFilePermissions(scratch))).isEqualTo("rwx------");
    Files.delete(scratch.resolve("screenshot-4.jpg"));
    Files.delete(scratch);
    Files.createSymbolicLink(scratch, elsewhere);
    assertThat(r.access.call("browser_take_screenshot", args("{}"), "4").text())
        .endsWith("GateRook couldn't keep this picture in your scratchpad (IOException).");
    try (var files = Files.list(elsewhere)) {
      assertThat(files).containsExactly(victim);
    }
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void aNamedPictureGoesInTheScratchpadAndARelativeNameStaysThere(@TempDir Path temp) throws Exception {
    Path scratch = Files.createDirectory(temp.toRealPath().resolve("scratch"));
    Path elsewhere = Files.createDirectory(temp.toRealPath().resolve("elsewhere"));
    Files.createSymbolicLink(scratch.resolve("linked"), elsewhere);
    answers = c -> picture();
    Run plan = run(Mode.ASK, List.of(worktree.toRealPath()), scratch);
    assertThat(plan.access.call("browser_take_screenshot", args("{\"filename\":\"shots/home.png\"}"), "1").text())
        .contains("Saved as " + scratch.resolve("shots/home.png").toString().replace('\\', '/') + ".");
    assertThat(Files.readAllBytes(scratch.resolve("shots/home.png"))).startsWith(0x89, 'P', 'N', 'G');
    String absolute = scratch.resolve("page.jpg").toString().replace('\\', '/');
    assertThat(plan.access.call("browser_take_screenshot", args("{\"filename\":\"" + absolute + "\"}"), "2").text())
        .contains("Saved as " + absolute + ".");
    for (String name : List.of("../x.png", "linked/x.png")) {
      assertThat(code(() -> plan.access.call("browser_take_screenshot", args("{\"filename\":\"" + name + "\"}"),
          name))).as(name).isEqualTo("outside_scratchpad");
    }
    String inWorktree = worktree.toRealPath().resolve("page.png").toString();
    Run edit = run(Mode.EDIT, List.of(worktree.toRealPath()), scratch);
    assertThat(edit.access.call("browser_take_screenshot", args("{\"filename\":\"" + inWorktree + "\"}"), "4")
        .text()).contains("Saved as page.png.");
    try (var files = Files.list(elsewhere)) {
      assertThat(files).isEmpty();
    }
    assertThat(plan.broker.anyWaiting()).isFalse();
  }

  @Test
  void aPictureIsSavedInTheWorktreeAsAPngOrAsTheJpegItCameAs() throws Exception {
    Run r = run(Mode.EDIT);
    ObjectNode shot = picture();
    answers = c -> shot;
    RunBrowser.Result png = r.access.call("browser_take_screenshot", args("{\"filename\":\"shots/home.png\"}"), "1");
    assertThat(png.image()).isEqualTo(shot.get("image").asString());
    assertThat(png.text()).isEqualTo("A picture of the viewport, 4x3 pixels.\nSaved as shots/home.png. To show it to "
        + "the person, put ![What it shows](shots/home.png) in your message.");
    Path saved = worktree.resolve("shots/home.png");
    assertThat(Files.readAllBytes(saved)).startsWith(0x89, 'P', 'N', 'G');
    assertThat(ImageIO.read(saved.toFile()).getWidth()).isEqualTo(4);
    // An absolute name, in place of a file there: the JPEG as it came.
    Path page = Files.writeString(worktree.resolve("page.JPEG"), "old");
    assertThat(r.access.call("browser_take_screenshot", args("{\"filename\":\"" + page + "\"}"), "2").text())
        .endsWith("Saved as page.JPEG. To show it to the person, put ![What it shows](page.JPEG) in your message.");
    assertThat(Files.readAllBytes(page)).isEqualTo(Base64.getDecoder().decode(shot.get("image").asString()));
    try (var files = Files.list(worktree.resolve("shots"))) {
      assertThat(files).extracting(p -> p.getFileName().toString()).containsExactly("home.png");
    }
    assertThat(r.broker.anyWaiting()).isFalse();
  }

  @Test
  void aPictureIsSavedOnlyInTheRepositoriesAndNeverThroughALink(@TempDir Path elsewhere) throws Exception {
    Path api = Files.createDirectories(worktree.resolve("api")).toRealPath();
    Run r = run(Mode.BYPASS, List.of(api));
    answers = c -> picture();
    Path victim = Files.writeString(elsewhere.resolve("victim.png"), "theirs");
    Files.createSymbolicLink(api.resolve("linked"), elsewhere);
    Files.createSymbolicLink(api.resolve("shot.png"), victim);
    for (String name : List.of("api/home.gif", "api/home", "top.png", "api/../top.png", "api/linked/x.png",
        "api/shot.png", elsewhere.resolve("x.png").toString(), "api/.git/x.png", "api/.github/workflows/x.png")) {
      assertThat(code(() -> r.access.call("browser_take_screenshot", args("{\"filename\":\"" + name + "\"}"), name)))
          .as(name).isEqualTo(name.startsWith("api/home") ? "invalid" : "outside_worktree");
    }
    assertThat(commands).isEmpty();
    assertThat(Files.readString(victim)).isEqualTo("theirs");
    try (var files = Files.list(elsewhere)) {
      assertThat(files).containsExactly(victim);
    }
    assertThat(r.access.call("browser_take_screenshot", args("{\"filename\":\"api/shots/top.png\"}"), "ok").text())
        .contains("Saved as api/shots/top.png.");
    assertThat(api.resolve("shots/top.png")).isRegularFile();
  }

  @Test
  void askMeAsksBeforeSavingAPicture() throws Exception {
    answers = c -> picture();
    Run ask = run(Mode.ASK);
    var declined = CompletableFuture.supplyAsync(() -> ask.access.call("browser_take_screenshot",
        args("{\"filename\":\"home.png\"}"), "3"));
    ObjectNode fields = ask.waitingPut("permission").getArgument(2);
    assertThat(fields.get("title").asString()).isEqualTo("Save a picture of the page as home.png");
    ask.broker.answer(ask.waiting("permission"), "deny");
    assertThatThrownBy(() -> declined.get(5, TimeUnit.SECONDS))
        .hasRootCauseMessage("The person declined to save the picture.");
    assertThat(commands).isEmpty();
    assertThat(worktree.resolve("home.png")).doesNotExist();
    Mockito.clearInvocations(ask.items);
    var allowed = CompletableFuture.supplyAsync(() -> ask.access.call("browser_take_screenshot",
        args("{\"filename\":\"home.png\"}"), "4"));
    ask.broker.answer(ask.waiting("permission"), "allow");
    assertThat(allowed.get(5, TimeUnit.SECONDS).text()).contains("Saved as home.png.");
    assertThat(worktree.resolve("home.png")).isRegularFile();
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
  void personalControlsRequireAWorkingTurnAndASeparateGrantFromThePerson() throws Exception {
    Run r = run(Mode.EDIT);
    ObjectNode connect = args("{\"action\":\"connect\"}");
    ObjectNode focus = args("{\"action\":\"focus\"}");
    assertThat(code(() -> r.access.call("desktop_window", focus, "1"))).isEqualTo("unavailable");
    r.run.working(clock.instant());
    assertThat(code(() -> r.access.call("browser_user_tab", connect, "2"))).isEqualTo("not_granted");
    assertThat(code(() -> r.access.call("browser_user_tab", args("{\"action\":\"links\"}"), "3")))
        .isEqualTo("not_granted");
    var row = rows.get(r.run.id());
    when(row.getTurboConcurrency()).thenReturn(2);
    assertThat(code(() -> r.access.call("desktop_window", focus, "4"))).isEqualTo("unavailable");
    when(row.getTurboConcurrency()).thenReturn(null);
    when(row.getMode()).thenReturn("plan");
    assertThat(code(() -> r.access.call("desktop_window", focus, "5"))).isEqualTo("unavailable");
    when(row.getMode()).thenReturn("edit");
    when(rows.verified(row)).thenReturn(false);
    assertThatThrownBy(() -> r.access.call("desktop_window", focus, "6")).isInstanceOf(ProblemException.class);
    assertThat(commands).isEmpty();
  }

  @Test
  void bypassStillRequestsPersonalConsentAndTheLeaseBelongsOnlyToThisRun() throws Exception {
    Run run = run(Mode.BYPASS);
    run.run.working(clock.instant());
    ObjectNode connect = args("{\"action\":\"connect\"}");
    ObjectNode scroll = args("{\"action\":\"scroll_down\"}");
    run.access.call("browser_user_tab", connect, "1");
    var grant = commands.getFirst();
    assertThat(grant.path("op").asString()).isEqualTo("user_tab");
    assertThat(grant.at("/args/action").asString()).isEqualTo("connect");
    assertThat(grant.path("taskLabel").asString()).isEqualTo("PROJECT-7");
    assertThat(grant.path("runId").asString()).isEqualTo(run.run.id());
    assertThat(grant.at("/policy/any").asBoolean()).isTrue();
    assertThat(grant.path("lease").asString()).isNotBlank();
    Run other = run(Mode.ASK);
    other.run.working(clock.instant());
    assertThat(code(() -> other.access.call("browser_user_tab", scroll, "2"))).isEqualTo("not_granted");
    run.access.call("browser_user_tab", scroll, "2");
    assertThat(commands.getLast().get("lease")).isEqualTo(grant.get("lease"));
    browser.releasePersonalControls(run.run);
    assertThat(code(() -> run.access.call("browser_user_tab", scroll, "3"))).isEqualTo("not_granted");
    run.access.call("desktop_window", args("{\"action\":\"left\"}"), "4");
    assertThat(ops()).containsExactly("user_tab", "user_tab", "cancel-personal-control", "desktop_window");
    assertThat(commands.get(2).get("lease")).isEqualTo(grant.get("lease"));
    assertThat(commands.getLast().get("lease")).isNotEqualTo(grant.get("lease"));
    assertThat(commands.getLast().path("taskLabel").asString()).isEqualTo("PROJECT-7");
    run.access.call("desktop_window", args("{\"action\":\"maximize\"}"), "5");
    assertThat(commands.getLast().get("lease")).isNotEqualTo(commands.get(3).get("lease"));
  }

  @Test
  void everyWindowScreenshotNeedsItsOwnLeaseEvenInBypassAndLeavesNoFile(@TempDir Path scratch) throws Exception {
    Run r = run(Mode.BYPASS, List.of(worktree.toRealPath()), scratch.toRealPath());
    ObjectNode request = args("{\"action\":\"screenshot\",\"app\":\"Preview\"}");
    assertThat(code(() -> r.access.call("desktop_window", request, "1"))).isEqualTo("unavailable");
    assertThat(commands).isEmpty();
    r.run.working(clock.instant());
    ObjectNode approved = picture();
    answers = c -> approved;
    RunBrowser.Result result = r.access.call("desktop_window", request, "2");
    assertThat(result.image()).isEqualTo(approved.path("image").asString());
    assertThat(result.mime()).isEqualTo("image/jpeg");
    assertThat(result.text()).isEqualTo(approved.path("text").asString());
    assertThat(commands.getFirst().path("taskLabel").asString()).isEqualTo("PROJECT-7");
    assertThat(commands.getFirst().path("args")).isEqualTo(request);
    answers = c -> approved.deepCopy().put("ok", false).put("code", "denied");
    assertThat(code(() -> r.access.call("desktop_window", request, "3"))).isEqualTo("denied");
    assertThat(commands.get(1).get("lease")).isNotEqualTo(commands.getFirst().get("lease"));
    assertThat(commands.getFirst().path("windowScope").asString()).isNotBlank();
    assertThat(commands.get(1).get("windowScope")).isEqualTo(commands.getFirst().get("windowScope"));
    assertThat(scratch).isEmptyDirectory();
    assertThat(worktree).isEmptyDirectory();
  }

  @Test
  void aNormalTurnCancelsPendingWorkAndTabSharingButKeepsTheAppScope() throws Exception {
    Run r = run(Mode.BYPASS);
    r.run.working(clock.instant());
    r.access.call("browser_user_tab", args("{\"action\":\"connect\"}"), "1");
    ObjectNode focus = args("{\"action\":\"focus\"}");
    r.access.call("desktop_window", focus, "2");
    answers = c -> {
      if ("screenshot".equals(c.at("/args/action").asString(""))) {
        r.run.turnEnded(new SessionSink.TurnEnd("end_turn", null, null));
        browser.completeTurn(r.run);
        return picture();
      }
      return ok("Done.");
    };
    assertThat(code(() -> r.access.call("desktop_window", args("{\"action\":\"screenshot\"}"), "3")))
        .isEqualTo("not_granted");
    assertThat(code(() -> r.access.call("desktop_window", focus, "4"))).isEqualTo("unavailable");
    r.run.working(clock.instant());
    assertThat(code(() -> r.access.call("browser_user_tab", args("{\"action\":\"links\"}"), "5")))
        .isEqualTo("not_granted");
    r.access.call("desktop_window", focus, "6");
    assertThat(ops()).containsExactly("user_tab", "desktop_window", "desktop_window", "cancel-personal-control",
        "cancel-personal-control", "desktop_window");
    assertThat(commands.getFirst().has("windowScope")).isFalse();
    assertThat(commands.get(3).get("lease")).isEqualTo(commands.getFirst().get("lease"));
    assertThat(commands.get(4).get("lease")).isEqualTo(commands.get(2).get("lease"));
    assertThat(commands.get(1).get("windowScope")).isEqualTo(commands.get(2).get("windowScope"))
        .isEqualTo(commands.getLast().get("windowScope"));
    assertThat(commands.getLast().get("lease")).isNotEqualTo(commands.get(2).get("lease"));
  }

  @Test
  void aComputerUseScopeBelongsToOneProgramAndIsWithdrawnOnceOnReleaseOrRestart() throws Exception {
    Run r = run(Mode.EDIT);
    r.run.working(clock.instant());
    ObjectNode focus = args("{\"action\":\"focus\",\"app\":\"com.apple.Preview\"}");
    browser.releasePersonalControls(r.run);
    r.access.call("desktop_window", focus, "1");
    browser.releasePersonalControls(r.run);
    browser.releasePersonalControls(r.run);
    r.access.call("desktop_window", focus, "2");
    var next = browser.endpoints(r.run, List.of()).getFirst();
    assertThat(code(() -> r.access.call("desktop_window", focus, "3"))).isEqualTo("unavailable");
    var restarted = browser.authenticate(next.token()).orElseThrow();
    restarted.call("desktop_window", focus, "4");
    assertThat(ops()).containsExactly("desktop_window", "release-computer-use", "desktop_window",
        "release-computer-use", "desktop_window");
    for (int i : List.of(0, 2)) {
      ObjectNode command = commands.get(i);
      String scope = command.path("windowScope").asString();
      assertThat(java.util.UUID.fromString(scope).toString()).isEqualTo(scope);
      assertThat(scope).isNotEqualTo(command.path("lease").asString());
      assertThat(commands.get(i + 1).path("windowScope").asString()).isEqualTo(scope);
      assertThat(commands.get(i + 1).path("runId").asString()).isEqualTo(r.run.id());
      assertThat(commands.get(i + 2).path("windowScope").asString()).isNotEqualTo(scope);
    }
  }

  @Test
  void aChangedRecipientInvalidatesComputerUseEvenIfTheRowIsRestoredLater() throws Exception {
    Run r = run(Mode.EDIT);
    r.run.working(clock.instant());
    ObjectNode focus = args("{\"action\":\"focus\"}");
    r.access.call("desktop_window", focus, "1");
    when(rows.get(r.run.id()).getAgentGeneration()).thenReturn(1L);
    assertThat(code(() -> r.access.call("desktop_window", focus, "2"))).isEqualTo("unavailable");
    when(rows.get(r.run.id()).getAgentGeneration()).thenReturn(0L);
    r.access.call("desktop_window", focus, "3");
    assertThat(ops()).containsExactly("desktop_window", "release-computer-use", "desktop_window");
    assertThat(commands.get(1).get("windowScope")).isEqualTo(commands.getFirst().get("windowScope"));
    assertThat(commands.getLast().get("windowScope")).isNotEqualTo(commands.getFirst().get("windowScope"));
  }

  @Test
  void aModeChangeDuringCaptureCannotReuseTheEarlierAuthority() throws Exception {
    Run r = run(Mode.EDIT);
    r.run.working(clock.instant());
    answers = c -> {
      if ("screenshot".equals(c.at("/args/action").asString(""))) {
        // The live broker and verified record agree with each other, but the request used the old mode.
        r.broker.mode(Mode.ASK);
        when(rows.get(r.run.id()).getMode()).thenReturn("ask");
        return picture();
      }
      return ok("Done.");
    };
    assertThat(code(() -> r.access.call("desktop_window", args("{\"action\":\"screenshot\"}"), "1")))
        .isEqualTo("unavailable");
    r.access.call("desktop_window", args("{\"action\":\"focus\"}"), "2");
    assertThat(ops()).containsExactly("desktop_window", "cancel-personal-control", "release-computer-use",
        "desktop_window");
    assertThat(commands.get(2).get("windowScope")).isEqualTo(commands.getFirst().get("windowScope"));
    assertThat(commands.getLast().get("windowScope")).isNotEqualTo(commands.getFirst().get("windowScope"));
  }

  @Test
  void anExpiredTokenWithdrawsItsAppScopeEvenBeforeTheProgramCloses() throws Exception {
    Run r = run(Mode.ASK);
    r.run.working(clock.instant());
    String token = browser.endpoints(r.run, List.of()).getFirst().token();
    var released = new CompletableFuture<ObjectNode>();
    answers = c -> {
      if ("release-computer-use".equals(c.path("op").asString())) released.complete(c);
      return ok("Done.");
    };
    browser.authenticate(token).orElseThrow().call("desktop_window", args("{\"action\":\"focus\"}"), "1");
    Instant deadline = Instant.ofEpochMilli(commands.getFirst().get("expiresAt").asLong());
    when(clock.instant()).thenReturn(deadline);
    assertThat(browser.authenticate(token)).isEmpty();
    assertThat(released.get(5, TimeUnit.SECONDS).get("windowScope")).isEqualTo(commands.getFirst().get("windowScope"));
  }

  @Test
  void aRevokedDesktopScreenshotNeverReachesTheAgent() throws Exception {
    Run r = run(Mode.EDIT);
    r.run.working(clock.instant());
    ObjectNode approved = picture();
    answers = c -> {
      if ("desktop_window".equals(c.path("op").asString())) browser.releasePersonalControls(r.run);
      return approved;
    };
    assertThat(code(() -> r.access.call("desktop_window", args("{\"action\":\"screenshot\"}"), "1")))
        .isEqualTo("not_granted");
  }

  @Test
  void malformedOrUnsolicitedPersonalImagesAreRejected() throws Exception {
    Run r = run(Mode.ASK);
    r.run.working(clock.instant());
    ObjectNode request = args("{\"action\":\"screenshot\"}");
    String jpeg = picture().get("image").asString();
    for (ObjectNode bad : List.of(ok("Missing."), picture().put("mime", "image/png"),
        picture().put("image", "not base64"), picture().put("image", "AAAA"),
        picture().put("image", jpeg.substring(0, jpeg.length() - 4)),
        picture().put("image", "A".repeat(1_400_000)))) {
      answers = c -> bad;
      assertThat(code(() -> r.access.call("desktop_window", request, "1"))).isEqualTo("invalid");
    }
    answers = c -> picture();
    assertThat(code(() -> r.access.call("desktop_window", args("{\"action\":\"focus\"}"), "2")))
        .isEqualTo("invalid");
  }

  @Test
  void cancellingAPendingPersonalGrantWithdrawsItEvenIfTheDesktopAnswersLater() throws Exception {
    Run r = run(Mode.BYPASS);
    r.run.working(clock.instant());
    var arrived = new CompletableFuture<ObjectNode>();
    var resume = new CompletableFuture<Void>();
    var revoked = new CompletableFuture<ObjectNode>();
    answers = c -> {
      if ("user_tab".equals(c.path("op").asString())) {
        arrived.complete(c);
        resume.join();
      } else {
        revoked.complete(c);
      }
      return ok("Done.");
    };
    var result = CompletableFuture.supplyAsync(() -> code(() -> r.access.call("browser_user_tab",
        args("{\"action\":\"connect\"}"), "1")));
    try {
      var command = arrived.get(5, TimeUnit.SECONDS);
      r.access.cancel("1");
      assertThat(result.get(5, TimeUnit.SECONDS)).isEqualTo("cancelled");
      resume.complete(null);
      var cancel = revoked.get(5, TimeUnit.SECONDS);
      assertThat(cancel.path("op").asString()).isEqualTo("cancel-personal-control");
      assertThat(cancel.get("lease")).isEqualTo(command.get("lease"));
      assertThat(code(() -> r.access.call("browser_user_tab", args("{\"action\":\"links\"}"), "2")))
          .isEqualTo("not_granted");
    } finally {
      resume.complete(null);
    }
  }

  @Test
  void aChangedRecipientRevokesAnExistingPersonalTabGrant() throws Exception {
    Run r = run(Mode.BYPASS);
    r.run.working(clock.instant());
    r.access.call("browser_user_tab", args("{\"action\":\"connect\"}"), "1");
    when(rows.get(r.run.id()).getAgentGeneration()).thenReturn(1L);
    assertThat(code(() -> r.access.call("browser_user_tab", args("{\"action\":\"links\"}"), "2")))
        .isEqualTo("unavailable");
    when(rows.get(r.run.id()).getAgentGeneration()).thenReturn(0L);
    assertThat(code(() -> r.access.call("browser_user_tab", args("{\"action\":\"links\"}"), "3")))
        .isEqualTo("not_granted");
    r.access.call("desktop_window", args("{\"action\":\"focus\"}"), "4");
    assertThat(ops()).containsExactly("user_tab", "cancel-personal-control", "desktop_window");
    assertThat(commands.get(1).get("lease")).isEqualTo(commands.getFirst().get("lease"));
  }

  @Test
  void aBrowserClosedDuringSelectionCannotSendTheEarlierOriginPolicy() throws Exception {
    Run r = run(Mode.BYPASS);
    r.run.working(clock.instant());
    var row = rows.get(r.run.id());
    // Close after the call has picked a lease and read its grants, before the desktop command is queued.
    when(row.getIssueKey()).thenAnswer(invocation -> {
      browser.closeBrowser(r.run.id());
      return "PROJECT-7";
    });
    assertThat(code(() -> r.access.call("browser_user_tab", args("{\"action\":\"connect\"}"), "1")))
        .isEqualTo("not_granted");
    Mockito.doReturn("PROJECT-7").when(row).getIssueKey();
    // A round trip ensures preceding notifications were consumed by the desktop reader.
    r.access.call("desktop_window", args("{\"action\":\"list_buttons\"}"), "2");
    assertThat(ops()).contains("close", "desktop_window").doesNotContain("user_tab");
  }

  @Test
  void theDesktopDeadlineAndTheCoreWaitEndWithTheRunToken() throws Exception {
    Run r = run(Mode.BYPASS);
    r.run.working(clock.instant());
    Instant expires = clock.instant().plus(Duration.ofDays(7));
    when(clock.instant()).thenReturn(expires.minusMillis(100));
    var pending = new CompletableFuture<ObjectNode>();
    var withdrawn = new CompletableFuture<ObjectNode>();
    var finish = new CompletableFuture<Void>();
    answers = c -> {
      if ("desktop_window".equals(c.path("op").asString())) {
        pending.complete(c);
        finish.join();
      } else {
        withdrawn.complete(c);
      }
      return ok("Done.");
    };
    try {
      assertThat(code(() -> r.access.call("desktop_window", args("{\"action\":\"press_button\",\"button\":\"Save\"}"),
          "1"))).isEqualTo("timeout");
      var command = pending.get(5, TimeUnit.SECONDS);
      assertThat(command.get("expiresAt").asLong()).isEqualTo(expires.toEpochMilli());
      assertThat(command.at("/args/button").asString()).isEqualTo("Save");
      finish.complete(null);
      assertThat(withdrawn.get(5, TimeUnit.SECONDS).get("lease")).isEqualTo(command.get("lease"));
      when(clock.instant()).thenReturn(expires);
      assertThat(code(() -> r.access.call("desktop_window", args("{\"action\":\"focus\"}"), "2")))
          .isEqualTo("unavailable");
    } finally {
      finish.complete(null);
    }
  }

  @Test
  void aSiteRevocationDiscardsAnInFlightPersonalTabResult() throws Exception {
    Run r = run(Mode.EDIT);
    r.run.working(clock.instant());
    var access = CompletableFuture.supplyAsync(() -> r.access.call("browser_request_access",
        args("{\"sites\":[\"https://example.com\"],\"reason\":\"Review the page\"}"), "1"));
    r.broker.answer(r.waiting("permission"), "allow");
    access.get(5, TimeUnit.SECONDS);
    r.access.call("browser_user_tab", args("{\"action\":\"connect\"}"), "2");
    answers = c -> {
      if ("links".equals(c.at("/args/action").asString(""))) {
        browser.revoke(r.run.id(), "https://example.com");
      }
      return ok("Page link text.");
    };
    assertThat(code(() -> r.access.call("browser_user_tab", args("{\"action\":\"links\"}"), "3")))
        .isEqualTo("not_granted");
    assertThat(code(() -> r.access.call("browser_user_tab", args("{\"action\":\"links\"}"), "4")))
        .isEqualTo("not_granted");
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
    Run other = run(Mode.ASK);
    when(rows.verified(rows.get(other.run.id()))).thenReturn(false);
    assertThatThrownBy(() -> other.access.call("browser_snapshot", args("{}"), "1"))
        .isInstanceOf(ProblemException.class);
    assertThat(commands).isEmpty();
  }

  /** The worktree's launch file with one entry, web: the JDK's web server, serving the worktree on a free port. */
  private int launchFile() throws IOException {
    return launchFile(worktree);
  }

  /** Writes {@code folder}'s launch file, whose "web" serves that folder on a free port, and returns the port. */
  private int launchFile(Path folder) throws IOException {
    int port;
    try (var socket = new java.net.ServerSocket(0)) {
      port = socket.getLocalPort();
    }
    Path server = Path.of(System.getProperty("java.home"), "bin", System.getProperty("os.name").startsWith("Windows")
        ? "jwebserver.exe" : "jwebserver");
    Files.createDirectories(folder.resolve(".claude"));
    Files.writeString(folder.resolve(DevServers.FILE), """
        {"version":"0.0.1","configurations":[{"name":"web","runtimeExecutable":%s,
        "runtimeArgs":["-p","%d","-d","${workspaceFolder}"],"port":%d,"env":{"GREETING":"hello"}}]}"""
        .formatted(JsonNodeFactory.instance.stringNode(server.toString()), port, port));
    return port;
  }

  private static boolean listening(int port) {
    try (var socket = new java.net.Socket()) {
      socket.connect(new java.net.InetSocketAddress("127.0.0.1", port), 500);
      return true;
    } catch (IOException e) {
      return false;
    }
  }

  @Test
  void aDevServerOfTheLaunchFileStartsOnceThePersonAllowsItAndStopsWithTheBrowser() throws Exception {
    Run r = run(Mode.EDIT);
    int port = launchFile();
    var start = CompletableFuture.supplyAsync(() -> r.access.call("browser_server_start",
        args("{\"name\":\"web\"}"), "1"));
    String permission = r.waiting("permission");
    ObjectNode fields = r.waitingPut("permission").getArgument(2);
    assertThat(fields.get("title").asString()).isEqualTo("Start the dev server web on port " + port);
    assertThat(fields.get("command").asString()).contains("jwebserver -p " + port + " -d ",
        "in the worktree's top folder", "GREETING=hello", "lets the agent's browser open http://localhost:" + port);
    assertThat(listening(port)).isFalse();
    r.broker.answer(permission, "allow");
    assertThat(start.get(30, TimeUnit.SECONDS).text()).startsWith("running: s").contains("web on port " + port
        + ", running").endsWith("Done.");
    // Its page opens in a new tab, on the site the start allowed.
    assertThat(commands.getLast().get("op").asString()).isEqualTo("tabs");
    assertThat(commands.getLast().at("/args/url").asString()).isEqualTo("http://localhost:" + port + "/");
    assertThat(commands.getLast().at("/policy/sites/0").asString()).isEqualTo("http://localhost:" + port);
    String id = browser.view(r.run.id()).servers().getFirst().id();

    // Started again, the server that runs is taken, and nobody is asked.
    assertThat(r.access.call("browser_server_start", args("{\"name\":\"web\"}"), "2").text())
        .startsWith("running: " + id + ": web");
    assertThat(r.broker.anyWaiting()).isFalse();
    assertThat(r.access.call("browser_server_list", args("{}"), "3").text())
        .isEqualTo(id + ": web on port " + port + ", running");
    for (int i = 0; i < 100 && !r.access.call("browser_server_logs", args("{\"serverId\":\"" + id + "\"}"), "4")
        .text().contains("port " + port); i++) {
      Thread.sleep(50);
    }
    assertThat(r.access.call("browser_server_logs", args("{\"serverId\":\"" + id + "\",\"search\":\"PORT " + port
        + "\",\"lines\":1}"), "5").text()).endsWith("port " + port);
    assertThat(r.access.call("browser_server_logs", args("{\"serverId\":\"" + id + "\",\"level\":\"error\"}"), "6")
        .text()).endsWith("No lines.");

    browser.closeBrowser(r.run.id());
    assertThat(browser.view(r.run.id()).servers()).isEmpty();
    assertThat(listening(port)).isFalse();
    assertThat(code(() -> r.access.call("browser_server_stop", args("{\"serverId\":\"" + id + "\"}"), "7")))
        .isEqualTo("not_found");
  }

  @Test
  void bypassStartsTheRequestedServer() throws Exception {
    int port = launchFile();
    Run bypass = run(Mode.BYPASS);
    assertThat(code(() -> bypass.access.call("browser_server_start", args("{\"name\":\"api\"}"), "3")))
        .isEqualTo("name_not_found");
    assertThat(bypass.access.call("browser_server_start", args("{\"name\":\"web\"}"), "4").text())
        .contains("web on port " + port + ", running");
    assertThat(bypass.broker.anyWaiting()).isFalse();
    String id = servers.list(bypass.run.id()).getFirst().id();
    // The person stops it from the browser's column.
    browser.stopServer(bypass.run.id(), id);
    assertThat(servers.list(bypass.run.id())).extracting(DevServers.View::state).containsExactly("ended");
    assertThat(listening(port)).isFalse();
  }

  @Test
  void aDeclinedServerDoesNotStart() throws Exception {
    Run r = run(Mode.ASK);
    int port = launchFile();
    var start = CompletableFuture.supplyAsync(() -> r.access.call("browser_server_start",
        args("{\"name\":\"web\"}"), "1"));
    r.broker.answer(r.waiting("permission"), "deny");
    assertThatThrownBy(() -> start.get(5, TimeUnit.SECONDS)).hasRootCauseMessage(
        "The person declined to start web.");
    assertThat(browser.view(r.run.id()).servers()).isEmpty();
    assertThat(browser.view(r.run.id()).sites()).isEmpty();
    assertThat(listening(port)).isFalse();
    assertThat(commands).isEmpty();
  }

  @Test
  void theLaunchFileIsReadAsClaudeDesktopReadsIt() throws IOException {
    Files.createDirectories(worktree.resolve(".claude"));
    Files.createDirectories(worktree.resolve("web"));
    Files.writeString(worktree.resolve(DevServers.FILE), """
        {"version":"0.0.1","configurations":[
        {"name":"vite","runtimeExecutable":"npm","runtimeArgs":["run","dev","--","--port=5174"],"cwd":"web"},
        {"name":"next","program":"server.js","args":["-p","4000"]},
        {"name":"env","runtimeExecutable":"npm","env":{"PORT":"8081"}},
        {"name":"plain","runtimeExecutable":"npm"},
        {"name":"remote","url":"https://staging.example.com/app"},
        {"name":"out","runtimeExecutable":"npm","cwd":".."},
        {"name":"bad","runtimeExecutable":"npm","runtimeArgs":"run dev"}]}""");
    DevServers.Entry vite = DevServers.entry(worktree, List.of(worktree), "vite");
    assertThat(vite.name()).isEqualTo("vite");
    assertThat(vite.source()).isEqualTo(Path.of(".claude", "launch.json"));
    assertThat(vite.command()).containsExactly("npm", "run", "dev", "--", "--port=5174");
    assertThat(vite.cwd()).isEqualTo(worktree.toRealPath().resolve("web"));
    assertThat(vite.port()).isEqualTo(5174);
    assertThat(vite.url()).isEqualTo("http://localhost:5174/");
    DevServers.Entry next = DevServers.entry(worktree, List.of(worktree), "next");
    assertThat(next.command()).containsExactly("node", "server.js", "-p", "4000");
    assertThat(next.port()).isEqualTo(4000);
    assertThat(DevServers.entry(worktree, List.of(worktree), "env").port()).isEqualTo(8081);
    assertThat(DevServers.entry(worktree, List.of(worktree), "plain").port()).isEqualTo(3000);
    DevServers.Entry remote = DevServers.entry(worktree, List.of(worktree), "remote");
    assertThat(remote.command()).isEmpty();
    assertThat(remote.port()).isEqualTo(443);
    assertThat(code(() -> DevServers.entry(worktree, List.of(worktree), "out"))).isEqualTo("outside_worktree");
    assertThat(code(() -> DevServers.entry(worktree, List.of(worktree), "bad"))).isEqualTo("launch_config_invalid");
    assertThat(code(() -> DevServers.entry(worktree, List.of(worktree), "missing"))).isEqualTo("name_not_found");
    Files.delete(worktree.resolve(DevServers.FILE));
    assertThat(code(() -> DevServers.entry(worktree, List.of(worktree), "vite"))).isEqualTo("launch_config_missing");
  }

  @Test
  void eachRepositoryOfAWorkspaceHasItsOwnLaunchFile() throws IOException {
    Path top = worktree.toRealPath();
    Path api = Files.createDirectories(top.resolve("api/app")).getParent();
    Path site = Files.createDirectories(top.resolve("site"));
    Path docs = Files.createDirectories(top.resolve("docs"));
    for (Path repository : List.of(api, site, docs)) {
      Files.createDirectories(repository.resolve(".claude"));
    }
    Files.writeString(api.resolve(DevServers.FILE), """
        {"configurations":[
        {"name":"web","runtimeExecutable":"npm","runtimeArgs":["run","dev"],
         "cwd":"${workspaceFolder}/app","port":4000},
        {"name":"worker","program":"worker.js","port":4100}]}""");
    Files.writeString(site.resolve(DevServers.FILE), """
        {"configurations":[
        {"name":"web","runtimeExecutable":"npx","runtimeArgs":["vite","--port","5173"]},
        {"name":"both","runtimeExecutable":"npm","cwd":"../api"},
        {"name":"out","runtimeExecutable":"npm","cwd":"../.."}]}""");
    Files.writeString(docs.resolve(DevServers.FILE), "{not json");
    List<Path> repositories = List.of(api, site, docs);

    // A name only one repository has serves alone; the entry's name says whose it is.
    DevServers.Entry worker = DevServers.entry(worktree, repositories, "worker");
    assertThat(worker.name()).isEqualTo("worker (api)");
    assertThat(worker.command()).containsExactly("node", "worker.js");
    assertThat(worker.cwd()).isEqualTo(api);
    assertThat(worker.source()).isEqualTo(Path.of("api", ".claude", "launch.json"));
    // A name two repositories share needs the full one; ${workspaceFolder} and the folder are each repository's.
    assertThat(code(() -> DevServers.entry(worktree, repositories, "web"))).isEqualTo("name_ambiguous");
    DevServers.Entry apiWeb = DevServers.entry(worktree, repositories, "web (api)");
    assertThat(apiWeb.cwd()).isEqualTo(api.resolve("app"));
    assertThat(apiWeb.port()).isEqualTo(4000);
    DevServers.Entry siteWeb = DevServers.entry(worktree, repositories, "web (site)");
    assertThat(siteWeb.cwd()).isEqualTo(site);
    assertThat(siteWeb.port()).isEqualTo(5173);
    // Another repository's folder is in the run's worktree; the folder above the worktree isn't.
    assertThat(DevServers.entry(worktree, repositories, "both").cwd()).isEqualTo(api);
    assertThat(code(() -> DevServers.entry(worktree, repositories, "out"))).isEqualTo("outside_worktree");
    // A file that can't be read hides no other repository's entries, but may hold a name nobody else has.
    assertThat(code(() -> DevServers.entry(worktree, repositories, "missing"))).isEqualTo("launch_config_invalid");
    assertThat(code(() -> DevServers.entry(worktree, List.of(api, site), "missing"))).isEqualTo("name_not_found");
    assertThat(code(() -> DevServers.entry(worktree, List.of(top.resolve("a"), top.resolve("b")), "web")))
        .isEqualTo("launch_config_missing");
  }

  @Test
  void aWorkspaceServerIsAskedForWithItsRepositoryAndFoundAgainByItsPlainName() throws Exception {
    Path api = Files.createDirectories(worktree.toRealPath().resolve("api"));
    Path site = Files.createDirectories(worktree.toRealPath().resolve("site"));
    int port = launchFile(api);
    Run r = run(Mode.EDIT, List.of(api, site));
    var start = CompletableFuture.supplyAsync(() -> r.access.call("browser_server_start",
        args("{\"name\":\"web\"}"), "1"));
    String permission = r.waiting("permission");
    ObjectNode fields = r.waitingPut("permission").getArgument(2);
    assertThat(fields.get("title").asString()).isEqualTo("Start the dev server web (api) on port " + port);
    assertThat(fields.get("command").asString()).contains("\nin api\n",
        "From " + Path.of("api", ".claude", "launch.json") + " of the worktree");
    r.broker.answer(permission, "allow");
    assertThat(start.get(30, TimeUnit.SECONDS).text()).contains("web (api) on port " + port + ", running");

    assertThat(r.access.call("browser_server_start", args("{\"name\":\"web\"}"), "2").text())
        .startsWith("running: s").contains("web (api) on port " + port);
    assertThat(r.broker.anyWaiting()).isFalse();
    browser.closeBrowser(r.run.id());
    assertThat(listening(port)).isFalse();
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
