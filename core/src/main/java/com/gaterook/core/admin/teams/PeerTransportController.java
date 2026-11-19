package com.gaterook.core.admin.teams;

import com.gaterook.core.teams.PeerTransport;
import jakarta.servlet.ServletOutputStream;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Optional;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * The desktop app's peer transport (docs/teams.md §10, §13): Electron main reads the core's commands for its hidden
 * transport renderer as a stream of server-sent events and posts back what the renderer reports. Signaling and
 * frames use internal routes. The application's read-only view exposes just the classification of each live path.
 */
@RestController
@RegisterReflectionForBinding({PeerTransportController.Report.class, PeerTransport.Path.class})
class PeerTransportController {

  /** What one run of the transport reports: its id and its messages, in order. */
  record Report(String instance, JsonNode messages) {}

  private final PeerTransport transport;
  private final JsonMapper json;
  private final Duration heartbeat;

  PeerTransportController(PeerTransport transport, JsonMapper json,
      @Value("${gateway.events.heartbeat:15s}") Duration heartbeat) {
    this.transport = transport;
    this.json = json;
    this.heartbeat = heartbeat;
  }

  @GetMapping("/api/teams/peer-paths")
  List<PeerTransport.Path> paths() {
    return transport.paths();
  }

  /**
   * The commands for run {@code instance} of the transport, one event each: {@code open}, {@code signal},
   * {@code frame}, {@code close}. The stream has one reader; a new one ends the one before it, and when a reader
   * goes away its channels close.
   */
  @GetMapping(path = "/internal/peer/transport", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
  void commands(@RequestParam String instance, HttpServletResponse response) throws IOException {
    PeerTransport.Reader reader = transport.attach(instance);
    response.setStatus(HttpServletResponse.SC_OK);
    response.setContentType(MediaType.TEXT_EVENT_STREAM_VALUE);
    response.setCharacterEncoding(StandardCharsets.UTF_8.name());
    response.setHeader("X-Accel-Buffering", "no");
    ServletOutputStream out = response.getOutputStream();
    try {
      write(out, ": stream open\n\n");
      while (true) {
        Optional<ObjectNode> next = transport.next(reader, heartbeat);
        write(out, next.isPresent() ? "data: " + json.writeValueAsString(next.get()) + "\n\n" : ": heartbeat\n\n");
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (IllegalStateException | IOException e) {
      // Another reader took the stream, or this one went away.
    } finally {
      transport.detach(reader);
    }
  }

  /** What the transport reports: its signals, channels that opened or closed, frames that arrived. */
  @PostMapping("/internal/peer/transport")
  ResponseEntity<Void> report(@RequestBody Report report) {
    transport.report(report == null ? null : report.instance(), report == null ? null : report.messages());
    return ResponseEntity.noContent().build();
  }

  private static void write(ServletOutputStream out, String frame) throws IOException {
    out.write(frame.getBytes(StandardCharsets.UTF_8));
    out.flush();
  }
}
