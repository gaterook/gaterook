package com.gaterook.core.admin.development;

import com.gaterook.core.development.BrowserHost;
import com.gaterook.core.development.RunBrowser;
import com.gaterook.core.development.internal.browser.DevServers;
import com.gaterook.core.platform.ProblemException;
import jakarta.servlet.ServletOutputStream;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Optional;
import java.util.Set;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * The runs' browsers (docs/coding-agents.md §6.8): what the task page shows and changes of a run's browser, and the
 * desktop app's browser host, which reads the commands as a stream of server-sent events and posts each answer back.
 */
@RestController
@RegisterReflectionForBinding({RunBrowser.View.class, RunBrowser.Site.class, DevServers.View.class})
class BrowserHostController {

  static final String ANSWERS = "/internal/development/browser/answers";

  private final RunBrowser browser;
  private final BrowserHost host;
  private final JsonMapper json;
  private final Duration heartbeat;

  BrowserHostController(RunBrowser browser, BrowserHost host, JsonMapper json,
      @Value("${gateway.events.heartbeat:15s}") Duration heartbeat) {
    this.browser = browser;
    this.host = host;
    this.json = json;
    this.heartbeat = heartbeat;
  }

  @GetMapping("/api/development/runs/{id}/browser")
  RunBrowser.View view(@PathVariable String id) {
    return browser.view(id);
  }

  /** {@code {site}}: the person withdraws an allowed site. */
  @PostMapping("/api/development/runs/{id}/browser/revoke")
  ResponseEntity<Void> revoke(@PathVariable String id, @RequestBody JsonNode body) {
    browser.revoke(id, StrictBody.text(StrictBody.object(body, Set.of("site")), "site"));
    return ResponseEntity.noContent().build();
  }

  /** {@code {serverId}}: the person stops a dev server of the run. */
  @PostMapping("/api/development/runs/{id}/browser/servers/stop")
  ResponseEntity<Void> stopServer(@PathVariable String id, @RequestBody JsonNode body) {
    try {
      browser.stopServer(id, StrictBody.text(StrictBody.object(body, Set.of("serverId")), "serverId"));
    } catch (BrowserHost.Failure e) {
      throw ProblemException.notFound("No such dev server", e.getMessage());
    }
    return ResponseEntity.noContent().build();
  }

  /** Closes the run's browser: its tabs, its sign-ins, its sites and its dev servers. */
  @PostMapping("/api/development/runs/{id}/browser/close")
  ResponseEntity<Void> close(@PathVariable String id) {
    browser.closeBrowser(id);
    return ResponseEntity.noContent().build();
  }

  /** The commands for the runs' browsers, one event each. One reader; a new one ends the one before. */
  @GetMapping(path = "/internal/development/browser/commands", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
  void commands(HttpServletResponse response) throws IOException {
    BrowserHost.Reader reader = host.attach();
    response.setStatus(HttpServletResponse.SC_OK);
    response.setContentType(MediaType.TEXT_EVENT_STREAM_VALUE);
    response.setCharacterEncoding(StandardCharsets.UTF_8.name());
    response.setHeader("X-Accel-Buffering", "no");
    ServletOutputStream out = response.getOutputStream();
    try {
      write(out, ": stream open\n\n");
      while (true) {
        Optional<ObjectNode> next = host.next(reader, heartbeat);
        write(out, next.isPresent() ? "data: " + json.writeValueAsString(next.get()) + "\n\n" : ": heartbeat\n\n");
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (IllegalStateException | IOException e) {
      // Another reader took the stream, or this one went away.
    } finally {
      host.detach(reader);
    }
  }

  /** The answer to one command: {@code {id, ok, ...}}. */
  @PostMapping(ANSWERS)
  ResponseEntity<Void> answer(@RequestBody JsonNode body) {
    if (body != null && body.isObject()) {
      host.answer(body.path("id").asString(null), body);
    }
    return ResponseEntity.noContent().build();
  }

  private static void write(ServletOutputStream out, String frame) throws IOException {
    out.write(frame.getBytes(StandardCharsets.UTF_8));
    out.flush();
  }
}
