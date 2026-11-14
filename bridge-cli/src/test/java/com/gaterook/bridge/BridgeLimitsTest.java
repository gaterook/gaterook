package com.gaterook.bridge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.PrintStream;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * What {@code gw-bridge stdio} holds is bounded, whatever its client or the endpoint sends: the length of a line of
 * stdin, the messages in flight, and the answers. A fake broker and a fake endpoint, in this JVM.
 */
class BridgeLimitsTest {

  private static final String GRANT = "gr_abcdefghijkl";

  @TempDir
  Path home;

  private static String issued(int port) {
    return "{\"v\":1,\"ok\":true,\"token\":\"gwb_t1\",\"expiresAt\":\"" + Instant.now().plusSeconds(900)
        + "\",\"url\":\"http://127.0.0.1:" + port + "/mcp/dev\",\"instance\":\"inst-1\"}";
  }

  /** An endpoint whose every request is answered by {@code answer}, on a thread of its own. */
  private static HttpServer endpoint(Answer answer) throws IOException {
    HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    http.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
    http.createContext("/mcp/dev", ex -> {
      Object msg = Json.parse(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
      ex.getResponseHeaders().add("X-Gateway-Bridge-Instance", "inst-1");
      try {
        answer.to(ex, Json.get(msg, "id"));
      } catch (IOException e) {
        // The bridge closed an answer it doesn't take.
      } finally {
        ex.close();
      }
    });
    http.start();
    return http;
  }

  private interface Answer {
    void to(HttpExchange exchange, Object id) throws IOException;
  }

  private static void json(HttpExchange ex, byte[] body, boolean declared) throws IOException {
    ex.getResponseHeaders().add("Content-Type", "application/json");
    ex.sendResponseHeaders(200, declared ? body.length : 0);
    ex.getResponseBody().write(body);
  }

  private static byte[] result(Object id, String text) {
    return ("{\"jsonrpc\":\"2.0\",\"id\":" + Json.write(id) + ",\"result\":{\"text\":\"" + text + "\"}}")
        .getBytes(StandardCharsets.UTF_8);
  }

  private StdioBridge bridge(ByteArrayOutputStream out, int maxAnswer) {
    return new StdioBridge("dev", GRANT, "cursor", BrokerClient.fromEnvironment(Map.of("GW_HOME", home.toString())),
        new PrintStream(out, true, StandardCharsets.UTF_8), maxAnswer);
  }

  private static List<String> lines(ByteArrayOutputStream out) {
    return out.toString(StandardCharsets.UTF_8).lines().toList();
  }

  @Test
  void aLineIsReadUpToItsLimitAndTheRestOfItSkipped() throws IOException {
    Lines lines = new Lines(new ByteArrayInputStream("one\r\ntwo\rthree\n\n0123456789abcdef\nnext\nlast"
        .getBytes(StandardCharsets.UTF_8)), 10);
    List<String> read = new ArrayList<>();
    List<Boolean> cut = new ArrayList<>();
    while (lines.next()) {
      read.add(new String(lines.copy(), StandardCharsets.UTF_8));
      cut.add(lines.cut());
    }
    // \n, \r\n and \r end a line, as BufferedReader has it; the stream's end ends the last one.
    assertThat(read).containsExactly("one", "two", "three", "", "0123456789", "next", "last");
    assertThat(cut).containsExactly(false, false, false, false, true, false, false);

    // A line of 3 MiB without an end, in pieces: 64 KiB of it are held, and the line after it is whole.
    byte[] endless = new byte[3 << 20];
    java.util.Arrays.fill(endless, (byte) 'x');
    List<Integer> asked = new ArrayList<>();
    Lines bounded = new Lines(new java.io.SequenceInputStream(new ByteArrayInputStream(endless),
        new ByteArrayInputStream("\nafter\n".getBytes(StandardCharsets.UTF_8))), 64 * 1024, asked::add);
    assertThat(bounded.next()).isTrue();
    assertThat(bounded.length()).isEqualTo(64 * 1024);
    assertThat(bounded.cut()).isTrue();
    assertThat(bounded.bytes().length).as("the buffer").isLessThanOrEqualTo(64 * 1024);
    assertThat(asked).as("asked before each growth, never for more than the limit").isNotEmpty()
        .allMatch(bytes -> bytes <= 64 * 1024).isSorted();
    assertThat(bounded.next()).isTrue();
    assertThat(new String(bounded.copy(), StandardCharsets.UTF_8)).isEqualTo("after");
    assertThat(bounded.cut()).isFalse();
    assertThat(bounded.next()).isFalse();
  }

  @Test
  void theIdOfAMessageIsToldFromItsStartOnlyWhenItIsWholeThere() {
    assertThat(Json.leadingId("{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"tools/call\",\"params\":{\"a\":\"xxxx"))
        .isEqualTo(7L);
    assertThat(Json.leadingId("{\"id\":\"req-1\",\"params\":[1,2,")).isEqualTo("req-1");
    assertThat(Json.leadingId(" {\"method\":\"m\",\"params\":{\"id\":1,\"x\":[{\"id\":2}]},\"id\":3,\"more\":\"")
        ).as("the message's own id, not one inside it").isEqualTo(3L);
    // Not there yet, cut in the middle, not a request's id, or not the start of a message.
    assertThat(Json.leadingId("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"params\":{\"id\":5,\"text\":\"xxxx")).isNull();
    assertThat(Json.leadingId("{\"jsonrpc\":\"2.0\",\"id\":12")).as("12 may go on").isNull();
    assertThat(Json.leadingId("{\"jsonrpc\":\"2.0\",\"id\":\"req")).isNull();
    assertThat(Json.leadingId("{\"id\":null,\"method\":\"m\"")).isNull();
    assertThat(Json.leadingId("{\"id\":{\"a\":1},\"method\":\"m\"")).isNull();
    assertThat(Json.leadingId("[{\"id\":1}]")).isNull();
    assertThat(Json.leadingId("{\"a\":\"\\")).isNull();
    assertThat(Json.leadingId("")).isNull();
  }

  @Test
  void aLineLongerThanTheCoreTakesIsAnsweredWhenItsIdIsKnownAndNeverSent() throws Exception {
    List<Object> sent = new CopyOnWriteArrayList<>();
    HttpServer http = endpoint((ex, id) -> {
      sent.add(id);
      json(ex, result(id, "ok"), true);
    });
    String text = "\"params\":{\"text\":\"" + "x".repeat(StdioBridge.MAX_LINE) + "\"}";
    String stdin = "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"tools/call\"," + text + "}\n"
        // Its id comes after what was read: nobody can be answered.
        + "{\"jsonrpc\":\"2.0\",\"method\":\"tools/call\"," + text + ",\"id\":8}\r\n"
        + "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}\n";
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    ByteArrayOutputStream err = new ByteArrayOutputStream();
    try (FakeBroker broker = new FakeBroker(home, r -> issued(http.getAddress().getPort()))) {
      int code = Main.run(new String[] {"stdio", "--endpoint", "dev", "--grant", GRANT, "--client", "cursor"},
          Map.of("GW_HOME", home.toString()), new ByteArrayInputStream(stdin.getBytes(StandardCharsets.UTF_8)),
          new PrintStream(out, true, StandardCharsets.UTF_8), new PrintStream(err, true, StandardCharsets.UTF_8));
      assertThat(code).isZero();
    } finally {
      http.stop(0);
    }
    assertThat(lines(out)).containsExactlyInAnyOrder(
        "{\"jsonrpc\":\"2.0\",\"id\":7,\"error\":{\"code\":-32600,\"message\":\"The message is larger than 1 MiB, the "
            + "most GateRook takes.\"}}",
        "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"text\":\"ok\"}}");
    assertThat(err.toString(StandardCharsets.UTF_8)).containsOnlyOnce("dropped a message longer than 1 MiB");
    assertThat(sent).as("what the endpoint got").containsExactly(2L);
  }

  @Test
  void stdinIsNotReadWhileAsManyMessagesAreInFlight() throws Exception {
    AtomicInteger active = new AtomicInteger();
    AtomicInteger most = new AtomicInteger();
    CountDownLatch release = new CountDownLatch(1);
    HttpServer http = endpoint((ex, id) -> {
      most.accumulateAndGet(active.incrementAndGet(), Math::max);
      try {
        release.await(30, TimeUnit.SECONDS);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
      active.decrementAndGet();
      json(ex, result(id, "ok"), true);
    });
    int messages = 3 * StdioBridge.MAX_IN_FLIGHT;
    StringBuilder stdin = new StringBuilder();
    for (int i = 1; i <= messages; i++) {
      stdin.append("{\"jsonrpc\":\"2.0\",\"id\":").append(i).append(",\"method\":\"tools/list\"}\n");
    }
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    try (FakeBroker broker = new FakeBroker(home, r -> issued(http.getAddress().getPort()))) {
      CompletableFuture<Integer> run = CompletableFuture.supplyAsync(() -> Main.run(new String[] {"stdio",
          "--endpoint", "dev", "--grant", GRANT}, Map.of("GW_HOME", home.toString()),
          new ByteArrayInputStream(stdin.toString().getBytes(StandardCharsets.UTF_8)),
          new PrintStream(out, true, StandardCharsets.UTF_8), new PrintStream(new ByteArrayOutputStream())),
          Executors.newVirtualThreadPerTaskExecutor());
      long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
      while (active.get() < StdioBridge.MAX_IN_FLIGHT && System.nanoTime() < deadline) {
        Thread.sleep(10);
      }
      // All of stdin is there to read, and the bridge has no more than its limit under way.
      Thread.sleep(500);
      assertThat(most.get()).isEqualTo(StdioBridge.MAX_IN_FLIGHT);
      release.countDown();
      assertThat(run.get(60, TimeUnit.SECONDS)).isZero();
    } finally {
      release.countDown();
      http.stop(0);
    }
    assertThat(most.get()).isEqualTo(StdioBridge.MAX_IN_FLIGHT);
    assertThat(lines(out)).as("every message is answered once the others are").hasSize(messages)
        .allMatch(line -> line.endsWith(",\"result\":{\"text\":\"ok\"}}"));
  }

  @Test
  void theMessagesInFlightAreBoundedByTheirBytesToo() {
    // Two of the longest lines, or as many short ones as may be in flight: each short one counts for its share.
    assertThat(StdioBridge.IN_FLIGHT_BYTES / StdioBridge.MAX_LINE).isEqualTo(2);
    assertThat(StdioBridge.IN_FLIGHT_BYTES / StdioBridge.MAX_IN_FLIGHT).isPositive()
        .isLessThan(StdioBridge.MAX_LINE);
  }

  @Test
  void theAnswerLimitIsAQuarterOfTheHeapTheBridgeWasStartedWith() {
    // The shim's JVM: -Xmx64m. What is left holds an answer's outgrown buffer, the messages in flight, the one being
    // parsed and the small answers.
    long heap = 64L << 20;
    int limit = StdioBridge.answerLimit(heap);
    assertThat(limit).isEqualTo(16 << 20);
    long rest = limit / 2 + StdioBridge.IN_FLIGHT_BYTES + 20L * StdioBridge.MAX_LINE
        + (long) StdioBridge.MAX_IN_FLIGHT * StdioBridge.SMALL_ANSWER;
    assertThat(limit + rest).isLessThan(heap);
    // A native executable, or a JVM with a large heap: the bridge's own limit.
    assertThat(StdioBridge.answerLimit(Long.MAX_VALUE)).isEqualTo(StdioBridge.MAX_ANSWER);
    assertThat(StdioBridge.answerLimit(8L << 30)).isEqualTo(StdioBridge.MAX_ANSWER);
    assertThat(StdioBridge.size(limit)).isEqualTo("16 MiB");
    assertThat(StdioBridge.size(StdioBridge.SMALL_ANSWER)).isEqualTo("16 KiB");
  }

  @Test
  void anAnswerLargerThanTheBridgeReadsIsAnErrorWithTheRequestsIdNotACutAnswer() throws Exception {
    // As the bridge is started: an answer that declares more than 64 MiB. Nothing of it needs reading to refuse it.
    HttpServer http = endpoint((ex, id) -> {
      ex.getResponseHeaders().add("Content-Type", "application/json");
      ex.sendResponseHeaders(200, StdioBridge.MAX_ANSWER + 1L);
      byte[] chunk = new byte[64 * 1024];
      java.util.Arrays.fill(chunk, (byte) ' ');
      OutputStream body = ex.getResponseBody();
      for (long sent = 0; sent <= StdioBridge.MAX_ANSWER; sent += chunk.length) {
        body.write(chunk, 0, (int) Math.min(chunk.length, StdioBridge.MAX_ANSWER + 1L - sent));
      }
    });
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    try (FakeBroker broker = new FakeBroker(home, r -> issued(http.getAddress().getPort()))) {
      StdioBridge bridge = new StdioBridge("dev", GRANT, "cursor", BrokerClient.fromEnvironment(Map.of("GW_HOME",
          home.toString())), new PrintStream(out, true, StandardCharsets.UTF_8));
      bridge.handle("{\"jsonrpc\":\"2.0\",\"id\":\"big\",\"method\":\"tools/call\"}");
    } finally {
      http.stop(0);
    }
    assertThat(lines(out)).containsExactly("{\"jsonrpc\":\"2.0\",\"id\":\"big\",\"error\":{\"code\":-32603,"
        + "\"message\":\"The answer is larger than 64 MiB.\"}}");
  }

  @Test
  void anAnswerIsHeldUpToTheLimitWhetherItDeclaresItsLengthStreamsOrComesAsAnEvent() throws Exception {
    int limit = 32 * 1024;
    String fits = "f".repeat(limit - 100);
    String tooMuch = "m".repeat(limit);
    HttpServer http = endpoint((ex, id) -> {
      switch (String.valueOf(id)) {
        case "1" -> json(ex, result(id, fits), true);
        case "2" -> json(ex, result(id, tooMuch), true);
        case "3" -> json(ex, result(id, fits), false);
        case "4" -> json(ex, result(id, tooMuch), false);
        default -> {
          // A call that says something first: its progress, then its answer, as events.
          ex.getResponseHeaders().add("Content-Type", "text/event-stream");
          ex.sendResponseHeaders(200, 0);
          OutputStream body = ex.getResponseBody();
          body.write("event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\n"
              .getBytes(StandardCharsets.UTF_8));
          body.write("event: message\ndata: ".getBytes(StandardCharsets.UTF_8));
          body.write(result(id, String.valueOf(id).equals("5") ? fits : tooMuch));
          body.write("\n\n".getBytes(StandardCharsets.UTF_8));
        }
      }
    });
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    try (FakeBroker broker = new FakeBroker(home, r -> issued(http.getAddress().getPort()))) {
      StdioBridge bridge = bridge(out, limit);
      for (int id = 1; id <= 6; id++) {
        bridge.handle("{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"method\":\"tools/call\"}");
      }
    } finally {
      http.stop(0);
    }
    String refused = ",\"error\":{\"code\":-32603,\"message\":\"The answer is larger than 32 KiB.\"}}";
    String progress = "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}";
    assertThat(lines(out)).containsExactly(
        new String(result(1L, fits), StandardCharsets.UTF_8),
        "{\"jsonrpc\":\"2.0\",\"id\":2" + refused,
        new String(result(3L, fits), StandardCharsets.UTF_8),
        "{\"jsonrpc\":\"2.0\",\"id\":4" + refused,
        progress, new String(result(5L, fits), StandardCharsets.UTF_8),
        progress, "{\"jsonrpc\":\"2.0\",\"id\":6" + refused);
    // Every line is whole JSON: nothing that was cut reached the client.
    assertThat(lines(out)).allSatisfy(line -> assertThat(Json.parse(line)).isInstanceOf(Map.class));
  }

  @Test
  void aBodyIsReadInABufferOfItsDeclaredLengthAndRoomIsAskedForBeforeItGrows() throws IOException {
    byte[] body = "  {\"a\":\"é\"}\r\n".getBytes(StandardCharsets.UTF_8);
    List<Integer> asked = new ArrayList<>();
    ByteBuffer declared = StdioBridge.whole(new ByteArrayInputStream(body), body.length, 1024, asked::add);
    assertThat(declared.array()).hasSize(body.length);
    assertThat(asked).containsExactly(body.length);
    ByteBuffer stripped = StdioBridge.stripped(declared.array(), 0, declared.limit());
    assertThat(new String(stripped.array(), stripped.position(), stripped.remaining(), StandardCharsets.UTF_8))
        .isEqualTo("{\"a\":\"é\"}");
    assertThat(StdioBridge.stripped(" \n\t".getBytes(StandardCharsets.UTF_8), 0, 3).hasRemaining()).isFalse();

    // Without a declared length: grown as it is read, asked before each growth, and exactly the limit still fits.
    byte[] large = new byte[100_000];
    asked.clear();
    ByteBuffer grown = StdioBridge.whole(new ByteArrayInputStream(large), -1, large.length, asked::add);
    assertThat(grown.limit()).isEqualTo(large.length);
    assertThat(asked).isNotEmpty().isSorted().allMatch(bytes -> bytes <= large.length + 1);
    assertThatThrownBy(() -> StdioBridge.whole(new ByteArrayInputStream(large), -1, large.length - 1, bytes -> { }))
        .isInstanceOf(StdioBridge.TooLarge.class).hasMessage("The answer is larger than 97 KiB.");
    assertThatThrownBy(() -> StdioBridge.whole(new ByteArrayInputStream(large), large.length, large.length - 1,
        bytes -> { })).isInstanceOf(StdioBridge.TooLarge.class);
  }

  @Test
  void anEventsDataIsHeldOnceAndRoomIsGivenBackWhenItWasPassedOn() throws IOException {
    String big = "b".repeat(50_000);
    List<Integer> asked = new ArrayList<>();
    List<String> events = new ArrayList<>();
    StdioBridge.events(new ByteArrayInputStream((": keep\n\ndata: small\n\nevent: message\ndata: " + big
        + "\n\ndata: last").getBytes(StandardCharsets.UTF_8)), 60_000, asked::add, (bytes, from, to) -> {
          events.add(new String(bytes, from, to - from, StandardCharsets.UTF_8));
          asked.add(-1);
        });
    assertThat(events).containsExactly("small", big, "last");
    // Room for the large event is asked for before it is passed on (-1), and given back (0) right after.
    int small = asked.indexOf(-1);
    int passedOn = small + 1 + asked.subList(small + 1, asked.size()).indexOf(-1);
    assertThat(asked.subList(0, passedOn)).anyMatch(bytes -> bytes > StdioBridge.SMALL_ANSWER);
    assertThat(asked.get(passedOn + 1)).isZero();
    assertThat(asked.stream().filter(bytes -> bytes > 60_000)).isEmpty();

    // One event's data lines together count against the limit, as one long line does.
    assertThatThrownBy(() -> StdioBridge.events(new ByteArrayInputStream(("data: " + "a".repeat(40) + "\ndata: "
        + "b".repeat(40) + "\n\n").getBytes(StandardCharsets.UTF_8)), 64, bytes -> { }, (bytes, from, to) -> { }))
        .isInstanceOf(StdioBridge.TooLarge.class);
    assertThatThrownBy(() -> StdioBridge.events(new ByteArrayInputStream(("data: " + "a".repeat(100) + "\n\n")
        .getBytes(StandardCharsets.UTF_8)), 64, bytes -> { }, (bytes, from, to) -> { }))
        .isInstanceOf(StdioBridge.TooLarge.class);
  }

  /**
   * Beside the small answers the bridge holds one large answer at a time: while one is still coming in, another that
   * is already there in full waits, and is passed on once the first was.
   */
  @Test
  void onlyOneLargeAnswerIsHeldAtATime() throws Exception {
    byte[] first = result("first", "1".repeat(4 * StdioBridge.SMALL_ANSWER));
    byte[] second = result("second", "2".repeat(4 * StdioBridge.SMALL_ANSWER));
    CountDownLatch started = new CountDownLatch(1);
    CountDownLatch finish = new CountDownLatch(1);
    HttpServer http = endpoint((ex, id) -> {
      if (!"first".equals(id)) {
        json(ex, second, true);
        return;
      }
      ex.getResponseHeaders().add("Content-Type", "application/json");
      ex.sendResponseHeaders(200, first.length);
      ex.getResponseBody().write(first, 0, first.length / 2);
      ex.getResponseBody().flush();
      started.countDown();
      try {
        finish.await(30, TimeUnit.SECONDS);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
      ex.getResponseBody().write(first, first.length / 2, first.length - first.length / 2);
    });
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    try (FakeBroker broker = new FakeBroker(home, r -> issued(http.getAddress().getPort()));
        var pool = Executors.newVirtualThreadPerTaskExecutor()) {
      StdioBridge bridge = bridge(out, StdioBridge.MAX_ANSWER);
      pool.submit(() -> bridge.handle("{\"jsonrpc\":\"2.0\",\"id\":\"first\",\"method\":\"tools/call\"}"));
      assertThat(started.await(20, TimeUnit.SECONDS)).isTrue();
      Thread.sleep(300);
      pool.submit(() -> bridge.handle("{\"jsonrpc\":\"2.0\",\"id\":\"second\",\"method\":\"tools/call\"}"));
      Thread.sleep(700);
      assertThat(lines(out)).as("the second answer waits for the first").isEmpty();
      finish.countDown();
    } finally {
      finish.countDown();
      http.stop(0);
    }
    assertThat(lines(out)).containsExactly(new String(first, StandardCharsets.UTF_8),
        new String(second, StandardCharsets.UTF_8));
  }

  @Test
  void whatTheBridgeWritesIsUtf8WhateverTheStreamPrintsTextIn() throws Exception {
    HttpServer http = endpoint((ex, id) -> json(ex, result(id, "café ✓"), true));
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    try (FakeBroker broker = new FakeBroker(home, r -> issued(http.getAddress().getPort()))) {
      StdioBridge bridge = new StdioBridge("dev", GRANT, "cursor", BrokerClient.fromEnvironment(Map.of("GW_HOME",
          home.toString())), new PrintStream(out, true, StandardCharsets.US_ASCII));
      bridge.handle("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\"}");
      bridge.tooLong("{\"id\":\"é\",\"params\":\"".getBytes(StandardCharsets.UTF_8), new PrintStream(
          new ByteArrayOutputStream()));
    } finally {
      http.stop(0);
    }
    assertThat(lines(out)).containsExactly("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"text\":\"café ✓\"}}",
        "{\"jsonrpc\":\"2.0\",\"id\":\"é\",\"error\":{\"code\":-32600,\"message\":\"The message is larger than 1 MiB, "
            + "the most GateRook takes.\"}}");
  }
}
