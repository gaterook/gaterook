package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.GspSession;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.Base64;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingDeque;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The core's end of the desktop app's peer transport (docs/teams.md §10). The transport is a hidden, sandboxed
 * renderer that owns the WebRTC connections; the desktop's main process pumps between it and the core: one stream of
 * commands from here (open a channel, a signal of the other device, a frame to send, close), and batches of what the
 * renderer reports coming back (its own signals, a channel that opened with the DTLS fingerprints of both ends,
 * frames that arrived, a channel that closed). Only ciphertext and signaling cross it: every key stays in the core,
 * which runs GSP/1 over each channel as a {@link PeerLink}.
 *
 * <p>The stream has one reader. When it goes away, or another run of the transport takes its place, every channel is
 * gone with it: a message that was written to a stream nobody read can't be told from one that arrived, and a session
 * with a frame missing ends anyway.
 */
@Component
public class DesktopTransport implements DisposableBean, org.springframework.context.SmartLifecycle {

  private static final Logger log = LoggerFactory.getLogger(DesktopTransport.class);
  /** Channels open at once: what the desktop's transport caps its peer connections at. */
  static final int MAX_CHANNELS = 32;
  /** Bytes that may wait for the desktop on one channel before the channel is given up as stuck. */
  static final long MAX_WAITING_BYTES = 16L * 1024 * 1024;
  /** Signals one channel's transport may report: an offer or an answer and its candidates are a handful. */
  static final int MAX_SIGNALS = 200;
  /**
   * Why a channel closed, by the transport's code, in the core's own words: nothing the renderer, the other computer
   * or the signaling writes reaches a person or an agent.
   */
  private static final Map<String, String> CLOSED = Map.of(
      "lost", "The connection to the other computer was lost",
      "failed", "The connection couldn't be set up",
      "protocol", "The other computer sent something that is no session message",
      "stuck", "The connection didn't keep up",
      "limit", "This computer carries as many team connections as it will");
  /** The largest message either end may send over a channel: a handshake message or one sealed frame. */
  static final int MAX_MESSAGE = Math.max(Gsp.MAX_HANDSHAKE_BYTES,
      GspSession.HEADER_BYTES + GspSession.MAX_PLAINTEXT + GspSession.TAG_BYTES);

  /** What the owner of a channel hears. None of these is called while a session holds its lock. */
  public interface Listener {
    /** A signal of this side (SDP or an ICE candidate) for the other device of the rendezvous. */
    void signal(ObjectNode payload);

    /**
     * The data channel is open; the fingerprints are those of both ends as this side's stack saw them.
     *
     * @param relayed whether its path goes through a TURN relay, whose credentials run out (or the stack didn't say)
     */
    void open(String localDtls, String remoteDtls, boolean relayed, PeerLink link);

    /** Whether the established channel can continue on its newly selected ICE pair. */
    boolean pathChanged(boolean relayed, String path);

    /** The channel closed before it opened, or couldn't be opened. */
    void failed(String reason);
  }

  /** A command for the desktop; {@code size} is what it adds to its channel's waiting bytes until it is read. */
  private record Out(ObjectNode message, Channel channel, int size) {}

  private final Map<String, Channel> channels = new ConcurrentHashMap<>();

  private final LinkedBlockingDeque<Out> outbound = new LinkedBlockingDeque<>();
  /** Taking the stream and letting it go happen one at a time. */
  private final Object streamLock = new Object();
  private final AtomicLong readers = new AtomicLong();
  private volatile Runnable onAttached = () -> {};
  private volatile Runnable onResumed = () -> {};
  /** Native wake notifications in the same burst need only one set of probes. Guarded by streamLock. */
  private long lastResume;
  /** The run of the desktop's transport that reads the stream now, or {@code null}. */
  private volatile String instance;

  void onAttached(Runnable listener) {
    onAttached = listener;
  }

  void onResumed(Runnable listener) {
    onResumed = listener;
  }

  private volatile long reader;
  private volatile boolean running;

  /** Whether a desktop transport reads the stream now. */
  public boolean attached() {
    return instance != null;
  }

  /** The selected ICE pair of a live channel. No addresses or signaling reach the application UI. */
  public String path(String session) {
    Channel channel = channels.get(session);
    return channel == null ? "unknown" : channel.path;
  }

  /**
   * Asks the transport to open the data channel of rendezvous {@code session}.
   *
   * @param initiator  whether this side offers (the recipient of remote access) or answers (the host)
   * @param iceServers the STUN and TURN servers of the rendezvous, as the Team Service issued them
   * @param relayOnly  whether only relayed paths may be used
   * @throws IllegalStateException when no transport is attached, or it carries as many channels as it will
   */
  public void open(String session, boolean initiator, ArrayNode iceServers, boolean relayOnly, Listener listener) {
    if (!attached()) {
      throw new IllegalStateException("No desktop transport is attached");
    }
    Channel channel = new Channel(session, listener);
    synchronized (channels) {
      if (channels.size() >= MAX_CHANNELS) {
        throw new IllegalStateException("The transport carries as many sessions as it will");
      }
      if (channels.putIfAbsent(session, channel) != null) {
        throw new IllegalStateException("This rendezvous has a channel already");
      }
    }
    ObjectNode command = TeamsJson.object().put("t", "open").put("session", session)
        .put("role", initiator ? "initiator" : "responder").put("relayOnly", relayOnly);
    command.set("iceServers", iceServers);
    outbound.add(new Out(command, null, 0));
  }

