package com.gaterook.core.invocation;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.Env;
import com.gaterook.connector.api.ExecContext;
import com.gaterook.connector.api.Limits;
import com.gaterook.core.connectors.CallContext;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/** Rate limits, bulkhead, circuit breaker and deadline of tool calls (ARCHITECTURE.md §5 steps 5 and 9). */
class ToolGuardTest {

  private static final Limits LIMITS = new Limits(1000, 1000, 512 * 1024, 256 * 1024, 256 * 1024, 64 * 1024, 8192,
      Duration.ofSeconds(5), Duration.ofSeconds(30), Duration.ofSeconds(10), Duration.ofDays(7));

  private final ToolGuard guard = new ToolGuard(Duration.ofMillis(300));

  @AfterEach
  void stop() {
    guard.destroy();
  }

  /** The guard never touches handles; the context only insists on having a codec. */
  private static final ExecContext.HandleCodec NO_HANDLES = new ExecContext.HandleCodec() {
    @Override
    public String seal(String purpose, JsonNode payload, Duration ttl) {
      throw new UnsupportedOperationException();
    }

    @Override
    public Optional<JsonNode> open(String purpose, String handle) {
      return Optional.empty();
    }
  };

  private static void awaitQuietly(CountDownLatch latch) {
    try {
      latch.await(5, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  private static CallContext ctx() {
    return CallContext.builder("tc_1", Env.DEV, LIMITS, Clock.systemUTC()).handles(NO_HANDLES).build();
  }

  @Test
  void oneControlCallCanRunWhileEveryOrdinarySlotIsOccupied() throws Exception {
    var entered = new CountDownLatch(1);
    var release = new CountDownLatch(1);
    var timeout = Duration.ofSeconds(3);
    try (var workers = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
      var ordinary = workers.submit(() -> guard.run("saturated", "db", 1, timeout, ctx(), () -> {
        entered.countDown();
        awaitQuietly(release);
        return true;
      }));
      try {
        assertThat(entered.await(1, TimeUnit.SECONDS)).isTrue();
        assertThatThrownBy(() -> guard.run("saturated", "db", 1, timeout, ctx(), () -> "another read"))
            .isInstanceOf(ConnectorException.class);
        assertThat(guard.run("saturated", "db", 1, timeout, null, true, ctx(), () -> "cancel")).isEqualTo("cancel");
      } finally {
        release.countDown();
      }
      assertThat(ordinary.get(2, TimeUnit.SECONDS)).isTrue();
    }
  }

  @Test
  void ratesArePerPrincipalAndPerPrincipalAndTool() {
    for (int i = 0; i < 3; i++) {
      assertThat(guard.admit("tok_a", "sql_query", 5, 3).allowed()).isTrue();
    }
    ToolGuard.Admission perTool = guard.admit("tok_a", "sql_query", 5, 3);
    assertThat(perTool.allowed()).isFalse();
    assertThat(perTool.scope()).isEqualTo("tool");
    assertThat(perTool.retryAfterMs()).isPositive().isLessThanOrEqualTo(60_000);
    assertThat(guard.admit("tok_a", "sql_execute", 5, 3).allowed()).as("another tool").isTrue();
    // The principal's own permits ran out on the refused per-tool call too: 5 taken.
    ToolGuard.Admission perPrincipal = guard.admit("tok_a", "logs_query", 5, 3);
    assertThat(perPrincipal.allowed()).isFalse();
    assertThat(perPrincipal.scope()).isEqualTo("principal");
    assertThat(guard.admit("tok_b", "sql_query", 5, 3).allowed()).as("another principal").isTrue();

    guard.forgetPrincipal("tok_a");
    assertThat(guard.admit("tok_a", "sql_query", 5, 3).allowed()).as("a fresh start after revocation").isTrue();
  }

  @Test
  void aCallUnderALooserLimitNeverLiftsAStricterOne() {
    // An endpoint's limit of 2 per token, and a core tool (approval_status polls) under the environment's 120.
    assertThat(guard.admit("tok_a", "sql_execute", 2, 100).allowed()).isTrue();
    assertThat(guard.admit("tok_a", "sql_execute", 2, 100).allowed()).isTrue();
    assertThat(guard.admit("tok_a", "\0approval_status", 120, 120).allowed()).isTrue();
    assertThat(guard.admit("tok_a", "sql_query", 2, 100).allowed()).as("the endpoint's 2 are used").isFalse();
  }

  @Test
  void aCallPastItsDeadlineIsCancelled() {
    CallContext ctx = ctx();
    AtomicBoolean interrupted = new AtomicBoolean();
    assertThatThrownBy(() -> guard.run("cn_slow", "slow-db", 4, Duration.ofMillis(200), ctx, () -> {
      try {
        Thread.sleep(5_000);
      } catch (InterruptedException e) {
        interrupted.set(true);
      }
      return "late";
    })).isInstanceOfSatisfying(ConnectorException.class, e -> {
      assertThat(e.kind()).isEqualTo(ConnectorException.Kind.TIMEOUT);
      assertThat(e.getMessage()).isEqualTo("No answer from slow-db within 0.2 s.");
    });
    assertThat(ctx.cancelled()).isTrue();
  }

  @Test
  void aReadyShareGetsOnlyItsExecutionTime() {
    CallContext call = ctx();
    var executionStarted = new AtomicBoolean();
    var release = new CountDownLatch(1);
    try {
      assertThatThrownBy(() -> guard.runWithSetup("ready", "share", 1, Duration.ofSeconds(5),
          Duration.ofMillis(150), call, () -> null, () -> {
            executionStarted.set(true);
            awaitQuietly(release);
            return "late";
          })).isInstanceOfSatisfying(ConnectorException.class, e -> {
            assertThat(e.kind()).isEqualTo(ConnectorException.Kind.TIMEOUT);
            assertThat(e.getMessage()).contains("No answer from share");
          });
      assertThat(executionStarted).isTrue();
      assertThat(call.cancelled()).isTrue();
      assertThat(guard.metrics("ready").getNumberOfFailedCalls()).isEqualTo(1);
    } finally {
      release.countDown();
    }
  }

  @Test
  void setupThatReturnsAfterItsDeadlineCannotExecute() throws Exception {
    var release = new CountDownLatch(1);
    var executed = new AtomicBoolean();
    try {
      assertThatThrownBy(() -> guard.runWithSetup("late", "share", 1, Duration.ofMillis(150),
          Duration.ofSeconds(5), ctx(), () -> {
            awaitQuietly(release);
            // A connector may consume its interrupt and return normally while unwinding.
            Thread.interrupted();
            return null;
          }, () -> executed.getAndSet(true))).isInstanceOfSatisfying(ConnectorException.class,
              e -> assertThat(e.kind()).isEqualTo(ConnectorException.Kind.RESOURCE_UNAVAILABLE));
    } finally {
      release.countDown();
    }
    // Acquiring the same place proves that the timed-out worker has finished as well.
    guard.runWithSetup("late", "share", 1, Duration.ofSeconds(2), Duration.ofSeconds(2), ctx(), () -> null, () -> 1);
    assertThat(executed).isFalse();
    assertThat(guard.metrics("late").getNumberOfSuccessfulCalls()).isEqualTo(1);
  }

  @Test
  void cancellingSetupInterruptsTheWorkerAndPreventsExecution() throws Exception {
    CallContext call = ctx();
    var entered = new CountDownLatch(1);
    var interrupted = new CountDownLatch(1);
    var release = new CountDownLatch(1);
    var executed = new AtomicBoolean();
    try (var workers = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
      var outcome = workers.submit(() -> guard.runWithSetup("cancel", "share", 1, Duration.ofSeconds(10),
          Duration.ofSeconds(1), call, () -> {
            entered.countDown();
            try {
              release.await();
            } catch (InterruptedException e) {
              interrupted.countDown();
            }
            return null;
          }, () -> executed.getAndSet(true)));
      try {
        assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
        call.cancel();
        assertThatThrownBy(() -> outcome.get(2, TimeUnit.SECONDS)).cause().isInstanceOfSatisfying(
            ConnectorException.class, e -> assertThat(e.kind()).isEqualTo(ConnectorException.Kind.RESOURCE_UNAVAILABLE));
        assertThat(interrupted.await(2, TimeUnit.SECONDS)).isTrue();
      } finally {
        release.countDown();
      }
    }
    guard.runWithSetup("cancel", "share", 1, Duration.ofSeconds(2), Duration.ofSeconds(2), ctx(), () -> null, () -> 1);
    assertThat(executed).isFalse();
    assertThat(guard.metrics("cancel").getNumberOfBufferedCalls()).isEqualTo(1);
  }

  @Test
  void aTimeoutCountsOnceWhateverTheCancelledCallDoesThen() throws Exception {
    // One connector maps the interrupt to TIMEOUT (a second failure, if both sides recorded: the breaker would open at
    // the second timeout), one ignores it and answers (a success each): 4 successes and 3 timeouts are 43 % failures,
    // below the 50 % that opens the breaker.
    for (boolean mapsInterrupt : List.of(true, false)) {
      String id = mapsInterrupt ? "cn_maps" : "cn_ignores";
      for (int i = 0; i < 4; i++) {
        assertThat(guard.run(id, id, 4, Duration.ofSeconds(5), ctx(), () -> "ok")).isEqualTo("ok");
      }
      CountDownLatch ended = new CountDownLatch(3);
      for (int i = 0; i < 3; i++) {
        assertThatThrownBy(() -> guard.run(id, id, 4, Duration.ofMillis(50), ctx(), () -> {
          try {
            Thread.sleep(5_000);
            return "late";
          } catch (InterruptedException e) {
            if (mapsInterrupt) {
              throw ConnectorException.timeout("interrupted");
            }
            return "answered anyway";
          } finally {
            ended.countDown();
          }
        })).isInstanceOfSatisfying(ConnectorException.class,
            e -> assertThat(e.kind()).isEqualTo(ConnectorException.Kind.TIMEOUT));
      }
      assertThat(ended.await(5, TimeUnit.SECONDS)).as("every cancelled call ended").isTrue();
      Thread.sleep(50);
      CircuitBreaker.Metrics metrics = guard.metrics(id);
      assertThat(metrics.getNumberOfFailedCalls()).as(id).isEqualTo(3);
      assertThat(metrics.getNumberOfSuccessfulCalls()).as(id).isEqualTo(4);
      assertThat(guard.state(id)).as(id).isEqualTo(CircuitBreaker.State.CLOSED);
    }
  }

  @Test
  void theBulkheadRefusesCallsBeyondTheConnectionsLimit() throws Exception {
    CountDownLatch running = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    Thread first = Thread.ofVirtual().start(() -> {
      try {
        guard.run("cn_busy", "busy-db", 1, Duration.ofSeconds(5), ctx(), () -> {
          running.countDown();
          try {
            release.await(5, TimeUnit.SECONDS);
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
          }
          return "ok";
        });
      } catch (ConnectorException e) {
        throw new AssertionError(e);
      }
    });
    assertThat(running.await(5, TimeUnit.SECONDS)).isTrue();
    assertThatThrownBy(() -> guard.run("cn_busy", "busy-db", 1, Duration.ofSeconds(5), ctx(), () -> "second"))
        .isInstanceOfSatisfying(ConnectorException.class, e -> {
          assertThat(e.kind()).isEqualTo(ConnectorException.Kind.RESOURCE_UNAVAILABLE);
          assertThat(e.getMessage()).contains("busy-db is busy: 1 calls are running");
        });
    release.countDown();
    first.join();
    assertThat(guard.run("cn_busy", "busy-db", 1, Duration.ofSeconds(5), ctx(), () -> "third")).isEqualTo("third");
  }

  @Test
  void queuedCallsWaitTheirTurnInTheOrderTheyCame() throws Exception {
    CountDownLatch release = new CountDownLatch(1);
    CountDownLatch running = new CountDownLatch(1);
    List<String> order = new java.util.concurrent.CopyOnWriteArrayList<>();
    List<Thread> threads = new java.util.ArrayList<>();
    // One place, so the order in which calls get it is the order in which they run.
    threads.add(Thread.ofVirtual().start(() -> {
      try {
        guard.run("cn_queue", "share", 1, Duration.ofSeconds(10), Duration.ofSeconds(5), ctx(), () -> {
          running.countDown();
          awaitQuietly(release);
          order.add("holder");
          return "holder";
        });
      } catch (Exception e) {
        throw new AssertionError(e);
      }
    }));
    assertThat(running.await(5, TimeUnit.SECONDS)).isTrue();
    // Six more while the place is taken: each waits for it instead of being refused, and gets it in turn.
    for (int i = 0; i < 6; i++) {
      String name = "queued-" + i;
      threads.add(Thread.ofVirtual().start(() -> {
        try {
          guard.run("cn_queue", "share", 1, Duration.ofSeconds(10), Duration.ofSeconds(5), ctx(), () -> {
            order.add(name);
            return name;
          });
        } catch (Exception e) {
          throw new AssertionError(e);
        }
      }));
      Thread.sleep(50);
    }
    Thread.sleep(300);
    assertThat(order).as("nothing queued ran while the place was taken").isEmpty();
    release.countDown();
    for (Thread t : threads) {
      t.join(5000);
    }
    assertThat(order).containsExactly("holder", "queued-0", "queued-1", "queued-2", "queued-3", "queued-4",
        "queued-5");
  }

  @Test
  void aQueuedCallIsToldItIsBusyOnlyWhenItsWaitIsOver() throws Exception {
    CountDownLatch running = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    Thread first = Thread.ofVirtual().start(() -> {
      try {
        guard.run("cn_wait", "share", 1, Duration.ofSeconds(10), Duration.ofSeconds(5), ctx(), () -> {
          running.countDown();
          awaitQuietly(release);
          return "ok";
        });
      } catch (Exception e) {
        throw new AssertionError(e);
      }
    });
    assertThat(running.await(5, TimeUnit.SECONDS)).isTrue();
    long started = System.nanoTime();
    assertThatThrownBy(() -> guard.run("cn_wait", "share", 1, Duration.ofSeconds(10), Duration.ofMillis(700), ctx(),
        () -> "second")).isInstanceOfSatisfying(ConnectorException.class, e -> {
          assertThat(e.kind()).isEqualTo(ConnectorException.Kind.RESOURCE_UNAVAILABLE);
          assertThat(e.getMessage()).contains("share is busy: 1 calls are running");
        });
    assertThat(Duration.ofNanos(System.nanoTime() - started)).isGreaterThanOrEqualTo(Duration.ofMillis(650));
    release.countDown();
    first.join();
    // A call that never had a place counted for nothing: the breaker saw one success.
    assertThat(guard.metrics("cn_wait").getNumberOfBufferedCalls()).isEqualTo(1);
  }

  @Test
  void aQueueWaitLeavesTheCallTimeToSayItIsBusy() {
    assertThat(ToolGuard.queueWait(Duration.ofSeconds(30))).isEqualTo(Duration.ofSeconds(15));
    assertThat(ToolGuard.queueWait(Duration.ofSeconds(10))).isEqualTo(Duration.ofSeconds(8));
    assertThat(ToolGuard.queueWait(Duration.ofSeconds(1))).isEqualTo(Duration.ofMillis(200));
  }

  @Test
  void onlyUnavailabilityAndTimeoutsTripTheBreaker() throws Exception {
    for (int i = 0; i < 10; i++) {
      assertThatThrownBy(() -> guard.run("cn_bad", "bad-input-db", 4, Duration.ofSeconds(5), ctx(), () -> {
        throw ConnectorException.badInput("syntax error");
      })).isInstanceOfSatisfying(ConnectorException.class,
          e -> assertThat(e.kind()).isEqualTo(ConnectorException.Kind.BAD_INPUT));
    }
    assertThat(guard.state("cn_bad")).as("an agent's bad SQL is not the database failing")
        .isEqualTo(CircuitBreaker.State.CLOSED);

    for (int i = 0; i < 5; i++) {
      assertThatThrownBy(() -> guard.run("cn_down", "down-db", 4, Duration.ofSeconds(5), ctx(), () -> {
        throw ConnectorException.unavailable("connection refused", null);
      })).isInstanceOf(ConnectorException.class);
    }
    assertThat(guard.state("cn_down")).isEqualTo(CircuitBreaker.State.OPEN);
    assertThatThrownBy(() -> guard.run("cn_down", "down-db", 4, Duration.ofSeconds(5), ctx(), () -> "never"))
        .isInstanceOfSatisfying(ConnectorException.class, e -> {
          assertThat(e.kind()).isEqualTo(ConnectorException.Kind.RESOURCE_UNAVAILABLE);
          assertThat(e.getMessage()).contains("down-db keeps failing");
        });

    // After the open period one call goes through; its success closes the breaker.
    Thread.sleep(400);
    assertThat(guard.run("cn_down", "down-db", 4, Duration.ofSeconds(5), ctx(), () -> "back")).isEqualTo("back");
    assertThat(guard.state("cn_down")).isEqualTo(CircuitBreaker.State.CLOSED);

    guard.forget("cn_down");
    assertThat(guard.state("cn_down")).isEqualTo(CircuitBreaker.State.CLOSED);
  }

  @Test
  void anUnexpectedExceptionIsAnInternalError() {
    assertThatThrownBy(() -> guard.run("cn_x", "x", 4, Duration.ofSeconds(5), ctx(), () -> {
      throw new IllegalStateException("bug");
    })).isInstanceOfSatisfying(ConnectorException.class, e -> {
      assertThat(e.kind()).isEqualTo(ConnectorException.Kind.INTERNAL);
      assertThat(e.getMessage()).isEqualTo("Internal error in the connector");
    });
    assertThat(ToolGuard.countsForBreaker(ConnectorException.timeout("t"))).isTrue();
    assertThat(ToolGuard.countsForBreaker(ConnectorException.denied("d"))).isFalse();
    assertThat(ToolGuard.countsForBreaker(new java.util.concurrent.TimeoutException())).isTrue();
  }
}
