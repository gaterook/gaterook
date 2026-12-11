package com.gaterook.core.platform.boot;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.time.Duration;
import java.util.Arrays;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * stdin of the core: the first line is the bootstrap, then the stream stays open for as long as Electron lives. EOF
 * means the parent is gone (a crash closes the pipe too), and the core exits instead of serving agents without a
 * window and without anyone to approve (ARCHITECTURE.md §7.1, A20).
 *
 * <p>A read that fails isn't EOF: on macOS and Linux stdin is a socket, and a process sharing it can leave it
 * non-blocking, so that reads fail while Electron still runs. The core logs the error, keeps reading so that EOF still
 * ends it, and exits once the process that started it ends.
 *
 * <p>One platform daemon thread does both: it reads the line, hands it over, and keeps reading (and discarding) until
 * EOF. A platform thread because the read blocks in native code for the whole life of the process.
 */
final class StdinChannel {

  private static final Logger log = LoggerFactory.getLogger(StdinChannel.class);

  /** The bootstrap line is small; anything longer is refused rather than buffered. */
  static final int MAX_LINE_BYTES = 64 * 1024;

  /** How long after a failed read stdin is read again: a stream that stays broken fails at once. */
  static final Duration RETRY = Duration.ofSeconds(1);

  private final InputStream in;
  private final Optional<Parent> parent;
  private final Duration retry;
  private final Runnable onGone;
  private final CompletableFuture<byte[]> line = new CompletableFuture<>();

  private StdinChannel(InputStream in, Optional<Parent> parent, Duration retry, Runnable onGone) {
    this.in = in;
    this.parent = parent;
    this.retry = retry;
    this.onGone = onGone;
  }

  /**
   * Starts the reader thread. {@code onGone} runs on it once Electron is gone: stdin closed (after the bootstrap line
   * or before it), or stdin failed and the process that started the core ended (at once when there is none).
   */
  static StdinChannel open(InputStream in, Runnable onGone) {
    return open(in, Parent.current(), RETRY, onGone);
  }

  static StdinChannel open(InputStream in, Optional<Parent> parent, Duration retry, Runnable onGone) {
    StdinChannel channel = new StdinChannel(in, parent, retry, onGone);
    Thread reader = Thread.ofPlatform().name("gateway-stdin").daemon(true).unstarted(channel::run);
    reader.start();
    return channel;
  }

  /**
   * The bootstrap line without its line break; the caller zeroes the array after parsing it.
   *
   * @throws GatewayStartupException {@code BOOTSTRAP_TIMEOUT} after {@code timeout}, {@code BOOTSTRAP_INVALID} when
   *     stdin closed first or the line is too long
   */
  byte[] awaitLine(Duration timeout) {
    try {
      return line.get(timeout.toMillis(), TimeUnit.MILLISECONDS);
    } catch (TimeoutException e) {
      throw new GatewayStartupException(StartupReason.BOOTSTRAP_TIMEOUT,
          "No bootstrap line on stdin within " + timeout.toSeconds() + " s: the core must be started by GateRook");
    } catch (ExecutionException e) {
      if (e.getCause() instanceof GatewayStartupException startup) {
        throw startup;
      }
      throw new GatewayStartupException(StartupReason.BOOTSTRAP_INVALID, "Can't read the bootstrap line", e.getCause());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new GatewayStartupException(StartupReason.BOOTSTRAP_TIMEOUT, "Interrupted while waiting for the bootstrap");
    }
  }

  private void run() {
    try {
      readLine();
      if (line.state() == Future.State.SUCCESS) {
        watch();
      } else {
        // The start failed and the launcher exits once it has said why.
        byte[] discard = new byte[4096];
        while (in.read(discard) >= 0) {
          // Drained until EOF.
        }
      }
    } catch (IOException e) {
      line.completeExceptionally(e);
    } finally {
      line.completeExceptionally(new GatewayStartupException(StartupReason.BOOTSTRAP_INVALID,
          "stdin closed before the bootstrap line"));
      onGone.run();
    }
  }

  /** After the bootstrap line: returns once Electron is gone, having logged how the core knows. */
  private void watch() {
    byte[] discard = new byte[4096];
    boolean failed = false;
    while (true) {
      try {
        if (in.read(discard) < 0) {
          log.info("stdin closed: GateRook's desktop app stopped the core or is gone; stopping");
          return;
        }
        // Nothing else is sent on stdin today; whatever comes is ignored until EOF.
      } catch (IOException e) {
        if (parent.isEmpty()) {
          log.warn("Can't read stdin ({}) and there is no parent process to watch instead; stopping", e.toString());
          return;
        }
        if (!failed) {
          failed = true;
          log.warn("Can't read stdin ({}); the core keeps running while the process that started it (PID {}) runs",
              e.toString(), parent.get().pid());
        }
        if (ended(parent.get())) {
          log.info("The process that started the core (PID {}) ended; stopping", parent.get().pid());
          return;
        }
      }
    }
  }

  /** Whether {@code parent} ends within {@link #retry}; a watch that can't go on counts as ended. */
  private boolean ended(Parent parent) {
    try {
      parent.exit().get(retry.toMillis(), TimeUnit.MILLISECONDS);
    } catch (TimeoutException e) {
      return false;
    } catch (ExecutionException e) {
      // Nothing watches it any more.
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    return true;
  }

  private void readLine() throws IOException {
    ByteArrayOutputStream buffer = new ByteArrayOutputStream(512);
    int b;
    while ((b = in.read()) >= 0) {
      if (b == '\n') {
        byte[] bytes = buffer.toByteArray();
        int length = bytes.length > 0 && bytes[bytes.length - 1] == '\r' ? bytes.length - 1 : bytes.length;
        byte[] result = Arrays.copyOf(bytes, length);
        Arrays.fill(bytes, (byte) 0);
        line.complete(result);
        return;
      }
      if (buffer.size() >= MAX_LINE_BYTES) {
        line.completeExceptionally(new GatewayStartupException(StartupReason.BOOTSTRAP_INVALID,
            "The bootstrap line is longer than " + MAX_LINE_BYTES + " bytes"));
        return;
      }
      buffer.write(b);
    }
  }

  /**
   * The process that started the core (Electron's main process) and its end. Watched from the start: a PID reused
   * after it ended isn't taken for it.
   */
  record Parent(long pid, CompletableFuture<?> exit) {

    static Optional<Parent> current() {
      return ProcessHandle.current().parent().map(p -> new Parent(p.pid(), p.onExit()));
    }
  }
}
