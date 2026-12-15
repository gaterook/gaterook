package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.PipedProcess;
import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.Taint;
import com.gaterook.plugin.protocol.FrameReader;
import com.gaterook.plugin.protocol.Gpp;
import com.gaterook.plugin.protocol.JsonRpcPeer;
import com.gaterook.plugin.protocol.JsonRpcPeer.Call;
import com.gaterook.plugin.protocol.JsonRpcPeer.Incoming;
import com.gaterook.plugin.protocol.JsonRpcPeer.PeerClosedException;
import com.gaterook.plugin.protocol.RpcException;
import java.io.IOException;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import java.util.function.Predicate;
import java.util.function.Supplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;

/**
 * What the ACP and Codex app-server sessions share: the agent's program in the worktree, the JSON-RPC conversation on
 * its standard input and output, one turn at a time, and the end of the program.
 *
 * <p>Everything the sink hears, except permissions and questions, goes through one ordered events thread: items, the
 * end of each turn, then the end of the program, never on the thread that reads the protocol. Permissions and
 * questions wait on the agent's request threads; the run's cancel withdraws them at once.
 */
abstract class JsonRpcAgentSession implements AgentSession {

  /** The largest frame either side writes or reads: images travel inline in ACP. */
  static final int MAX_FRAME_BYTES = 32 * 1024 * 1024;
  /** What of a tool's output goes into an item. */
  static final int MAX_OUTPUT = 4_000;
  static final Duration HANDSHAKE = Duration.ofSeconds(60);
  static final Duration SETUP = Duration.ofSeconds(120);
  static final Duration SHORT = Duration.ofSeconds(30);
  private static final Duration EXIT_WAIT = Duration.ofSeconds(2);

  private static final Logger log = LoggerFactory.getLogger(JsonRpcAgentSession.class);

  protected final Spec spec;
  protected final SessionSink sink;
  private final AgentProcessLauncher launcher;
  private final Masker masker = Masker.standard();
  /** The run's endpoint tokens: masked out of every log line and of what the session itself says. */
  private final Taint taint = new Taint();
  private final ExecutorService events;
  /** The events thread: what it reports goes to the sink at once, in order. */
  private volatile Thread eventsThread;
  private final Set<Ask> asks = ConcurrentHashMap.newKeySet();
  private final AtomicInteger turns = new AtomicInteger();
  private volatile PipedProcess process;
  private volatile JsonRpcPeer peer;
  private volatile Turn turn;
  private volatile boolean closing;
  private volatile boolean killed;
  private final AtomicBoolean ended = new AtomicBoolean();

  /** The turn in progress: it ends once, through {@link #endTurn}. */
  protected static final class Turn {
    final int number;
    final AtomicBoolean done = new AtomicBoolean();
    volatile boolean cancelled;

    final boolean reviewedBranchAction;

    Turn(int number, boolean reviewedBranchAction) {
      this.reviewedBranchAction = reviewedBranchAction;
      this.number = number;
    }
  }

  /** A permission or question waiting for the person; withdrawn when the turn stops. */
  private static final class Ask {
    final Object key;
    final CompletableFuture<Object> answer = new CompletableFuture<>();
    volatile Thread asker;

    Ask(Object key) {
      this.key = key;
    }
  }

  JsonRpcAgentSession(Spec spec, SessionSink sink, AgentProcessLauncher launcher) {
    this.spec = spec;
    this.sink = sink;
    this.launcher = launcher;
    spec.endpoints().forEach(e -> taint.add(e.token()));
    this.events = Executors.newSingleThreadExecutor(Thread.ofVirtual().name("agent-events-" + spec.runId()).factory());
  }

  // ── What a protocol adds ────────────────────────────────────────────────────────────────────────────────────

  /** A request of the agent, on its own virtual thread; unknown methods throw {@link #unknown}. */
  protected abstract Object onRequest(String method, JsonNode params, Incoming call) throws RpcException;

  /** A notification of the agent, on the events thread, in order. */
  protected abstract void onNotification(String method, JsonNode params);

