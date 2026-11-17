package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.GspInitiator;
import com.gaterook.teams.protocol.GspResponder;
import com.gaterook.teams.protocol.GspSession;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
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
 * device keys and binds the grant, the rendezvous and the channel's DTLS fingerprints, then JSON messages in sealed
 * frames. The initiator asks ({@link #request}); the responder answers through its handler. Any frame that fails its
 * checks, arrives out of order, or doesn't parse ends the session: nothing is retried inside a session.
 */
public final class PeerSession implements AutoCloseable {

  private static final Logger log = LoggerFactory.getLogger(PeerSession.class);
  /** Largest message either side accepts: a call's request (1 MiB) or answer, or a catalog. */
  static final int MAX_MESSAGE = 8 * 1024 * 1024;

  /** Answers a request message; {@code grant} is the session's grant. */
  public interface Handler extends BiFunction<String, JsonNode, ObjectNode> {}

  private enum State { HELLO_SENT, AWAIT_HELLO, AWAIT_FINISH, OPEN, CLOSED }

  private final PeerLink link;
  private final String grant;
  private final boolean initiator;
  private final Handler handler;
  private final SecureRandom random;
  private final GspInitiator gspInitiator;
  private final GspResponder gspResponder;
  private final GspSession.Assembler assembler = new GspSession.Assembler(MAX_MESSAGE);
  private final Map<Long, CompletableFuture<JsonNode>> pending = new ConcurrentHashMap<>();
  private final AtomicLong ids = new AtomicLong();
  private final CompletableFuture<Void> opened = new CompletableFuture<>();
  private volatile State state;
  private volatile String closedReason;
  private GspSession session;

  private PeerSession(Gsp.Params params, PeerLink link, boolean initiator, Handler handler) {
    this.link = link;
    this.grant = params.grant();
    this.initiator = initiator;
    this.handler = handler;
    this.random = params.random();
    this.gspInitiator = initiator ? new GspInitiator(params) : null;
    this.gspResponder = initiator ? null : new GspResponder(params);
    this.state = initiator ? State.HELLO_SENT : State.AWAIT_HELLO;
  }

  /** The side that asked for the session (the recipient of remote access): it sends {@code hello} at once. */
  public static PeerSession initiate(Gsp.Params params, PeerLink link) {
    PeerSession s = new PeerSession(params, link, true, null);
    link.onReceive(s::receive);
    link.onClose(s::linkClosed);
    link.send(s.gspInitiator.hello());
    return s;
  }

  /** The side that was asked (the host): it waits for {@code hello} and answers requests with {@code handler}. */
  public static PeerSession respond(Gsp.Params params, PeerLink link, Handler handler) {
    PeerSession s = new PeerSession(params, link, false, handler);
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

  public String closedReason() {
    return closedReason;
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

  /**
   * Sends {@code message} with a new {@code id} and waits for the answer with the same id.
   *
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
      send(message.deepCopy().put("id", id));
      return answer.get(timeout.toMillis(), TimeUnit.MILLISECONDS);
    } catch (ExecutionException e) {
      throw new IllegalStateException(e.getCause().getMessage(), e.getCause());
    } catch (TimeoutException e) {
      throw new IllegalStateException("No answer from the other GateRook in time");
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException("Interrupted");
    } finally {
      pending.remove(id);
    }
  }

  private synchronized void send(ObjectNode message) {
    if (state != State.OPEN) {
      throw new IllegalStateException(closedReason != null ? closedReason : "The peer session isn't open");
    }
    for (byte[] frame : session.sealMessage(TeamsJson.MAPPER.writeValueAsBytes(message))) {
      link.send(frame);
    }
  }

  private synchronized void receive(byte[] bytes) {
    try {
      switch (state) {
        case HELLO_SENT -> {
          link.send(gspInitiator.onReply(bytes));
          session = gspInitiator.session();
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
          link.send(session.ready());
          state = State.OPEN;
          opened.complete(null);
        }
        case OPEN -> frame(session.open(bytes));
        case CLOSED -> { }
      }
    } catch (ProtocolException | IllegalStateException | IllegalArgumentException | JacksonException e) {
      close("The peer session failed its checks: " + e.getMessage());
    }
  }

  private void frame(GspSession.Frame frame) {
    switch (frame.type()) {
      case GspSession.READY -> { }
      case GspSession.PING -> link.send(session.seal(GspSession.PONG, new byte[0]));
      case GspSession.PONG -> { }
      case GspSession.CLOSE -> close("The other GateRook closed the session");
      case GspSession.REKEY -> link.send(session.acceptRekey(frame.payload(), random));
      case GspSession.REKEY_ACK -> session.finishRekey(frame.payload());
      case GspSession.DATA, GspSession.PART -> {
        byte[] message = assembler.accept(frame);
        if (message != null) {
          message(TeamsJson.MAPPER.readTree(message));
        }
      }
      default -> close("An unknown frame arrived");
    }
    if (initiator && state == State.OPEN && session.needsRekey()) {
      link.send(session.startRekey(random));
    }
  }

  private void message(JsonNode message) {
    if (!message.isObject()) {
      close("A message that isn't a JSON object arrived");
      return;
    }
    if (initiator) {
      CompletableFuture<JsonNode> waiting = pending.get(message.path("id").asLong(-1));
      if (waiting != null) {
        waiting.complete(message);
      }
      return;
    }
    // The handler may take as long as a call takes: answer from a thread of its own, in order per session.
    Thread.ofVirtual().name("peer-request-" + grant).start(() -> {
      ObjectNode answer;
      try {
        answer = handler.apply(grant, message);
      } catch (RuntimeException e) {
        log.warn("A teammate's request on grant {} failed: {}", grant, e.toString());
        answer = PeerIngress.error(message.path("id").asLong(0), "failed", "The request failed on the host.");
      }
      try {
        send(answer);
      } catch (IllegalStateException e) {
        // The session closed while the request ran.
      }
    });
  }

  private void linkClosed(String reason) {
    close(reason == null ? "The connection to the other GateRook closed" : reason);
  }

  /** Ends the session: pending requests fail with {@code reason}, keys are wiped. */
  public synchronized void close(String reason) {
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
    opened.completeExceptionally(new IllegalStateException(reason));
    pending.values().forEach(f -> f.completeExceptionally(new IllegalStateException(reason)));
    if (session != null) {
      session.close();
    }
    link.close(reason);
  }

  @Override
  public void close() {
    close("Closed");
  }
}
