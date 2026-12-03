package com.gaterook.core.invocation;

import com.gaterook.connector.api.ConnectorException;
import com.gaterook.core.connectors.CallContext;
import io.github.resilience4j.bulkhead.Bulkhead;
import io.github.resilience4j.bulkhead.BulkheadConfig;
import io.github.resilience4j.bulkhead.BulkheadFullException;
import io.github.resilience4j.circuitbreaker.CallNotPermittedException;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import io.github.resilience4j.circuitbreaker.CircuitBreakerConfig;
import io.github.resilience4j.ratelimiter.RateLimiter;
import io.github.resilience4j.ratelimiter.RateLimiterConfig;
import io.github.resilience4j.ratelimiter.internal.AtomicRateLimiter;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.FutureTask;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Component;

/**
 * What protects resources and the core from a call (ARCHITECTURE.md A15, §5 steps 5 and 10; report 14 §7.4), with
 * Resilience4j core modules used programmatically (its annotations can't key on a connection):
 * <ul>
 *   <li>rate limits per principal (120/min, prod 60) and per principal × tool (30/min, prod 20), from the policy;</li>
 *   <li>a semaphore bulkhead per connection ({@code Connector.maxConcurrency()}, wait ≤ 200 ms) — fine on virtual
 *       threads; a connection whose calls queue ({@link #queueWait}: a teammate's share, whose first calls wait for
 *       the session between the two computers) gives its places in the order the calls came, each call waiting up to
 *       its own queue time;</li>
 *   <li>a circuit breaker per connection that counts only {@code RESOURCE_UNAVAILABLE} and {@code TIMEOUT}: a SQL
 *       syntax error says nothing about the database's health, and is <em>ignored</em>, not counted as a success
 *       (Resilience4j records an exception it doesn't count as a success unless told to ignore it);</li>
 *   <li>the deadline: the call runs on a virtual thread and {@code Future.get} waits until it; then the thread is
 *       interrupted, the connector's {@code onCancel} callbacks run and the call is a timeout.</li>
 * </ul>
 * Not transactional and holds no database connection: the wait for the resource must never pin one (§5).
 */
@Component
public class ToolGuard implements DisposableBean {

  /**
   * The answer of {@link #admit}: allowed, or refused with when to try again.
   *
   * @param principalCalls calls of the principal in the current minute, this one included (the audit's "14 of 120
   *                       calls per minute"); 0 when refused before it was counted
   * @param toolCalls      the same for the principal × tool
   */
  public record Admission(boolean allowed, long retryAfterMs, String scope, int principalCalls, int toolCalls) {

    public Admission(boolean allowed, long retryAfterMs, String scope) {
      this(allowed, retryAfterMs, scope, 0, 0);
    }
  }

  /** A connector call: may throw what the connector throws. */
  @FunctionalInterface
  public interface ConnectorCall<T> {
    T call() throws ConnectorException;
  }

  static final Duration BULKHEAD_WAIT = Duration.ofMillis(200);
  /** The longest a queued call waits for a place, and what it leaves of its own time for saying it is busy. */
  static final Duration QUEUE_MOST = Duration.ofSeconds(15);
  static final Duration QUEUE_MARGIN = Duration.ofSeconds(2);

  /** The places of a connection whose calls queue: as many as its limit, given in the order calls came. */
  private record Places(int limit, Semaphore semaphore) {}

  /** A queued call found no place in its time: it never reached the resource. */
  private static final class NoPlace extends Exception {
    private static final long serialVersionUID = 1L;

    NoPlace() {
      super(null, null, false, false);
    }
  }

  private final CircuitBreakerConfig breakerConfig;
  private final Map<String, CircuitBreaker> breakers = new ConcurrentHashMap<>();
  private final Map<String, Bulkhead> bulkheads = new ConcurrentHashMap<>();
  private final Map<String, Bulkhead> queryControl = new ConcurrentHashMap<>();
  private final Map<String, Places> queues = new ConcurrentHashMap<>();
  private final Map<String, RateLimiter> limiters = new ConcurrentHashMap<>();
  private final ExecutorService calls = Executors.newThreadPerTaskExecutor(
      Thread.ofVirtual().name("tool-call-", 0).factory());

  public ToolGuard() {
    this(Duration.ofSeconds(30));
  }