  /**
   * A notification as it is read, before {@link #onNotification} handles it: a request the program sends after it
   * finds what this records, while the notification may still wait its turn. Keep it short; it must not block.
   */
  protected void received(String method, JsonNode params) {}

  // ── The program ─────────────────────────────────────────────────────────────────────────────────────────────

  /** Starts the agent's program in the worktree and the conversation with it. */
  protected final synchronized void startProgram() throws SessionException {
    if (closing) throw new SessionException("The run was stopped.");
    Map<String, String> env = new LinkedHashMap<>(spec.launchEnvironment());
    env.putAll(spec.agent().launchEnv());
    spec.agent().dropEnv().forEach(env::remove);
    try {
      process = launcher.startPiped(spec.program(), spec.agent().launchArgs(), spec.worktree(), env);
    } catch (IOException e) {
      throw new SessionException(name() + " couldn't start: " + clean(e.getMessage()), e);
    }
    peer = new JsonRpcPeer(process.stdout(), process.stdin(), new JsonRpcPeer.Handler() {
      @Override
      public Object handle(String method, JsonNode params, Incoming call) throws RpcException {
        try {
          return onRequest(method, params, call);
        } catch (RuntimeException e) {
          log.warn("Run {}: {} request {} failed: {}", spec.runId(), name(), method, clean(String.valueOf(e)));
          throw new RpcException(Gpp.INTERNAL_ERROR, "GateRook couldn't handle " + method);
        }
      }

      @Override
      public void notification(String method, JsonNode params) {
        received(method, params);
        later(() -> onNotification(method, params));
      }
    }, JsonRpcPeer.Options.defaults().name("agent-" + spec.runId()).maxFrameBytes(MAX_FRAME_BYTES)
        .writeTimeout(SHORT).strayLine(line -> log.debug("Run {}: {} wrote a line that isn't JSON-RPC: {}",
            spec.runId(), name(), clean(line)))).start();
    PipedProcess started = process;
    started.exited().whenComplete((code, e) -> Thread.ofVirtual().start(() -> programEnded(code)));
    peer.closed().whenComplete((cause, e) -> Thread.ofVirtual().start(() -> outputEnded(started, cause)));
  }

  /**
   * The agent's output ended or broke. A program that is exiting closes it first: it gets a moment to end on its
   * own, so its exit code is the one reported. One that goes on running, or sent a frame over the limit, is stopped.
   */
  private void outputEnded(PipedProcess started, Throwable cause) {
    if (!(cause instanceof FrameReader.FrameTooLarge)) {
      try {
        started.exited().get(EXIT_WAIT.toMillis(), TimeUnit.MILLISECONDS);
        return;
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        return;
      } catch (ExecutionException | TimeoutException e) {
        // Still running without an output.
      }
    }
    if (!closing && started.alive()) {
      brokenConversation(cause);
    }
  }

  /** The agent's output can't be read any more while it runs: it is stopped, and the person told why. */
  private void brokenConversation(Throwable cause) {
    String why = cause instanceof FrameReader.FrameTooLarge
        ? name() + " sent a message larger than " + (MAX_FRAME_BYTES >> 20) + " MiB; GateRook stopped it."
        : name() + " stopped answering on its output; GateRook stopped it.";
    log.warn("Run {}: {}", spec.runId(), why);
    emit(new RunItem.Notice("notice-protocol", RunItem.Notice.Level.ERROR, why));
    killed = true;
    process.stop();
  }