  /** Hands a signal of the other device of {@code session} to the transport. */
  public void signal(String session, ObjectNode payload) {
    if (channels.containsKey(session)) {
      ObjectNode command = TeamsJson.object().put("t", "signal").put("session", session);
      command.set("payload", payload);
      outbound.add(new Out(command, null, 0));
    }
  }

  /** Closes the channel of {@code session}, open or not. */
  public void close(String session, String reason) {
    Channel c = channels.get(session);
    if (c != null) {
      c.close(reason);
    }
  }

  /** Ends an established link from the transport side so its session also hears why it closed. */
  void interrupt(String session, String reason) {
    Channel channel = channels.get(session);
    if (channel != null) channel.remoteClosed(reason);
  }

  // ── The stream and its reader (the internal routes) ─────────────────────────────────────────────────────────

  /**
   * A run of the desktop's transport starts reading the stream. Whatever channels an earlier run had are gone.
   *
   * @return the reader's number, which {@link #next} and {@link #detach} take
   */
  public long attach(String transportInstance) {
    long mine;
    synchronized (streamLock) {
      mine = readers.incrementAndGet();
      // The reader before this one stops taking commands now: none of this run's can go to it.
      reader = mine;
      closeAll("The desktop's transport started again");
      outbound.clear();
      instance = transportInstance;
    }
    onAttached.run();
    return mine;
  }

  /** The next command for reader {@code number}, or empty after {@code timeout}; ends the reader that was replaced. */
  public Optional<ObjectNode> next(long number, Duration timeout) throws InterruptedException {
    long deadline = System.nanoTime() + timeout.toNanos();
    Out out = null;
    while (out == null) {
      if (reader != number || !running) {
        throw new IllegalStateException(running ? "Another reader took the stream" : "GateRook is stopping");
      }
      long left = deadline - System.nanoTime();
      if (left <= 0) {
        return Optional.empty();
      }
      // In short waits: a reader that was replaced, or a core that stops, ends its stream at once.
      out = outbound.poll(Math.min(left, TimeUnit.MILLISECONDS.toNanos(250)), TimeUnit.NANOSECONDS);
      if (out != null && reader != number) {
        // Replaced while it waited: the command belongs to the reader that took the stream.
        outbound.offerFirst(out);
        throw new IllegalStateException("Another reader took the stream");
      }
    }
    if (out.channel() != null) {
      out.channel().waiting.addAndGet(-out.size());
    }
    return Optional.of(out.message());
  }

  /** Reader {@code number} went away: its channels end. */
  public void detach(long number) {
    synchronized (streamLock) {
      if (reader == number) {
        instance = null;
        closeAll("The desktop's transport stopped");
        outbound.clear();
      }
    }
  }

  /**
   * What run {@code transportInstance} of the transport reports: one of {@code signal}, {@code open}, {@code frame},
   * {@code closed}. Electron main also reports {@code resumed} when the OS wakes from sleep.
   *
   * @throws IllegalStateException for a run that isn't the one reading the stream
   * @throws IllegalArgumentException for a message that isn't one of those
   */
  public void accept(String transportInstance, JsonNode message) {
    if (transportInstance == null || !transportInstance.equals(instance)) {
      throw new IllegalStateException("Another run of the transport is attached");
    }
    if ("resumed".equals(message.path("t").asString(""))) {
      if (message.size() != 1) throw new IllegalArgumentException("A resume report has no session or payload");
      synchronized (streamLock) {
        if (!transportInstance.equals(instance)) throw new IllegalStateException("Another run of the transport is attached");
        long now = System.nanoTime();
        if (lastResume != 0 && now - lastResume < TimeUnit.SECONDS.toNanos(1)) return;
        lastResume = now;
      }
      onResumed.run();
      return;
    }
    String session = message.path("session").asString("");
    Channel c = channels.get(session);
    if (c == null) {
      // A channel this side closed a moment ago: what still arrives for it is dropped.
      return;
    }
    switch (message.path("t").asString("")) {
      case "signal" -> {
        if (!(message.get("payload") instanceof ObjectNode payload)) {
          throw new IllegalArgumentException("A signal carries an object");
        }
        if (c.signals.incrementAndGet() > MAX_SIGNALS) {
          c.remoteClosed(CLOSED.get("protocol"));
          return;
        }
        c.listener.signal(payload);
      }
      // Anything but a plain "no" counts as relayed: such a session is replaced before the relay stops.
      case "open" -> {
        boolean relay = !message.path("relayed").isBoolean() || message.path("relayed").booleanValue();
        String path = switch (message.path("path").asString("")) {
          case "direct" -> relay ? "unknown" : "direct";
          case "relay" -> relay ? "relay" : "unknown";
          default -> "unknown";
        };
        c.opened(message.path("localDtls").asString(""), message.path("remoteDtls").asString(""), relay, path);
      }
      case "frame" -> {
        byte[] data;
        try {
          data = Base64.getDecoder().decode(message.path("data").asString(""));
        } catch (IllegalArgumentException e) {
          throw new IllegalArgumentException("A frame is base64");
        }
        if (data.length == 0 || data.length > MAX_MESSAGE) {
          c.remoteClosed("A message larger than GSP/1 allows");
          return;
        }
        c.frame(data);
      }
      case "closed" -> c.remoteClosed(CLOSED.getOrDefault(message.path("reason").asString(""),
          "The connection closed"));
      default -> throw new IllegalArgumentException("Unknown transport message");
    }
  }

