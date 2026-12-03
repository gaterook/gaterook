package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.Jcs;
import com.gaterook.teams.protocol.TeamsJson;
import java.net.http.WebSocket;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Consumer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;
import tools.jackson.core.JacksonException;
import tools.jackson.core.StreamReadConstraints;
import tools.jackson.core.json.JsonFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * The Team Service's realtime channel (docs/teams.md §5, §10): one WebSocket held by the core while a person is signed
 * in, authenticated at the upgrade like every request. It brings the service's events (a request arrived, a grant
 * changed, a revocation, a device removed, another device asking for a session) and carries signaling between the two
 * devices of a rendezvous. It reconnects with a growing, jittered pause and resumes after the last event it took.
 *
 * <p>Everything that arrives here is the Team Service's word: a hint to look, to verify, or to try a connection.
 * Whoever handles an event decides nothing on it alone (docs/teams.md §2).
 */
@Component
public class TeamEvents implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(TeamEvents.class);
  /** Largest message the service may send: a request with its certificate fits many times. */
  private static final int MAX_MESSAGE = 512 * 1024;
  /** Largest signal payload, as canonical JSON (the service's own limit). */
  static final int MAX_SIGNAL = 16 * 1024;
  private static final long QUIET_MILLIS = 120_000;
  private static final long FIRST_PAUSE = 1_000;
  private static final long LONGEST_PAUSE = 60_000;
  /** A channel that stayed up this long, or brought a message, counts as working: the next pause starts short. */
  private static final long STABLE_MILLIS = 30_000;
  /** Messages that may wait for their handlers; a service that sends faster loses the channel and resumes later. */
  private static final int MAX_WAITING = 256;
  /** The close code of a channel another connection of the same device replaced. */
  static final int TAKEN_OVER = 4001;
  /** The longest pause the service may ask for before the channel is tried again. */
  private static final long LONGEST_ASKED_PAUSE = 15 * 60_000;

  /** Reads the service's messages: ordinary JSON, bounded, no member twice. */
  private static final JsonMapper MESSAGES = JsonMapper.builder(JsonFactory.builder()
      .enable(tools.jackson.core.StreamReadFeature.STRICT_DUPLICATE_DETECTION)
      .streamReadConstraints(StreamReadConstraints.builder().maxNestingDepth(64).maxNumberLength(40)
          .maxStringLength(MAX_MESSAGE).build()).build()).build();

  private final TeamAccounts accounts;
  private final Map<String, List<Consumer<JsonNode>>> handlers = new ConcurrentHashMap<>();
  private final List<Runnable> connectedListeners = new CopyOnWriteArrayList<>();
  private final ExecutorService dispatch = new java.util.concurrent.ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS,
      new java.util.concurrent.ArrayBlockingQueue<>(MAX_WAITING), Thread.ofVirtual().name("team-events-dispatch")
          .factory());
  private final Object sending = new Object();
  private record Channel(WebSocket socket, CompletableFuture<Integer> closed) {}
  private volatile Channel channel;
  private volatile boolean running;
  /** Which loop may hold the channel: one that was stopped never comes back, whatever it was waiting for. */
  private volatile int generation;
  private volatile long lastEventId;
  private volatile long lastHeard;
  /** A message arrived on the current channel. */
  private volatile boolean heard;
  /** Until when the service asked this computer not to open the channel again, in epoch milliseconds. */
  private volatile long notBefore;
  /** Ends the pause between tries early: the session whose restriction kept the channel shut was verified. */
  private final java.util.concurrent.Semaphore wake = new java.util.concurrent.Semaphore(0);
  private Thread loop;

  public TeamEvents(TeamAccounts accounts) {
    this.accounts = accounts;
  }

  /** Hears the events of {@code type}, each with its {@code data}, one after the other in the order they arrived. */
  public void on(String type, Consumer<JsonNode> handler) {
    handlers.computeIfAbsent(type, k -> new CopyOnWriteArrayList<>()).add(handler);
  }

  /** Runs after every connection: what may have been missed while the channel was down is read again. */
  public void onConnected(Runnable listener) {
    connectedListeners.add(listener);
  }

  public boolean connected() {
    Channel active = channel;
    return active != null && !active.closed().isDone();
  }

  /**
   * Sends a signal of rendezvous {@code session} to its other device.
   *
   * @throws IllegalStateException when the channel is down or the signal can't be sent
   */
  public void signal(String session, ObjectNode payload) {
    int size;
    try {
      size = Jcs.bytes(payload).length;
    } catch (RuntimeException e) {
      throw new IllegalStateException("The signal can't be written as the Team Service takes it");
    }
    if (size > MAX_SIGNAL) {
      throw new IllegalStateException("The signal is larger than the Team Service relays");
    }
    ObjectNode message = TeamsJson.object().put("type", "signal").put("session", session);
    message.set("payload", payload);
    send(message);
  }

  @EventListener(ApplicationReadyEvent.class)
  void ready() {
    if (accounts.active()) {
      start();
    }
  }

  /** A sign-in starts the channel anew under the new session; signing out and an ended session stop it. */
  /**
   * The master key came back (restored or created while the core was locked): a person signed in before is signed
   * in again, and the channel starts.
   */
  @org.springframework.transaction.event.TransactionalEventListener(fallbackExecution = true)
  void onMasterKeyChanged(com.gaterook.core.platform.MasterKeyChanged e) {
    if (!running && accounts.active()) {
      start();
    }
  }

  @EventListener
  public void onTeamSessionChanged(TeamSessionChanged e) {
    stop();
    if (e.kind() == TeamSessionChanged.Kind.SIGNED_IN) {
      lastEventId = 0;
      start();
    }
  }

  /**
   * The identity provider vouched again for a session the Team Service had restricted. Every try of the channel was
   * refused meanwhile and its pause grew towards two minutes; the loop tries again at once, unless the service itself
   * asked this computer to wait.
   */
  @EventListener
  public void onSessionVerified(TeamSessionVerified e) {
    wake.release();
  }

  /** Reopen signaling after sleep, including half-open sockets. Established peer data channels stay independent. */
  void resumed() {
    if (!running) return;
    Channel active = channel;
    if (active != null && active.closed().complete(0)) active.socket().abort();
    wake.release();
  }

  public synchronized void start() {
    if (running) {
      return;
    }
    running = true;
    int mine = ++generation;
    loop = Thread.ofVirtual().name("team-events").start(() -> run(mine));
  }

  public synchronized void stop() {
    running = false;
    generation++;
    Channel active = channel;
    channel = null;
    if (active != null) {
      active.socket().abort();
    }
    if (loop != null) {
      loop.interrupt();
      loop = null;
    }
  }

  @Override
  public void destroy() {
    stop();
    dispatch.shutdownNow();
  }

  // ── Internals ──────────────────────────────────────────────────────────────────────────────────────────────

  /** Whether loop {@code mine} is still the one that holds the channel. */
  private boolean current(int mine) {
    return running && generation == mine;
  }

  private void run(int mine) {
    long pause = FIRST_PAUSE;
    while (current(mine) && !Thread.currentThread().isInterrupted()) {
      wake.drainPermits();
      CompletableFuture<Integer> closed = new CompletableFuture<>();
      Channel own = null;
      try {
        if (!accounts.active()) {
          // Nobody to connect as: a sign-in starts the channel again.
          synchronized (this) {
            if (current(mine)) {
              running = false;
            }
          }
          return;
        }
        long after = lastEventId;
        // log=1: this application reads organizations from their signed logs; the service tells any other to update.
        WebSocket ws = accounts.socket("/v1/events?log=1" + (after > 0 ? "&after=" + after : ""), new Listener(closed));
        synchronized (this) {
          if (!current(mine)) {
            // Stopped while connecting: the service keeps one channel per device, and this one isn't it any more.
            ws.abort();
            return;
          }
          own = new Channel(ws, closed);
          channel = own;
        }
        long connectedAt = System.currentTimeMillis();
        lastHeard = connectedAt;
        heard = false;
        try {
          dispatch.execute(() -> connectedListeners.forEach(TeamEvents::quietly));
        } catch (java.util.concurrent.RejectedExecutionException e) {
          ws.abort();
        }
        awaitClosed(mine, ws, closed);
        if (closed.isDone() && closed.join() == TAKEN_OVER) {
          // Another process of this home holds the channel now: taking it back would push that one out, and so on.
          log.info("Another GateRook of this home took over the Team Service's realtime channel; this one stops");
          synchronized (this) {
            if (current(mine)) {
              running = false;
            }
          }
          return;
        }
        // Only a channel that worked resets the pause: one the service accepts and drops at once is tried less often.
        if (heard || System.currentTimeMillis() - connectedAt >= STABLE_MILLIS) {
          pause = FIRST_PAUSE;
        }
      } catch (TeamServiceClient.Failure f) {
        log.debug("The Team Service's realtime channel isn't up: {}", f.getMessage());
        if (!f.retryAfter().isZero()) {
          // The service is full or busy and said for how long: not before then.
          long asked = Math.min(f.retryAfter().toMillis(), LONGEST_ASKED_PAUSE);
          pause = Math.max(pause, asked);
          notBefore = System.currentTimeMillis() + asked;
        }
      } catch (RuntimeException e) {
        log.debug("The Team Service's realtime channel failed: {}", e.toString());
      } finally {
        // Only this loop's own socket: a loop that started meanwhile (a new sign-in) keeps the one it opened.
        synchronized (this) {
          if (channel == own) channel = null;
        }
      }
      try {
        // Spread over as long again: computers that lost the service together don't come back together. A session
        // verified meanwhile ends the pause, but never one the service asked for.
        long until = System.currentTimeMillis() + pause + ThreadLocalRandom.current().nextLong(pause + 1);
        boolean woken = false;
        long left;
        while (!woken && (left = until - System.currentTimeMillis()) > 0) {
          woken = wake.tryAcquire(left, TimeUnit.MILLISECONDS) && System.currentTimeMillis() >= notBefore;
        }
        if (woken) {
          pause = FIRST_PAUSE;
          continue;
        }
      } catch (InterruptedException e) {
        return;
      }
      pause = Math.min(pause * 2, LONGEST_PAUSE);
    }
  }

  /** Waits until the socket closes; one that says nothing for two minutes (no event, no ping) is given up. */
  private void awaitClosed(int mine, WebSocket ws, CompletableFuture<Integer> closed) {
    while (current(mine)) {
      try {
        closed.get(30, TimeUnit.SECONDS);
        return;
      } catch (TimeoutException e) {
        if (System.currentTimeMillis() - lastHeard > QUIET_MILLIS) {
          ws.abort();
          return;
        }
      } catch (ExecutionException e) {
        return;
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        ws.abort();
        return;
      }
    }
    ws.abort();
  }

  private void send(ObjectNode message) {
    Channel active = channel;
    if (active == null || active.closed().isDone()) {
      throw new IllegalStateException("The Team Service's realtime channel is down");
    }
    WebSocket ws = active.socket();
    String text = TeamsJson.MAPPER.writeValueAsString(message);
    // One send at a time: the socket takes a message only after the one before it left.
    synchronized (sending) {
      try {
        ws.sendText(text, true).get(10, TimeUnit.SECONDS);
      } catch (ExecutionException | TimeoutException | RuntimeException e) {
        ws.abort();
        throw new IllegalStateException("The Team Service's realtime channel dropped a message");
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw new IllegalStateException("Interrupted");
      }
    }
  }

  private void received(String text) {
    JsonNode message;
    try {
      message = MESSAGES.readTree(text);
    } catch (JacksonException e) {
      log.debug("The Team Service sent a message that isn't JSON");
      return;
    }
    String type = message.path("type").asString("");
    JsonNode data = message.path("data");
    if (type.isEmpty() || type.length() > 64 || !data.isObject()) {
      return;
    }
    long id = message.path("id").asLong(0);
    boolean handled = true;
    for (Consumer<JsonNode> handler : handlers.getOrDefault(type, List.of())) {
      try {
        handler.accept(data);
      } catch (RuntimeException e) {
        handled = false;
        log.warn("A Team Service event of type {} wasn't handled: {}", type, e.toString());
      }
    }
    // An event a handler failed on isn't acknowledged: the service may send it again.
    if (id > 0 && handled) {
      lastEventId = Math.max(lastEventId, id);
      try {
        send(TeamsJson.object().put("type", "ack").put("id", id));
      } catch (IllegalStateException e) {
        // The channel went down: the event comes again after the reconnect, and handling it twice changes nothing.
      }
    }
  }

  private static void quietly(Runnable r) {
    try {
      r.run();
    } catch (RuntimeException e) {
      log.debug("Catching up with the Team Service failed: {}", e.toString());
    }
  }

  /** Collects the parts of each text message and hands whole ones to the dispatcher, in order. */
  private final class Listener implements WebSocket.Listener {
    private final CompletableFuture<Integer> closed;
    private StringBuilder parts = new StringBuilder();
    private boolean oversized;
    private volatile boolean overflowed;

    Listener(CompletableFuture<Integer> closed) {
      this.closed = closed;
    }

    @Override
    public void onOpen(WebSocket webSocket) {
      webSocket.request(1);
    }

    @Override
    public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
      lastHeard = System.currentTimeMillis();
      heard = true;
      if (overflowed) {
        // This channel fell behind: nothing more of it is taken, and the next one resumes after the last event taken.
        return null;
      }
      if (!oversized && parts.length() + data.length() > MAX_MESSAGE) {
        oversized = true;
        parts = new StringBuilder();
      }
      if (!oversized) {
        parts.append(data);
      }
      if (last) {
        if (!oversized) {
          String text = parts.toString();
          try {
            dispatch.execute(() -> received(text));
          } catch (java.util.concurrent.RejectedExecutionException e) {
            overflowed = true;
            log.debug("The Team Service sent more than this computer handles at once; reconnecting");
            webSocket.abort();
            closed.complete(0);
            return null;
          }
        }
        parts = new StringBuilder();
        oversized = false;
      }
      webSocket.request(1);
      return null;
    }

    @Override
    public CompletionStage<?> onPing(WebSocket webSocket, java.nio.ByteBuffer message) {
      lastHeard = System.currentTimeMillis();
      webSocket.request(1);
      return null;
    }

    @Override
    public CompletionStage<?> onPong(WebSocket webSocket, java.nio.ByteBuffer message) {
      lastHeard = System.currentTimeMillis();
      webSocket.request(1);
      return null;
    }

    @Override
    public CompletionStage<?> onBinary(WebSocket webSocket, java.nio.ByteBuffer data, boolean last) {
      // The service sends text only.
      webSocket.request(1);
      return null;
    }

    @Override
    public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
      closed.complete(statusCode);
      return null;
    }

    @Override
    public void onError(WebSocket webSocket, Throwable error) {
      closed.complete(0);
    }
  }
}