  private void programEnded(Integer code) {
    JsonRpcPeer p = peer;
    try {
      p.closed().get(EXIT_WAIT.toMillis(), TimeUnit.MILLISECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (ExecutionException | TimeoutException e) {
      // What was read is handled; the rest is lost with the program.
    }
    withdrawAsks(key -> true);
    List<String> lastLines = settledErrorLines();
    Integer exitCode = killed || closing ? null : code;
    later(() -> {
      Turn t = turn;
      if (t != null && t.done.compareAndSet(false, true)) {
        turn = null;
        deliver(t, closing || t.cancelled ? new SessionSink.TurnEnd("cancelled", null, null)
            : new SessionSink.TurnEnd("error", name() + " stopped during the turn"
                + (exitCode == null ? "." : " (exit code " + exitCode + ")."), null));
      }
      if (ended.compareAndSet(false, true)) {
        sink.exited(exitCode, lastLines);
      }
    });
    events.shutdown();
  }

  /** The last lines of the error output once the reader has caught up with the program's end. */
  private List<String> settledErrorLines() {
    List<String> before = process.lastErrorLines();
    for (int i = 0; i < 20; i++) {
      try {
        Thread.sleep(50);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        break;
      }
      List<String> now = process.lastErrorLines();
      if (now.equals(before)) {
        return now;
      }
      before = now;
    }
    return before;
  }

  protected final boolean isClosing() {
    return closing;
  }

  @Override
  public boolean alive() {
    PipedProcess p = process;
    JsonRpcPeer c = peer;
    return p != null && p.alive() && c != null && !c.closed().isDone() && !closing;
  }

  @Override
  public void close() {
    synchronized (this) {
      if (closing) return;
      closing = true;
    }
    withdrawAsks(key -> true);
    JsonRpcPeer c = peer;
    if (c != null) {
      c.closeOutput();
    }
    PipedProcess p = process;
    if (p != null) {
      p.stop();
    } else {
      events.shutdown();
    }
  }

  // ── Talking to the agent ────────────────────────────────────────────────────────────────────────────────────

  /** A request that must succeed: its error becomes the person's message. */
  protected final JsonNode call(String method, JsonNode params, Duration timeout) throws SessionException {
    try {
      return send(method, params).get(timeout);
    } catch (RpcException e) {
      throw new SessionException(refusal(method, e));
    } catch (TimeoutException e) {
      throw new SessionException(name() + " didn't answer " + method + " in " + timeout.toSeconds() + " s.");
    } catch (PeerClosedException e) {
      throw new SessionException(name() + " stopped. Its last error output is in the run's log.");
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new SessionException("Stopped while waiting for " + name() + ".");
    }
  }

  /** How the person reads an agent's refusal of {@code method}; subclasses name known codes. */
  protected String refusal(String method, RpcException e) {
    return name() + " refused " + method + ": " + clean(e.getMessage());
  }

  protected final Call<JsonNode> send(String method, JsonNode params) throws SessionException {
    JsonRpcPeer c = peer;
    if (c == null || c.closed().isDone() || closing) {
      throw new SessionException(name() + " isn't running.");
    }
    return c.request(method, params);
  }

  /** Optional account information. Never wait for it to start a turn or surface a provider's error as chat. */
  protected final void readQuota(String method, JsonNode params, Consumer<JsonNode> accept) {
    try {
      send(method, params).future().orTimeout(SHORT.toMillis(), TimeUnit.MILLISECONDS).thenAccept(answer -> {
        if (answer != null && answer.isObject()) later(() -> accept.accept(answer));
      });
    } catch (SessionException ignored) {
      // The session is closing.
    }
  }

  protected final void notifyAgent(String method, JsonNode params) {
    JsonRpcPeer c = peer;
    if (c != null) {
      c.notify(method, params);
    }
  }

  protected static RpcException unknown(String method) {
    return new RpcException(Gpp.METHOD_NOT_FOUND, "GateRook doesn't offer " + method);
  }

  // ── Turns ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** Opens the next turn; one at a time. */
  protected final Turn beginTurn(boolean reviewedBranchAction) throws SessionException {
    if (!alive()) {
      throw new SessionException(name() + " isn't running.");
    }
    Turn t = turn;
    if (t != null) {
      throw new SessionException("A turn is still running: stop it or wait for its end.");
    }
    t = new Turn(turns.incrementAndGet(), reviewedBranchAction);
    turn = t;
    return t;
  }

  protected final Turn currentTurn() {
    return turn;
  }

  /** Forgets a turn the agent never took (its message couldn't be sent): no end is reported for it. */
  protected final void dropTurn(Turn t) {
    if (t.done.compareAndSet(false, true) && turn == t) {
      turn = null;
    }
  }

  /** Ends {@code t} once: on the events thread, after the items before it. */
  protected final void endTurn(Turn t, SessionSink.TurnEnd end) {
    if (!t.done.compareAndSet(false, true)) {
      return;
    }
    if (turn == t) {
      turn = null;
    }
    later(() -> deliver(t, end));
  }

  /** On the events thread: what the turn left open, then its end. */
  private void deliver(Turn t, SessionSink.TurnEnd end) {
    SessionSink.TurnEnd said = t.cancelled && !"error".equals(end.stopReason())
        ? new SessionSink.TurnEnd("cancelled", null, end.usage()) : end;
    beforeTurnEnd(t);
    sink.turnEnded(new SessionSink.TurnEnd(said.stopReason(), clean(said.error()), said.usage()));
  }

  /** Closes what a turn left open (text items) right before its end reaches the sink. */
  protected void beforeTurnEnd(Turn t) {}

  // ── Asking the person ───────────────────────────────────────────────────────────────────────────────────────

  /**
   * Asks for a permission, with whole tokens of the run masked out of what the broker and the person read; {@code null}
   * when the turn stopped first, the run ended, or the agent withdrew the request ({@link #withdrawAsks}).
   */
  protected final SessionSink.PermissionDecision askPermission(Object key, SessionSink.PermissionAsk a) {
    SessionSink.PermissionAsk shown = new SessionSink.PermissionAsk(a.itemId(), a.kind(), unTainted(a.title()),
        unTainted(a.command()), a.paths().stream().map(this::unTainted).toList(), a.options().stream()
            .map(o -> new SessionSink.PermissionOption(o.id(), unTainted(o.label()), o.kind())).toList(),
        a.wholeWorktree(), unTainted(a.detail()));
    Turn owner = currentTurn();
    if (owner == null || owner.cancelled || owner.done.get()) return null;
    if (owner.reviewedBranchAction && a.kind() == RunItem.ToolKind.EXECUTE) {
      if (a.command() == null || !a.command().equals(shown.command()) || !a.paths().equals(shown.paths())) return null;
      SessionSink.PermissionDecision answer = ask(key, () -> sink.reviewedCommand(shown));
      return currentTurn() == owner && !owner.cancelled && !owner.done.get() ? answer : null;
    }
    return ask(key, () -> sink.permission(shown));
  }

  /** Asks the person a question, with whole tokens of the run masked out; {@code null} as for a permission. */
  protected final String askQuestion(Object key, SessionSink.Question q) {
    return askQuestion(key, q, () -> true);
  }

  protected final String askQuestion(Object key, SessionSink.Question q, java.util.function.BooleanSupplier pending) {
    SessionSink.Question shown = new SessionSink.Question(q.itemId(), unTainted(q.text()),
        q.choices().stream().map(this::unTainted).toList(), q.multiple(), unTainted(q.header()),
        q.descriptions().stream().map(this::unTainted).toList(), q.position(), q.count(), q.allowOther());
    return ask(key, () -> pending.getAsBoolean() ? sink.question(shown) : null);
  }

  /** Asks through {@code asking} on a thread of its own and waits. */
  @SuppressWarnings("unchecked")
  private <T> T ask(Object key, Supplier<T> asking) {
    flushEvents();
    Ask a = new Ask(key);
    asks.add(a);
    try {
      a.asker = Thread.ofVirtual().name("agent-ask-" + spec.runId()).start(() -> {
        try {
          a.answer.complete(asking.get());
        } catch (Throwable t) {
          a.answer.completeExceptionally(t);
        }
      });
      return (T) a.answer.get();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return null;
    } catch (CancellationException | ExecutionException e) {
      return null;
    } finally {
      asks.remove(a);
      if (a.answer.isCancelled() && a.asker != null) {
        a.asker.interrupt();
      }
    }
  }

  /** Withdraws the waiting asks whose key matches: their requests are answered as cancelled. */
  protected final void withdrawAsks(Predicate<Object> which) {
    for (Ask a : asks) {
      if (which.test(a.key)) {
        a.answer.cancel(false);
        Thread t = a.asker;
        if (t != null) {
          t.interrupt();
        }
      }
    }
  }

  // ── Reporting ───────────────────────────────────────────────────────────────────────────────────────────────

  /** Reports an item in order, on the events thread; whole tokens of the run are masked out first. */
  protected final void emit(RunItem item) {
    if (Thread.currentThread() == eventsThread) {
      sink.item(cleanItem(item));
    } else {
      later(() -> sink.item(cleanItem(item)));
    }
  }

  protected final void notice(RunItem.Notice.Level level, String text) {
    String id = "notice-" + Integer.toHexString(text.hashCode()) + "-" + System.nanoTime();
    emit(new RunItem.Notice(id, level, text));
  }

  /** Runs {@code action} on the events thread after everything queued before it. */
  protected final void later(Runnable action) {
    try {
      events.execute(() -> {
        eventsThread = Thread.currentThread();
        try {
          action.run();
        } catch (RuntimeException e) {
          log.warn("Run {}: handling {}'s message failed: {}", spec.runId(), name(), clean(String.valueOf(e)));
        }
      });
    } catch (java.util.concurrent.RejectedExecutionException e) {
      // The program ended and its end was reported: nothing more reaches the sink.
    }
  }

  /**
   * Waits until the agent's messages read before now are handled and what is queued for the sink got there: a
   * request then sees the tool call it is about, and its ask never overtakes that call.
   */
  protected final void flushEvents() {
    try {
      events.submit(() -> {}).get(SHORT.toMillis(), TimeUnit.MILLISECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (ExecutionException | TimeoutException | java.util.concurrent.RejectedExecutionException e) {
      // The ask goes on: order is a courtesy, the answer is what matters.
    }
  }

  /** {@code text} without the run's tokens or other secrets the masker knows; for what the session says itself. */
  protected final String clean(String text) {
    if (text == null || text.isEmpty()) {
      return text;
    }
    return masker.text(text, taint, MaskPolicy.SECRETS_ONLY).text();
  }

  /** {@code text} without whole tokens of the run; cheap enough for every delta. */
  private String unTainted(String text) {
    return text != null && taint.occursIn(text) ? masker.text(text, taint, MaskPolicy.SECRETS_ONLY).text() : text;
  }

  private RunItem cleanItem(RunItem item) {
    return switch (item) {
      case RunItem.AgentText t -> new RunItem.AgentText(t.itemId(), unTainted(t.delta()), t.done(),
          t.questions().stream().map(q -> new RunItem.AsyncQuestion(clean(q.title()), q.options().stream()
              .map(this::clean).toList())).toList());
      case RunItem.UserText u -> new RunItem.UserText(u.itemId(), unTainted(u.text()));
      case RunItem.Thinking t -> new RunItem.Thinking(t.itemId(), unTainted(t.delta()), t.done());
      case RunItem.ToolCall t -> new RunItem.ToolCall(t.itemId(), t.kind(), unTainted(t.title()), t.status(),
          unTainted(t.command()), t.paths(), unTainted(t.output()), t.parent());
      case RunItem.Notice n -> new RunItem.Notice(n.itemId(), n.level(), clean(n.text()));
      default -> item;
    };
  }

  /** The agent's name for the person: "Cursor", "Codex". */
  protected final String name() {
    return spec.agent().name();
  }

  /** At most {@link #MAX_OUTPUT} characters of a tool's output. */
  static String trim(String output) {
    if (output == null || output.length() <= MAX_OUTPUT) {
      return output;
    }
    return output.substring(0, MAX_OUTPUT) + "…";
  }

  /** {@code s} when it is a non-blank string node, else {@code null}. */
  static String text(JsonNode node) {
    return node != null && node.isString() && !node.asString().isBlank() ? node.asString() : null;
  }
}