  @Override
  public void destroy() {
    instance = null;
    closeAll("GateRook stopped");
  }

  // ── Lifecycle: the stream ends before the web server's graceful shutdown waits for it ──────────────────────

  @Override
  public void start() {
    running = true;
  }

  @Override
  public void stop() {
    running = false;
  }

  @Override
  public boolean isRunning() {
    return running;
  }

  /** The highest phase stops first: before graceful shutdown starts waiting for the open stream. */
  @Override
  public int getPhase() {
    return org.springframework.context.SmartLifecycle.DEFAULT_PHASE;
  }

  private void closeAll(String reason) {
    for (Channel c : channels.values().toArray(Channel[]::new)) {
      c.remoteClosed(reason);
    }
  }

  /** One data channel as the core's sessions use it. */
  private final class Channel implements PeerLink {
    final String session;
    final Listener listener;
    final AtomicInteger signals = new AtomicInteger();
    private final AtomicLong waiting = new AtomicLong();
    private volatile String closedReason;
    private final ArrayDeque<byte[]> early = new ArrayDeque<>();
    private volatile Consumer<byte[]> receiver;
    private volatile Consumer<String> closed;
    private volatile boolean open;
    private volatile String path = "unknown";
    private volatile boolean done;

    Channel(String session, Listener listener) {
      this.session = session;
      this.listener = listener;
    }

    /** Queues the message for the desktop and returns: never waits, never calls back. */
    @Override
    public void send(byte[] message) {
      if (done) {
        return;
      }
      String data = Base64.getEncoder().encodeToString(message);
      if (waiting.addAndGet(data.length()) > MAX_WAITING_BYTES) {
        // The desktop doesn't keep up. The session is told on a thread of its own: this call holds its lock.
        Thread.ofVirtual().name("peer-channel-stuck").start(() -> remoteClosed("The transport didn't keep up"));
        return;
      }
      outbound.add(new Out(TeamsJson.object().put("t", "frame").put("session", session).put("data", data), this,
          data.length()));
    }

    @Override
    public void onReceive(Consumer<byte[]> receiver) {
      synchronized (early) {
        this.receiver = receiver;
        while (!early.isEmpty()) {
          receiver.accept(early.poll());
        }
      }
    }

    @Override
    public void onClose(Consumer<String> closed) {
      this.closed = closed;
      String reason = closedReason;
      if (done && reason != null) {
        // It closed before anyone listened: told now, on a thread of its own, since the caller may hold a lock.
        Thread.ofVirtual().name("peer-channel-closed").start(() -> closed.accept(reason));
      }
    }

    @Override
    public void close(String reason) {
      if (done) {
        return;
      }
      done = true;
      closedReason = reason;
      channels.remove(session, this);
      // Why it closed stays here: the renderer has no use for it.
      outbound.add(new Out(TeamsJson.object().put("t", "close").put("session", session), null, 0));
      if (!open) {
        listener.failed(reason);
      }
    }

    void opened(String localDtls, String remoteDtls, boolean relayed, String selected) {
      if (done) return;
      if (open) {
        if (!listener.pathChanged(relayed, selected)) remoteClosed("The new ICE path violates the transport policy or has expired");
        else path = selected;
        return;
      }
      path = selected;
      open = true;
      listener.open(localDtls, remoteDtls, relayed, this);
    }

    void frame(byte[] data) {
      if (done) {
        return;
      }
      Consumer<byte[]> r;
      synchronized (early) {
        r = receiver;
        if (r == null) {
          if (early.size() < 64) {
            early.add(data);
          }
          return;
        }
      }
      r.accept(data);
    }

    /** The other end, or the transport, closed the channel. */
    void remoteClosed(String reason) {
      if (done) {
        return;
      }
      done = true;
      closedReason = reason;
      channels.remove(session, this);
      outbound.add(new Out(TeamsJson.object().put("t", "close").put("session", session), null, 0));
      Consumer<String> c = closed;
      if (c != null) {
        try {
          c.accept(reason);
        } catch (RuntimeException e) {
          log.debug("A closed channel's session failed to end: {}", e.toString());
        }
      }
      if (!open) {
        listener.failed(reason);
      }
    }
  }
}
