package com.gaterook.bridge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assumptions.assumeFalse;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * {@code gw-bridge} in a process of its own, as Codex runs its {@code http_headers_helper} and Cursor its stdio entry:
 * the exit codes, stdout and the log the clients see. With {@code -Dgateway.bridge.binary} these run the native
 * executable, so the release binary is checked by the same assertions as the jar.
 */
class BridgeProcessTest {

  private static final String GRANT = "gr_abcdefghijkl";
  private static final Duration WAIT = Duration.ofSeconds(30);

  @TempDir
  Path home;

  private BridgeProcess.Result run(String stdin, String... args) throws IOException, InterruptedException {
    return BridgeProcess.run(List.of(args), Map.of("GW_HOME", home.toString()), stdin, WAIT);
  }

  private static String issued(int port, String token) {
    return "{\"v\":1,\"ok\":true,\"token\":\"" + token + "\",\"expiresAt\":\"" + Instant.now().plusSeconds(900)
        + "\",\"url\":\"http://127.0.0.1:" + port + "/mcp/dev\",\"instance\":\"inst-1\"}";
  }

  @Test
  void versionAndUsage() throws Exception {
    BridgeProcess.Result v = run("", "--version");
    assertThat(v.code()).as(v.err()).isZero();
    assertThat(v.out().strip()).isEqualTo(Main.VERSION);
    BridgeProcess.Result unknown = run("", "steal");
    assertThat(unknown.code()).isEqualTo(3);
    assertThat(unknown.out()).isEmpty();
    assertThat(unknown.err()).contains("gw-bridge: unknown command steal");
  }

  @Test
  void headersPrintsTheHeaderCodexWantsAndNothingElse() throws Exception {
    try (FakeBroker broker = new FakeBroker(home, r -> issued(7465, "gwb_0123456789abcdef"))) {
      BridgeProcess.Result r = run("", "headers", "--endpoint", "dev", "--grant", GRANT);
      assertThat(r.code()).as(r.err()).isZero();
      assertThat(r.out()).isEqualTo("{\"Authorization\":\"Bearer gwb_0123456789abcdef\"}");
      Object request = broker.requests.getFirst();
      assertThat(Json.string(request, "client")).isEqualTo("codex");
      assertThat(Json.string(request, "grant")).isEqualTo(GRANT);
      assertThat(Json.string(request, "bridge")).isEqualTo(Main.VERSION);
      assertThat(Json.get(request, "pid")).as("the helper's own pid").isInstanceOf(Long.class);
    }
  }

  @Test
  void headersFailsWithTheDocumentedCodesAndLogsWhyWithoutTheGrant() throws Exception {
    assertThat(run("", "headers", "--endpoint", "dev", "--grant", GRANT).code()).as("no broker").isEqualTo(1);
    assertThat(run("", "headers", "--endpoint", "dev").code()).as("no grant").isEqualTo(3);
    try (FakeBroker broker = new FakeBroker(home, r -> "{\"v\":1,\"ok\":false,\"error\":\"grant_revoked\","
        + "\"message\":\"Access for Codex to dev was revoked in GateRook. Connect again from the app.\"}")) {
      BridgeProcess.Result r = run("", "headers", "--endpoint", "dev", "--grant", GRANT);
      assertThat(r.code()).isEqualTo(2);
      assertThat(r.out()).isEmpty();
    }
    // Codex throws the helper's stderr away: the reason is in the bridge's log, owner-only, with the grant's prefix.
    Path log = home.resolve("logs").resolve("bridge.log");
    assertThat(Files.readString(log)).contains("grant_revoked").contains("gr_abcd…").doesNotContain(GRANT);
    if (Files.getFileStore(log).supportsFileAttributeView("posix")) {
      assertThat(PosixFilePermissions.toString(Files.getPosixFilePermissions(log))).isEqualTo("rw-------");
      assertThat(PosixFilePermissions.toString(Files.getPosixFilePermissions(log.getParent()))).isEqualTo("rwx------");
    }
  }

