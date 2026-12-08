package com.gaterook.core.development;

import java.time.Duration;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The desktop app's browser host as the core sees it (docs/coding-agents.md §6.8): Electron main reads the commands
 * for the runs' browsers from one stream ({@code GET /internal/development/browser/commands}) and posts each answer
 * back by the command's id. One reader at a time: a new one ends the one before, and the commands still waiting for
 * an answer fail. Nothing is replayed after a reconnect.
 */
@Component
public final class BrowserHost {

  /** A failed browser call: a fixed code for the agent first, then a sentence. */
  public static final class Failure extends RuntimeException {
    private final String code;

    public Failure(String code, String message) {
      super(message);
      this.code = code;
    }

    public String code() {
      return code;
    }
  }

  /** One reader of the stream. */
  public static final class Reader {
    private Reader() {}
  }

  /** Commands that wait for the reader; more than this and the browser counts as busy. */
  private static final int QUEUE = 256;

  private final BlockingQueue<ObjectNode> queue = new LinkedBlockingQueue<>(QUEUE);
  private final Map<String, CompletableFuture<JsonNode>> waiting = new ConcurrentHashMap<>();
  private final AtomicLong ids = new AtomicLong();
  private volatile Reader reader;

  /** A new reader takes the stream. */
  public synchronized Reader attach() {
    reader = new Reader();
    queue.clear();
    failAll("The desktop app's browser reconnected. Try again.");
    return reader;
  }

  /** The reader went away. */
  public synchronized void detach(Reader gone) {
    if (reader == gone) {
      reader = null;
      queue.clear();
      failAll("The desktop app's browser went away.");
    }
  }

  /** Whether the desktop app reads the stream now. */
  public boolean attached() {
    return reader != null;
  }

  /**
   * The next command for {@code r}, or empty after {@code wait} (a heartbeat is due).
   *
   * @throws IllegalStateException when another reader took the stream
   */
  public Optional<ObjectNode> next(Reader r, Duration wait) throws InterruptedException {
    if (reader != r) {
      throw new IllegalStateException("Another reader took the stream");
    }
    ObjectNode next = queue.poll(wait.toMillis(), TimeUnit.MILLISECONDS);
    if (reader != r) {
      throw new IllegalStateException("Another reader took the stream");
    }
    return Optional.ofNullable(next);
  }

  /**
   * Sends {@code command} and waits up to {@code timeout} for its answer.
   *
   * @throws Failure {@code unavailable} without the desktop app, {@code timeout} without an answer in time,
   *                 {@code cancelled} when the waiting thread is interrupted
   */
  public JsonNode call(ObjectNode command, Duration timeout) {
    return begin(command).await(timeout);
  }

  /** Queue the command while its run still owns the grant, then release the run lock before waiting for a person. */
  synchronized Pending begin(ObjectNode command) {
    String id = "c" + ids.incrementAndGet();
    command.put("id", id);
    CompletableFuture<JsonNode> answer = new CompletableFuture<>();
    offer(command);
    waiting.put(id, answer);
    return new Pending(id, answer);
  }

  final class Pending {
    private final String id;
    private final CompletableFuture<JsonNode> answer;

    Pending(String id, CompletableFuture<JsonNode> answer) {
      this.id = id;
      this.answer = answer;
    }

    JsonNode await(Duration timeout) {
      try {
        return answer.get(timeout.toMillis(), TimeUnit.MILLISECONDS);
      } catch (TimeoutException e) {
        throw new Failure("timeout", "The desktop did not answer in time.");
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw new Failure("cancelled", "The call was cancelled.");
      } catch (ExecutionException e) {
        throw e.getCause() instanceof Failure f ? f : new Failure("unavailable", "The browser is unavailable.");
      } finally {
        waiting.remove(id);
      }
    }
  }

  /** Sends {@code command} without waiting for an answer: nothing happens without the desktop app. */
  public void send(ObjectNode command) {
    command.put("id", "c" + ids.incrementAndGet());
    try {
      offer(command);
    } catch (Failure e) {
      // Without the desktop app there is no browser to tell.
    }
  }

  /** The answer to command {@code id}; one nobody waits for any more is dropped. */
  public synchronized void answer(String id, JsonNode body) {
    CompletableFuture<JsonNode> f = id == null ? null : waiting.remove(id);
    if (f != null) {
      f.complete(body);
    }
  }

  private void offer(ObjectNode command) {
    if (reader == null) {
      throw new Failure("unavailable", "The browser works only while GateRook's desktop app runs.");
    }
    if (!queue.offer(command)) {
      throw new Failure("rate_limited", "The browser is busy. Wait a moment and try again.");
    }
  }

  /** A full queue must not discard a revocation. End the host stream so the desktop drops every personal grant. */
  synchronized void revoke(ObjectNode command) {
    if (reader == null) return;
    command.put("id", "c" + ids.incrementAndGet());
    if (!queue.offer(command)) detach(reader);
  }

  private void failAll(String why) {
    for (String id : Map.copyOf(waiting).keySet()) {
      CompletableFuture<JsonNode> f = waiting.remove(id);
      if (f != null) {
        f.completeExceptionally(new Failure("unavailable", why));
      }
    }
  }
}
