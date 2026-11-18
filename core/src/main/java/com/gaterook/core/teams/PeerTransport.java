package com.gaterook.core.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.DesktopTransport;
import java.time.Duration;
import java.util.Optional;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The desktop app's peer transport as the core sees it (docs/teams.md §10): the desktop's main process reads a
 * stream of commands for its hidden transport renderer and posts back what the renderer reports. Only ciphertext and
 * signaling pass here; the sessions that run over the channels, and every key, stay in the core.
 */
@Service
public class PeerTransport {

  /** A reader of the command stream. */
  public record Reader(long number) {}

  private static final Pattern INSTANCE = Pattern.compile("[A-Za-z0-9_-]{8,64}");
  /** Messages one report may carry. */
  private static final int MAX_BATCH = 512;

  private final DesktopTransport transport;

  public PeerTransport(DesktopTransport transport) {
    this.transport = transport;
  }

  /**
   * Run {@code instance} of the desktop's transport starts reading commands; channels of an earlier run are gone.
   *
   * @throws ProblemException 422 for a run without a proper id
   */
  public Reader attach(String instance) {
    if (instance == null || !INSTANCE.matcher(instance).matches()) {
      throw ProblemException.unprocessable("Transport run needed", "Name the run of the transport that reads the "
          + "stream.", "/instance");
    }
    return new Reader(transport.attach(instance));
  }

  /**
   * The next command for {@code reader}, or empty after {@code timeout}.
   *
   * @throws IllegalStateException when another reader took the stream
   */
  public Optional<ObjectNode> next(Reader reader, Duration timeout) throws InterruptedException {
    return transport.next(reader.number(), timeout);
  }

  public void detach(Reader reader) {
    transport.detach(reader.number());
  }

  /**
   * What run {@code instance} of the transport reports, in order.
   *
   * @throws ProblemException 409 when that run doesn't read the stream (any more); 422 for a malformed report
   */
  public void report(String instance, JsonNode messages) {
    if (messages == null || !messages.isArray() || messages.size() > MAX_BATCH) {
      throw ProblemException.unprocessable("Report needed", "Send the transport's messages as a list of at most "
          + MAX_BATCH + ".", "/messages");
    }
    for (JsonNode message : messages) {
      try {
        transport.accept(instance, message);
      } catch (IllegalStateException e) {
        throw ProblemException.conflict("Another transport", "Another run of the transport reads the stream. Start "
            + "again.");
      } catch (IllegalArgumentException e) {
        throw ProblemException.unprocessable("Unknown message", e.getMessage() + ".", "/messages");
      }
    }
  }

  /** Whether a desktop transport is attached: without one, no session reaches another computer. */
  public boolean attached() {
    return transport.attached();
  }
}