  /** @param openFor how long a tripped breaker refuses calls before it lets one through (tests shorten it) */
  ToolGuard(Duration openFor) {
    this.breakerConfig = CircuitBreakerConfig.custom()
        .slidingWindowType(CircuitBreakerConfig.SlidingWindowType.COUNT_BASED)
        .slidingWindowSize(20)
        .minimumNumberOfCalls(5)
        .failureRateThreshold(50)
        .waitDurationInOpenState(openFor)
        .permittedNumberOfCallsInHalfOpenState(1)
        .recordException(ToolGuard::countsForBreaker)
        .ignoreException(e -> !countsForBreaker(e))
        .build();
  }

  static boolean countsForBreaker(Throwable e) {
    return e instanceof ConnectorException ce ? ce.countsForCircuitBreaker() : e instanceof TimeoutException;
  }

  // ── Rate limits ─────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * One call of {@code principalId} to {@code tool}: takes a permit from both limiters or refuses (step 5, before
   * anything else runs). The limits come from the environment's policy and may change between calls.
   */
  public Admission admit(String principalId, String tool, int perPrincipal, int perTool) {
    // One limiter per limit: a call under another limit (a tool's override) never resets this one's budget.
    Admission p = take("p\0" + principalId + "\0" + Math.max(1, perPrincipal), perPrincipal, "principal");
    if (!p.allowed()) {
      return p;
    }
    Admission t = take("t\0" + principalId + "\0" + tool, perTool, "tool");
    return t.allowed() ? new Admission(true, 0, null, p.principalCalls(), t.principalCalls()) : t;
  }

  /** One permit of {@code key}'s limiter; an allowed answer says in {@code principalCalls} how many it gave. */
  private Admission take(String key, int perMinute, String scope) {
    int limit = Math.max(1, perMinute);
    RateLimiter limiter = limiters.computeIfAbsent(key, k -> RateLimiter.of(k, RateLimiterConfig.custom()
        .limitForPeriod(limit).limitRefreshPeriod(Duration.ofMinutes(1)).timeoutDuration(Duration.ZERO).build()));
    if (limiter.getRateLimiterConfig().getLimitForPeriod() != limit) {
      limiter.changeLimitForPeriod(limit);
    }
    if (limiter.acquirePermission()) {
      int used = Math.max(1, limit - Math.max(0, limiter.getMetrics().getAvailablePermissions()));
      return new Admission(true, 0, null, used, 0);
    }
    long wait = 60_000;
    if (limiter.getMetrics() instanceof AtomicRateLimiter.AtomicRateLimiterMetrics m && m.getNanosToWait() > 0) {
      wait = TimeUnit.NANOSECONDS.toMillis(m.getNanosToWait()) + 1;
    }
    return new Admission(false, wait, scope);
  }

  /** A principal was revoked: its limiters go, so the registry doesn't grow forever. */
  public void forgetPrincipal(String principalId) {
    // Exactly this principal's: tok_a must not take tok_ab's limiters with it.
    limiters.keySet().removeIf(k -> k.startsWith("p\0" + principalId + "\0")
        || k.startsWith("t\0" + principalId + "\0"));
  }

  // ── Calls ───────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Runs {@code call} on {@code connectionId} under its bulkhead and circuit breaker until {@code timeout}.
   *
   * <p>The breaker records each call exactly once. Whoever settles it first records it: the call when it ends (an
   * outcome after the deadline counts as the timeout the caller was told about), or the caller when the deadline
   * passes while the call still runs; the other side then records nothing. A cancelled call that maps the interrupt
   * to {@code TIMEOUT} doesn't add a second failure, one that ignores it doesn't add a success. A call that never got
   * past the bulkhead never reached the resource and isn't recorded at all.
   *
   * @param ctx the call's context: cancelled when the deadline passes
   * @throws ConnectorException what the connector threw; {@code RESOURCE_UNAVAILABLE} when the connection is busy or
   *     its breaker is open; {@code TIMEOUT} when the deadline passed
   */
  public <T> T run(String connectionId, String connectionName, int maxConcurrency, Duration timeout, CallContext ctx,
      ConnectorCall<T> call) throws ConnectorException {
    return run(connectionId, connectionName, maxConcurrency, timeout, null, ctx, call);
  }

  /**
   * How long a call of {@code timeout} waits for a place on a connection whose calls queue: at most
   * {@link #QUEUE_MOST}, and {@link #QUEUE_MARGIN} less than its own time, so that it is told it is busy before its
   * deadline would end it. Never less than an ordinary call waits.
   */
  public static Duration queueWait(Duration timeout) {
    Duration left = timeout.minus(QUEUE_MARGIN);
    Duration wait = left.compareTo(QUEUE_MOST) < 0 ? left : QUEUE_MOST;
    return wait.compareTo(BULKHEAD_WAIT) < 0 ? BULKHEAD_WAIT : wait;
  }

  /**
   * {@link #run(String, String, int, Duration, CallContext, ConnectorCall)} where a call that finds every place taken
   * waits its turn for up to {@code queueWait} ({@code null}: the ordinary 200 ms), in the order calls came.
   */
  public <T> T run(String connectionId, String connectionName, int maxConcurrency, Duration timeout,
      Duration queueWait, CallContext ctx, ConnectorCall<T> call) throws ConnectorException {
    return run(connectionId, connectionName, maxConcurrency, timeout, queueWait, false, ctx, call);
  }

  /** A local SQL connection has one bounded control request in addition to ordinary JDBC calls. */
  <T> T run(String connectionId, String connectionName, int maxConcurrency, Duration timeout, Duration queueWait,
      boolean control, CallContext ctx, ConnectorCall<T> call) throws ConnectorException {
    return run(connectionId, connectionName, maxConcurrency, timeout, queueWait, control, ctx, null, call);
  }

  /** A peer call holds one place from connection setup through execution. Waiting for the place uses setup time. */
  <T> T runWithSetup(String connectionId, String connectionName, int maxConcurrency, Duration setupTimeout,
      Duration timeout, CallContext ctx, ConnectorCall<Void> setup, ConnectorCall<T> call) throws ConnectorException {
    return run(connectionId, connectionName, maxConcurrency, timeout, setupTimeout, false, ctx,
        new Setup(setup, setupTimeout), call);
  }

  private <T> T run(String connectionId, String connectionName, int maxConcurrency, Duration timeout,
      Duration queueWait, boolean control, CallContext ctx, Setup setup, ConnectorCall<T> call) throws ConnectorException {
    CircuitBreaker breaker = breakers.computeIfAbsent(connectionId, id -> CircuitBreaker.of(id, breakerConfig));
    long timeoutNanos = Math.max(1, timeout.toMillis()) * 1_000_000L;
    long submitted = System.nanoTime();
    Settlement settlement = new Settlement();
    Callable<T> recorded = () -> {
      breaker.acquirePermission();
      long started = System.nanoTime();
      if (!settlement.start(started)) {
        // The deadline passed while this waited for the bulkhead: nothing reached the resource.
        breaker.releasePermission();
        throw new CancellationException("past the deadline");
      }
      try {
        if (setup != null) setup.prepare(connectionName, ctx, timeoutNanos);
        T result = call.call();
        long deadline = setup == null ? submitted + timeoutNanos : setup.deadline();
        if (setup != null && System.nanoTime() - deadline >= 0) throw timedOut(connectionName, timeout);
        if (settlement.settle()) {
          if (System.nanoTime() - deadline > 0) {
            breaker.onError(System.nanoTime() - started, TimeUnit.NANOSECONDS, new TimeoutException());
          } else {
            breaker.onSuccess(System.nanoTime() - started, TimeUnit.NANOSECONDS);
          }
        }
        return result;
      } catch (Throwable t) {
        if (settlement.settle()) {
          long deadline = setup == null ? submitted + timeoutNanos : setup.deadline();
          Throwable outcome = System.nanoTime() - deadline > 0 ? new TimeoutException() : t;
          breaker.onError(System.nanoTime() - started, TimeUnit.NANOSECONDS, outcome);
        }
        throw t;
      }
    };
    Callable<T> placed;
    if (queueWait == null) {
      Bulkhead capacity = control ? queryControl.computeIfAbsent(connectionId, id -> Bulkhead.of(id + "-query-control",
          BulkheadConfig.custom().maxConcurrentCalls(1).maxWaitDuration(BULKHEAD_WAIT).build()))
          : bulkhead(connectionId, maxConcurrency);
      placed = Bulkhead.decorateCallable(capacity, recorded);
    } else {
      Semaphore places = places(connectionId, maxConcurrency);
      long waitNanos = queueWait.toNanos();
      placed = () -> {
        if (!places.tryAcquire(waitNanos, TimeUnit.NANOSECONDS)) {
          throw new NoPlace();
        }
        try {
          return recorded.call();
        } finally {
          places.release();
        }
      };
    }
    FutureTask<T> future = new FutureTask<>(placed) {
      @Override protected void done() {
        // Refusal, failure or cancellation before execution also wakes the caller waiting for setup.
        if (setup != null) setup.executionStarted.complete(false);
      }
    };
    if (setup != null && ctx != null) {
      ctx.onCancel(() -> {
        setup.executionStarted.complete(false);
        if (settlement.settleUnfinished()) breaker.releasePermission();
        future.cancel(true);
      });
    }
    calls.execute(future);
    try {
      if (setup != null) return setup.await(future);
      return future.get(Math.max(1, timeout.toMillis()), TimeUnit.MILLISECONDS);
    } catch (TimeoutException e) {
      if (settlement.settleUnfinished()) {
        breaker.onError(System.nanoTime() - settlement.startedAt(), TimeUnit.NANOSECONDS, e);
      }
      future.cancel(true);
      if (ctx != null) {
        ctx.cancel();
      }
      if (setup != null && !setup.started()) throw setup.timedOut(connectionName);
      throw timedOut(connectionName, timeout);
    } catch (InterruptedException e) {
      if (setup != null) setup.executionStarted.complete(false);
      if (settlement.settleUnfinished()) {
        // Not the resource's fault: its permission goes back without a verdict.
        breaker.releasePermission();
      }
      future.cancel(true);
      if (ctx != null) {
        ctx.cancel();
      }
      Thread.currentThread().interrupt();
      if (setup != null && !setup.started()) throw setupCancelled(connectionName);
      throw new ConnectorException(ConnectorException.Kind.INTERNAL, "The call was cancelled.", e);
    } catch (CancellationException e) {
      if (setup != null && !setup.started()) throw setupCancelled(connectionName);
      throw new ConnectorException(ConnectorException.Kind.INTERNAL, "The call was cancelled.", e);
    } catch (ExecutionException e) {
      Throwable cause = e.getCause();
      if (cause instanceof ConnectorException ce) {
        throw ce;
      }
      if (cause instanceof BulkheadFullException || cause instanceof NoPlace) {
        throw ConnectorException.unavailable(connectionName + " is busy: " + maxConcurrency + " calls are running. "
            + "Try again in a moment.", null);
      }
      if (cause instanceof CallNotPermittedException) {
        throw ConnectorException.unavailable(connectionName + " keeps failing, so calls are paused for a while. Try "
            + "again later.", null);
      }
      throw new ConnectorException(ConnectorException.Kind.INTERNAL, "Internal error in the connector", cause);
    }
  }

  private static ConnectorException timedOut(String name, Duration timeout) {
    return ConnectorException.timeout("No answer from " + name + " within " + seconds(timeout) + ".");
  }

  private static ConnectorException setupCancelled(String name) {
    return ConnectorException.unavailable("The call to " + name + " was cancelled before execution.", null);
  }

  /** Only the worker can start execution. A caller that gives up wins the same transition and prevents a late start. */
  private static final class Setup {
    final ConnectorCall<Void> prepare;
    final long setupBy;
    final CompletableFuture<Boolean> executionStarted = new CompletableFuture<>();
    private long executeBy;

    Setup(ConnectorCall<Void> prepare, Duration timeout) {
      this.prepare = prepare;
      this.setupBy = System.nanoTime() + timeout.toNanos();
    }

    void prepare(String name, CallContext ctx, long executionNanos) throws ConnectorException {
      if (System.nanoTime() - setupBy >= 0) throw timedOut(name);
      if (ctx != null && ctx.cancelled()) throw setupCancelled(name);
      try {
        prepare.call();
      } catch (ConnectorException e) {
        if (e.kind() == ConnectorException.Kind.TIMEOUT) throw timedOut(name);
        throw e;
      }
      long now = System.nanoTime();
      if (now - setupBy >= 0) throw timedOut(name);
      executeBy = now + executionNanos;
      if (Thread.currentThread().isInterrupted() || ctx != null && ctx.cancelled()
          || !executionStarted.complete(true)) throw setupCancelled(name);
    }

    boolean started() {
      return executionStarted.getNow(false);
    }

    long deadline() {
      return started() ? executeBy : setupBy;
    }

    ConnectorException timedOut(String name) {
      return ConnectorException.unavailable("The connection to " + name + " wasn't ready in time. Nothing ran.", null);
    }

    <T> T await(Future<T> result) throws ExecutionException, InterruptedException, TimeoutException {
      try {
        executionStarted.get(setupBy - System.nanoTime(), TimeUnit.NANOSECONDS);
      } catch (TimeoutException e) {
        // A setup that finished just as the wait ended may already have started the execution clock.
        if (executionStarted.complete(false)) throw e;
      }
      return started() ? result.get(executeBy - System.nanoTime(), TimeUnit.NANOSECONDS) : result.get();
    }
  }

  /**
   * Who records one call: waiting (not past the bulkhead yet), running, or settled. Each step is one compare-and-set,
   * so the call and its caller never both record it.
   */
  private static final class Settlement {
    private static final int WAITING = 0;
    private static final int RUNNING = 1;
    private static final int SETTLED = 2;
    private final AtomicInteger state = new AtomicInteger(WAITING);
    private volatile long startedAt;

    /** The call got its permission at {@code nanos}; false if the caller already gave up on it. */
    boolean start(long nanos) {
      startedAt = nanos;
      return state.compareAndSet(WAITING, RUNNING);
    }

    /** The call ended: true if it records its own outcome. */
    boolean settle() {
      return state.compareAndSet(RUNNING, SETTLED);
    }

    /**
     * The caller gives up: true if the call is still running, which the caller then records (it started at
     * {@link #startedAt}); false when it never started or already recorded itself.
     */
    boolean settleUnfinished() {
      if (state.compareAndSet(WAITING, SETTLED)) {
        return false;
      }
      return state.compareAndSet(RUNNING, SETTLED);
    }

    long startedAt() {
      return startedAt;
    }
  }

  private Bulkhead bulkhead(String connectionId, int maxConcurrency) {
    int limit = Math.max(1, maxConcurrency);
    Bulkhead b = bulkheads.computeIfAbsent(connectionId, id -> Bulkhead.of(id, BulkheadConfig.custom()
        .maxConcurrentCalls(limit).maxWaitDuration(BULKHEAD_WAIT).build()));
    if (b.getBulkheadConfig().getMaxConcurrentCalls() != limit) {
      b.changeConfig(BulkheadConfig.custom().maxConcurrentCalls(limit).maxWaitDuration(BULKHEAD_WAIT).build());
    }
    return b;
  }

  /** The places of a connection whose calls queue; a new limit starts new places. */
  private Semaphore places(String connectionId, int maxConcurrency) {
    int limit = Math.max(1, maxConcurrency);
    return queues.compute(connectionId, (id, p) -> p != null && p.limit() == limit ? p
        : new Places(limit, new Semaphore(limit, true))).semaphore();
  }

  /** The breaker's state of a connection ("calls paused"), {@code CLOSED} for one never called. */
  public CircuitBreaker.State state(String connectionId) {
    CircuitBreaker b = breakers.get(connectionId);
    return b == null ? CircuitBreaker.State.CLOSED : b.getState();
  }

  /** What the breaker of a connection counted (tests); {@code null} for one never called. */
  CircuitBreaker.Metrics metrics(String connectionId) {
    CircuitBreaker b = breakers.get(connectionId);
    return b == null ? null : b.getMetrics();
  }

  /** A connection changed or was removed: its breaker and bulkhead start fresh. */
  public void forget(String connectionId) {
    breakers.remove(connectionId);
    bulkheads.remove(connectionId);
    queryControl.remove(connectionId);
    queues.remove(connectionId);
  }

  private static String seconds(Duration d) {
    long ms = d.toMillis();
    return ms % 1000 == 0 ? (ms / 1000) + " s" : String.format(java.util.Locale.US, "%.1f s", ms / 1000.0);
  }

  @Override
  public void destroy() {
    calls.shutdownNow();
  }
}