  @Test
  void stdioAnswersALineAfterGettingANewTokenOnA401() throws Exception {
    AtomicInteger issuedCount = new AtomicInteger();
    HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    http.createContext("/mcp/dev", ex -> {
      ex.getRequestBody().readAllBytes();
      ex.getResponseHeaders().add("X-Gateway-Bridge-Instance", "inst-1");
      // The first token the broker hands out has already expired, as after a laptop's sleep.
      if (!"Bearer gwb_t2".equals(ex.getRequestHeaders().getFirst("Authorization"))) {
        ex.sendResponseHeaders(401, -1);
        ex.close();
        return;
      }
      byte[] out = "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-11-25\"}}"
          .getBytes(StandardCharsets.UTF_8);
      ex.getResponseHeaders().add("Content-Type", "application/json");
      ex.sendResponseHeaders(200, out.length);
      ex.getResponseBody().write(out);
      ex.close();
    });
    http.start();
    int port = http.getAddress().getPort();
    try (FakeBroker broker = new FakeBroker(home, r -> issued(port, "gwb_t" + issuedCount.incrementAndGet()))) {
      BridgeProcess.Result r = run("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{}}\n",
          "stdio", "--endpoint", "dev", "--grant", GRANT, "--client", "cursor");
      assertThat(r.code()).as(r.err()).isZero();
      assertThat(r.out().strip()).isEqualTo("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":"
          + "\"2025-11-25\"}}");
      assertThat(broker.requests).hasSize(2);
      assertThat(r.out() + r.err()).doesNotContain("gwb_t");
    } finally {
      http.stop(0);
    }
  }

  /**
   * The shim's JVM has a heap of 64 MiB ({@code BridgeShimInstaller}): an answer that fits a quarter of it goes on
   * whole, a larger one is answered with an error for its request, and the bridge keeps answering either way.
   */
  @Test
  void stdioWithTheShimsHeapPassesAnAnswerItCanHoldAndSaysWhenItCannot() throws Exception {
    assumeFalse(BridgeProcess.nativeBinary(), "the native executable isn't started with a heap limit");
    HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    http.setExecutor(java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor());
    http.createContext("/mcp/dev", ex -> {
      Object id = Json.get(Json.parse(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)), "id");
      // 12 MiB for request 1, 20 MiB for request 2, a short answer for the others.
      int padding = Long.valueOf(1).equals(id) ? 12 << 20 : Long.valueOf(2).equals(id) ? 20 << 20 : 2;
      byte[] head = ("{\"jsonrpc\":\"2.0\",\"id\":" + Json.write(id) + ",\"result\":{\"text\":\"")
          .getBytes(StandardCharsets.UTF_8);
      byte[] text = new byte[64 * 1024];
      java.util.Arrays.fill(text, (byte) 'x');
      ex.getResponseHeaders().add("X-Gateway-Bridge-Instance", "inst-1");
      ex.getResponseHeaders().add("Content-Type", "application/json");
      ex.sendResponseHeaders(200, head.length + padding + 3L);
      try (var body = ex.getResponseBody()) {
        body.write(head);
        for (int sent = 0; sent < padding; sent += text.length) {
          body.write(text, 0, Math.min(text.length, padding - sent));
        }
        body.write("\"}}".getBytes(StandardCharsets.UTF_8));
      } catch (IOException e) {
        // The bridge closed an answer it doesn't take.
      }
      ex.close();
    });
    http.start();
    int port = http.getAddress().getPort();
    try (FakeBroker broker = new FakeBroker(home, r -> issued(port, "gwb_t1"))) {
      String stdin = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\"}\n"
          + "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\"}\n"
          + "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/list\"}\n";
      BridgeProcess.Result r = BridgeProcess.run(List.of("-Xshare:auto", "-Xmx64m"), List.of("stdio", "--endpoint",
          "dev", "--grant", GRANT, "--client", "cursor"), Map.of("GW_HOME", home.toString()), stdin,
          Duration.ofSeconds(120));
      assertThat(r.code()).as(r.err()).isZero();
      Map<String, String> answers = new java.util.HashMap<>();
      for (String line : r.out().split("\n")) {
        answers.put(line.substring(0, Math.min(line.length(), 24)), line);
      }
      assertThat(answers).as(r.err()).hasSize(3);
      String whole = answers.get("{\"jsonrpc\":\"2.0\",\"id\":1,");
      assertThat(whole).as("the answer of 12 MiB, whole").isNotNull().hasSize(42 + (12 << 20) + 3).endsWith("x\"}}");
      assertThat(answers.get("{\"jsonrpc\":\"2.0\",\"id\":2,")).isEqualTo("{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":"
          + "{\"code\":-32603,\"message\":\"The answer is larger than 15 MiB.\"}}");
      assertThat(answers.get("{\"jsonrpc\":\"2.0\",\"id\":3,")).isEqualTo("{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":"
          + "{\"text\":\"xx\"}}");
      assertThat(r.err()).doesNotContain("OutOfMemoryError");
    } finally {
      http.stop(0);
    }
  }
}
