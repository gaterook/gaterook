package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.GspInitiator;
import com.gaterook.teams.protocol.GspResponder;
import com.gaterook.teams.protocol.GspSession;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BiFunction;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * One GSP/1 session over a {@link PeerLink} (docs/teams.md §10): the three-message handshake that authenticates both
 * device keys and binds the grant, the rendezvous and the channel, then JSON messages in sealed frames. The initiator
 * asks ({@link #request}); the responder answers through its handler, a few requests at a time. Any frame that fails
 * its checks, arrives out of order, or doesn't parse ends the session: nothing is retried inside a session.
 *
 * <p>The session's lock covers its state and the order of frames it sends. It is never held while the link is closed
 * or a handler runs, so two sessions that end each other, or a slow call, can't block one another.
 */
public final class PeerSession implements AutoCloseable {

  private static final Logger log = LoggerFactory.getLogger(PeerSession.class);
  static final Duration HEARTBEAT_INTERVAL = Duration.ofSeconds(30);
  static final Duration PONG_TIMEOUT = Duration.ofSeconds(8);
  /** Largest answer an initiator accepts: a call's result, or a catalog. */
  static final int MAX_ANSWER = 8 * 1024 * 1024;
  /** Largest request a responder accepts: a call's arguments (1 MiB) and its envelope. */
  static final int MAX_REQUEST = 1024 * 1024 + 64 * 1024;
  /** Requests of one session a responder works on at once; more are answered "busy". */
  static final int CONCURRENT_REQUESTS = 8;
  /** Messages an initiator keeps while a rekey waits for its acknowledgement; more fail. */
  static final int HELD_MESSAGES = 64;

  /**
   * Reads the JSON messages inside frames. Not the protocol's strict reader: a message carries tool arguments and
   * results, which are ordinary JSON (nested deeper than a statement, with numbers of any size); the frame around it
   * is already authenticated and bounded in size, and a million tokens hold a result of thousands of rows without
   * so many nodes that memory runs out first.
   */
  private static final tools.jackson.databind.json.JsonMapper MESSAGES = tools.jackson.databind.json.JsonMapper
      .builder(tools.jackson.core.json.JsonFactory.builder().streamReadConstraints(tools.jackson.core
          .StreamReadConstraints.builder().maxTokenCount(1_000_000).build()).build()).build();
  /** Largest answer the source of a copy accepts while it sends a package: a go-ahead, an error or a receipt. */
  static final int MAX_TRANSFER_ANSWER = 64 * 1024;

  /** Answers a request message; {@code grant} is the session's grant. */
  public interface Handler extends BiFunction<String, JsonNode, ObjectNode> {}

  /** A request that never left this side: the session was closed, or couldn't take it. Nothing ran for it. */
  public static final class NotSent extends IllegalStateException {
    private static final long serialVersionUID = 1L;

    NotSent(String message) {
      super(message);
    }
  }

  static final class UnsentDeadline extends IllegalStateException {
    private static final long serialVersionUID = 1L;

    UnsentDeadline() { super("The request expired or was cancelled before transmission"); }
  }

  private enum State { HELLO_SENT, AWAIT_HELLO, AWAIT_FINISH, OPEN, CLOSED }

  private final PeerLink link;
  private final String grant;
  private final boolean initiator;
  private final Handler handler;
  private final SecureRandom random;
  private final GspInitiator gspInitiator;
  private final GspResponder gspResponder;
  private final GspSession.Assembler assembler;
  private final Map<Long, CompletableFuture<JsonNode>> pending = new ConcurrentHashMap<>();
  private final AtomicLong ids = new AtomicLong();
  private final CompletableFuture<Void> opened = new CompletableFuture<>();
  /** One unnumbered GSP ping at a time. A sent ping keeps its slot until its pong arrives, even after timeout. */
  private CompletableFuture<Boolean> pong;
  private boolean pingSent;
  private boolean pongAfterRekey;
  private final Semaphore working = new Semaphore(CONCURRENT_REQUESTS);
  /** Messages written while a rekey waited: sealed under the new keys once it is acknowledged. Under the lock. */
  private record Held(byte[] bytes, long requestId, long deadline) {}
  private final java.util.ArrayDeque<Held> held = new java.util.ArrayDeque<>();
  private final java.util.concurrent.atomic.AtomicBoolean notified = new java.util.concurrent.atomic.AtomicBoolean();
  private final long createdNanos = System.nanoTime();
  private volatile long lastActivityNanos = createdNanos;
  private volatile State state;
  private volatile String closedReason;
  private volatile Runnable onClosed;
  /** Who hears the notices the responder sends unasked; on the initiator's side only. */
  private volatile java.util.function.Consumer<JsonNode> notices = m -> { };
  /** What the responder does once the handshake completed, before it answers a request; {@code null} for nothing. */
  private final java.util.function.Consumer<PeerSession> admission;
  /** Done when {@link #admission} ran: the responder's requests wait for it. */
  private final CompletableFuture<Void> admitted = new CompletableFuture<>();
  /** The head of the share's organization the other side showed in the handshake; {@code null} when it showed none. */
  private volatile Gsp.Head peerHead;
  private GspSession session;

  private PeerSession(Gsp.Params params, PeerLink link, boolean initiator, Handler handler,
      java.util.function.Consumer<PeerSession> admission) {
    this.link = link;
    this.grant = params.grant();
    this.initiator = initiator;
    this.handler = handler;
    this.admission = admission;
    this.random = params.random();
    this.gspInitiator = initiator ? new GspInitiator(params) : null;
    this.gspResponder = initiator ? null : new GspResponder(params);
    this.assembler = new GspSession.Assembler(!initiator ? MAX_REQUEST
        : params.purpose() == Gsp.Purpose.TRANSFER ? MAX_TRANSFER_ANSWER : MAX_ANSWER);
    this.state = initiator ? State.HELLO_SENT : State.AWAIT_HELLO;
  }

  /** The side that asked for the session (the recipient of remote access): it sends {@code hello} at once. */
  public static PeerSession initiate(Gsp.Params params, PeerLink link) {
    PeerSession s = new PeerSession(params, link, true, null, null);
    link.onReceive(s::receive);
    link.onClose(s::linkClosed);
    link.send(s.gspInitiator.hello());
    return s;
  }

  /** The side that was asked (the host): it waits for {@code hello} and answers requests with {@code handler}. */
  public static PeerSession respond(Gsp.Params params, PeerLink link, Handler handler) {
    return respond(params, link, handler, null);
  }

  /**
   * As {@link #respond(Gsp.Params, PeerLink, Handler)}; {@code admission} runs once when the handshake completed, on
   * a thread of its own, and no request is answered before it returned: there the responder compares what the other
   * side showed of the organization's history with its own (docs/teams.md §10), which may take a reading of the
   * log.
   */
  public static PeerSession respond(Gsp.Params params, PeerLink link, Handler handler,
      java.util.function.Consumer<PeerSession> admission) {
    PeerSession s = new PeerSession(params, link, false, handler, admission);
    link.onReceive(s::receive);
    link.onClose(s::linkClosed);
    return s;
  }

  public String grant() {
    return grant;
  }

  public boolean open() {
    return state == State.OPEN;
  }

  public boolean closed() {
    return state == State.CLOSED;
  }

  public String closedReason() {
    return closedReason;
  }

  /**
   * The head of the share's organization the other side showed under the handshake's signatures, once the session
   * is open; {@code null} when it showed none.
   */
  public Gsp.Head peerHead() {
    return peerHead;
  }

  /** How long ago this session was made, and how long ago a message last crossed it. */
  public Duration age() {
    return Duration.ofNanos(System.nanoTime() - createdNanos);
  }

  public Duration idle() {
    return Duration.ofNanos(System.nanoTime() - lastActivityNanos);
  }

  /** How many requests of this side wait for their answers. */
  public int inFlight() {
    return pending.size();
  }

  /** On the responder's side: how many requests it works on now, whose answers are still to be sent. */
  public int answering() {
    return initiator ? 0 : CONCURRENT_REQUESTS - working.availablePermits();
  }

  /** Runs {@code action} once when the session ends. */
  public void onClosed(Runnable action) {
    this.onClosed = action;
    if (state == State.CLOSED) {
      notifyClosed();
    }
  }

  private void notifyClosed() {
    Runnable action = onClosed;
    if (action != null && notified.compareAndSet(false, true)) {
      action.run();
    }
  }

  /** Waits until the handshake completed, or fails with why it didn't. */
  public void awaitOpen(Duration timeout) {
    try {
      opened.get(timeout.toMillis(), TimeUnit.MILLISECONDS);
    } catch (ExecutionException e) {
      throw new IllegalStateException(e.getCause().getMessage(), e.getCause());
    } catch (TimeoutException e) {
      close("The peer session wasn't set up in time");
      throw new IllegalStateException("The peer session wasn't set up in time");
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException("Interrupted");
    }
  }

  /** Checks either end of an open channel with an authenticated GSP ping. Concurrent callers share its reply. */
  public boolean ping(Duration timeout) {
    long deadline = System.nanoTime() + timeout.toNanos();
    CompletableFuture<Boolean> reply;
    synchronized (this) {
      if (state != State.OPEN || Thread.currentThread().isInterrupted() || deadline - System.nanoTime() <= 0) {
        return false;
      }
      if (pong == null) {
        pong = new CompletableFuture<>();
        if (!session.rekeyPending()) {
          try {
            sendPing();
          } catch (RuntimeException e) {
            // The frame might have left before the link failed.
            pong.complete(false);
          }
        }
      }
      reply = pong;
    }
    try {
      return reply.get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (TimeoutException | ExecutionException e) {
      // An empty pong carries no probe id: drain a late reply before sending another ping.
    }
    synchronized (this) {
      if (pong == reply) {
        reply.complete(false);
        if (!pingSent) pong = null;
      }
    }
    return false;
  }

  /** Under the session lock, after any rekey. */
  private void sendPing() {
    pingSent = true;
    link.send(session.seal(GspSession.PING, new byte[0]));
  }

  /**
   * The initiator's side: who hears the notices the responder sends unasked (docs/teams.md §10). A notice is a hint
   * to ask for something, never acted on as it stands; the listener runs on the thread that reads the link, so it
   * only schedules work.
   */
  public void onNotice(java.util.function.Consumer<JsonNode> listener) {
    this.notices = listener;
  }

  /**
   * The responder's side: sends {@code message} unasked, as a notice ({@code t} {@code notice}, no {@code id}, no
   * answer). False when the session isn't open or can't take it now.
   */
  public boolean notice(ObjectNode message) {
    if (initiator) {
      throw new IllegalStateException("Only the responder sends notices");
    }
    try {
      send(message.deepCopy().put("t", "notice"));
      return true;
    } catch (IllegalStateException e) {
      return false;
    }
  }

  /**
   * Sends {@code message} with a new {@code id} and waits for the answer with the same id.
   *
   * @throws NotSent               when the message never left: nothing ran for it on the other side
   * @throws IllegalStateException when the session closes or the answer doesn't come in time
   */
  public JsonNode request(ObjectNode message, Duration timeout) {
    if (!initiator) {
      throw new IllegalStateException("Only the initiator sends requests");
    }
    long id = ids.incrementAndGet();
    CompletableFuture<JsonNode> answer = new CompletableFuture<>();
    pending.put(id, answer);
    try {
      send(message.deepCopy().put("id", id), id, System.nanoTime() + timeout.toNanos());
      return answer.get(timeout.toMillis(), TimeUnit.MILLISECONDS);
    } catch (ExecutionException e) {
      if (e.getCause() instanceof UnsentDeadline unsent) throw unsent;
      throw new IllegalStateException(e.getCause().getMessage(), e.getCause());
    } catch (TimeoutException e) {
      cancelHeld(id, answer);
      throw new IllegalStateException("No answer from the other GateRook in time");
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      cancelHeld(id, answer);
      throw new IllegalStateException("Interrupted");
    } finally {
      synchronized (this) {
        pending.remove(id);
        held.removeIf(h -> h.requestId() == id);
      }
    }
  }

  private synchronized void cancelHeld(long id, CompletableFuture<JsonNode> answer) {
    if (held.removeIf(h -> h.requestId() == id)) throw new UnsentDeadline();
    if (answer.isCompletedExceptionally() && answer.exceptionNow() instanceof UnsentDeadline unsent) throw unsent;
  }

  /** Seals and sends one message; frames of two messages never interleave. */
  private void send(ObjectNode message) {
    send(message, 0, 0);
  }

  private void send(ObjectNode message, long id, long deadline) {
    byte[] bytes = TeamsJson.MAPPER.writeValueAsBytes(message);
    synchronized (this) {
      if (id != 0 && (Thread.currentThread().isInterrupted() || System.nanoTime() - deadline >= 0)) {
        throw new UnsentDeadline();
      }
      if (state != State.OPEN) {
        throw new NotSent(closedReason != null ? closedReason : "The peer session isn't open");
      }
      if (session.rekeyPending()) {
        // Nothing is sealed between a rekey and its acknowledgement: the message goes out under the new keys.
        if (held.size() >= HELD_MESSAGES) {
          throw new NotSent("Too many messages wait for the session's new keys");
        }
        held.add(new Held(bytes, id, deadline));
        return;
      }
      sealAndSend(bytes);
    }
  }

  /** Under the lock. */
  private void sealAndSend(byte[] message) {
    for (byte[] frame : session.sealMessage(message)) {
      link.send(frame);
    }
    lastActivityNanos = System.nanoTime();
  }

  private void receive(byte[] bytes) {
    String failure = null;
    boolean answered = false;
    List<JsonNode> messages = new ArrayList<>(1);
    synchronized (this) {
      try {
        switch (state) {
          case HELLO_SENT -> {
            link.send(gspInitiator.onReply(bytes));
            session = gspInitiator.session();
            peerHead = gspInitiator.peerHead();
            link.send(session.ready());
            state = State.OPEN;
            opened.complete(null);
          }
          case AWAIT_HELLO -> {
            link.send(gspResponder.onHello(bytes));
            state = State.AWAIT_FINISH;
          }
          case AWAIT_FINISH -> {
            gspResponder.onFinish(bytes);
            session = gspResponder.session();
            peerHead = gspResponder.peerHead();
            link.send(session.ready());
            state = State.OPEN;
            opened.complete(null);
            answered = true;
          }
          case OPEN -> failure = frame(session.open(bytes), messages);
          case CLOSED -> { }
        }
        lastActivityNanos = System.nanoTime();
      } catch (ProtocolException e) {
        // Whatever a frame trips over, this session ends: nothing is retried inside one.
        failure = "The peer session failed its checks: " + e.getMessage();
      } catch (RuntimeException e) {
        // The reason goes to the other side: an error of this computer's own isn't theirs to read.
        log.debug("A peer session of grant {} ended on an error of this side", grant, e);
        failure = "The peer session failed its checks";
      }
    }
    if (failure != null) {
      close(failure);
      return;
    }
    if (answered) {
      admit();
    }
    messages.forEach(this::message);
  }

  /** The responder's check after the handshake, off the thread that reads the link; requests wait for its end. */
  private void admit() {
    if (admission == null) {
      admitted.complete(null);
      return;
    }
    Thread.ofVirtual().name("peer-admit-" + grant).start(() -> {
      try {
        admission.accept(this);
        admitted.complete(null);
      } catch (RuntimeException e) {
        admitted.completeExceptionally(e);
        close("The organization history could not be verified");
        log.warn("The session of grant {} wasn't checked after its handshake: {}", grant, e.toString());
      }
    });
  }

  /** Handles one opened frame under the lock; returns why the session must end, or {@code null}. */
  private String frame(GspSession.Frame frame, List<JsonNode> messages) {
    switch (frame.type()) {
      case GspSession.READY -> { }
      case GspSession.PONG -> {
        if (frame.payload().length != 0) return "The peer sent an invalid pong";
        if (pingSent) {
          pong.complete(true);
          pong = null;
          pingSent = false;
        }
      }
      case GspSession.PING -> {
        if (frame.payload().length != 0) return "The peer sent an invalid ping";
        if (session.rekeyPending()) {
          pongAfterRekey = true;
        } else {
          link.send(session.seal(GspSession.PONG, new byte[0]));
        }
      }
      case GspSession.CLOSE -> {
        return "The other GateRook closed the session";
      }
      case GspSession.REKEY -> link.send(session.acceptRekey(frame.payload(), random));
      case GspSession.REKEY_ACK -> {
        session.finishRekey(frame.payload());
        if (pongAfterRekey) {
          link.send(session.seal(GspSession.PONG, new byte[0]));
          pongAfterRekey = false;
        }
        if (pong != null && !pingSent) sendPing();
        while (!held.isEmpty()) {
          Held next = held.remove();
          var waiting = pending.get(next.requestId());
          if (next.requestId() == 0 || waiting != null && System.nanoTime() - next.deadline() < 0) {
            sealAndSend(next.bytes());
          } else if (waiting != null) {
            waiting.completeExceptionally(new UnsentDeadline());
          }
        }
      }
      case GspSession.DATA, GspSession.PART -> {
        byte[] message = assembler.accept(frame);
        if (message != null) {
          JsonNode parsed = MESSAGES.readTree(message);
          if (!parsed.isObject()) {
            return "A message that isn't a JSON object arrived";
          }
          messages.add(parsed);
        }
      }
      default -> {
        return "An unknown frame arrived";
      }
    }
    if (initiator && session.needsRekey()) {
      link.send(session.startRekey(random));
    }
    return null;
  }

  private void message(JsonNode message) {
    if (initiator) {
      if ("notice".equals(message.path("t").asString("")) && !message.has("id")) {
        try {
          notices.accept(message);
        } catch (RuntimeException e) {
          log.debug("A notice on grant {} wasn't taken: {}", grant, e.toString());
        }
        return;
      }
      CompletableFuture<JsonNode> waiting = pending.get(message.path("id").asLong(-1));
      if (waiting != null) {
        waiting.complete(message);
      }
      return;
    }
    long id = message.path("id").asLong(0);
    if (!working.tryAcquire()) {
      trySend(PeerIngress.error(id, "busy", "Too many requests at once. Wait for the earlier ones to finish."));
      return;
    }
    // A call may take as long as its tool does: it runs on a thread of its own, never under the session's lock.
    Thread.ofVirtual().name("peer-request-" + grant).start(() -> {
      try {
        ObjectNode answer;
        try {
          admitted.join();
          answer = handler.apply(grant, message);
        } catch (RuntimeException e) {
          log.warn("A teammate's request on grant {} failed: {}", grant, e.toString());
          answer = PeerIngress.error(id, "failed", "The request failed on the host.");
        }
        trySend(answer);
      } finally {
        working.release();
      }
    });
  }

  private void trySend(ObjectNode answer) {
    try {
      send(answer);
    } catch (RuntimeException e) {
      // The session closed while the request ran, or the answer couldn't be sealed.
      if (state != State.CLOSED) {
        close("An answer couldn't be sent: " + e.getMessage());
      }
    }
  }

  private void linkClosed(String reason) {
    close(reason == null ? "The connection to the other GateRook closed" : reason);
  }

  /** Ends the session: pending requests fail with {@code reason}, keys are wiped, then the link is closed. */
  public void close(String reason) {
    synchronized (this) {
      if (state == State.CLOSED) {
        return;
      }
      if (state == State.OPEN) {
        try {
          link.send(session.seal(GspSession.CLOSE, new byte[0]));
        } catch (RuntimeException e) {
          // Closing anyway.
        }
      }
      state = State.CLOSED;
      closedReason = reason;
      if (pong != null) pong.complete(false);
      for (Held item : held) {
        var waiting = pending.get(item.requestId());
        if (waiting != null) waiting.completeExceptionally(new UnsentDeadline());
      }
      held.clear();
      admitted.completeExceptionally(new IllegalStateException(reason));
      if (session != null) {
        session.close();
      }
      if (gspInitiator != null) {
        gspInitiator.close();
      }
      if (gspResponder != null) {
        gspResponder.close();
      }
    }
    opened.completeExceptionally(new IllegalStateException(reason));
    pending.values().forEach(f -> f.completeExceptionally(new IllegalStateException(reason)));
    link.close(reason);
    notifyClosed();
  }

  @Override
  public void close() {
    close("Closed");
  }
}
