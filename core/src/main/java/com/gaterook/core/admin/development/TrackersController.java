package com.gaterook.core.admin.development;

import com.gaterook.core.admin.ApiRequestException;
import com.gaterook.core.admin.Reasons;
import com.gaterook.core.development.Capabilities;
import com.gaterook.core.development.ConnectForm;
import com.gaterook.core.development.ConnectionView;
import com.gaterook.core.development.RunSettings;
import com.gaterook.core.development.TrackerScope;
import com.gaterook.core.development.Trackers;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/**
 * Issue trackers and their connections ({@code /api/development}). A token travels once, in the body of the request
 * that connects or replaces it; no answer, setup change or event carries it. The address of a connection can't be
 * changed: to use another, disconnect and connect again.
 */
@RestController
@RegisterReflectionForBinding({Trackers.Kind.class, Capabilities.class, ConnectForm.class, ConnectForm.Field.class,
    ConnectionView.class, TrackerScope.class, TrackersController.Connect.class, TrackersController.Change.class,
    TrackersController.NewToken.class, TrackersController.Disconnect.class, TrackersController.WebOrigin.class,
    RunSettings.class, RunSettings.Part.class, RunSettings.Offers.class})
class TrackersController {

  /** @param fields the connect form's answers; the field of kind {@code secret} ({@code token}) is the token */
  record Connect(String kind, String name, String baseUrl, Boolean allowPrivate, Map<String, String> fields) {
    @Override
    public String toString() {
      return "Connect[" + kind + ", " + name + "]";
    }
  }

  /** {@code baseUrl} is only here to be refused: the token would otherwise follow it to a new host. */
  record Change(Long version, String name, String baseUrl, Boolean allowPrivate, Map<String, String> fields) {}

  record NewToken(String token, String reason) {
    @Override
    public String toString() {
      return "NewToken[‹secret›]";
    }
  }

  record Disconnect(String reason) {}

  /** {@code https://host[:port]}, as a browser's {@code URL.origin} has it. */
  record WebOrigin(String origin) {}

  private final Trackers trackers;

  TrackersController(Trackers trackers) {
    this.trackers = trackers;
  }

  @GetMapping("/api/development/trackers")
  List<Trackers.Kind> kinds() {
    return trackers.kinds();
  }

  @GetMapping("/api/development/connections")
  List<ConnectionView> connections() {
    return trackers.connections();
  }

  @PostMapping("/api/development/connections")
  ResponseEntity<ConnectionView> connect(@RequestBody Connect request) {
    Map<String, String> answers = request.fields() == null ? new HashMap<>() : new HashMap<>(request.fields());
    String typed = answers.remove("token");
    // The token leaves the request's own map at once; the facade zeroes this copy.
    if (request.fields() != null) {
      request.fields().remove("token");
    }
    char[] token = typed == null ? new char[0] : typed.toCharArray();
    ConnectionView made = trackers.connect(request.kind(), request.name(), request.baseUrl(),
        Boolean.TRUE.equals(request.allowPrivate()), answers, token);
    return ResponseEntity.status(HttpStatus.CREATED).body(made);
  }

  @PatchMapping("/api/development/connections/{id}")
  ConnectionView change(@PathVariable String id, @RequestBody Change request) {
    if (request.version() == null) {
      throw ApiRequestException.unprocessable("Version needed", "Send the version you read.", "/version");
    }
    if (request.baseUrl() != null) {
      throw ApiRequestException.unprocessable("Address can't change",
          "Disconnect and connect again to use another address.", "/baseUrl");
    }
    return trackers.update(id, request.version(), request.name(), request.allowPrivate(), request.fields());
  }

  @PutMapping("/api/development/connections/{id}/issue-filter")
  ConnectionView issueFilter(@PathVariable String id, @RequestBody JsonNode request) {
    JsonNode body = StrictBody.object(request, Set.of("jql", "version"));
    String jql = body.has("jql") && body.get("jql").isNull() ? null : StrictBody.text(body, "jql");
    return trackers.saveIssueFilter(id, StrictBody.number(body, "version"), jql);
  }

  @PutMapping("/api/development/connections/{id}/credential")
  ConnectionView replaceCredential(@PathVariable String id, @RequestBody NewToken request) {
    String reason = Reasons.check(request.reason());
    return trackers.replaceCredential(id, request.token() == null ? new char[0] : request.token().toCharArray(),
        reason);
  }

  /**
   * The connection's settings for runs of its issues, with the statuses its tracker has to choose moves from; with
   * {@code statuses=false} the tracker isn't asked and the list is empty.
   */
  @GetMapping("/api/development/connections/{id}/settings")
  RunSettings runSettings(@PathVariable String id, @RequestParam(defaultValue = "true") boolean statuses) {
    return trackers.runSettings(id, statuses);
  }

  /**
   * {@code {parts?, template?, startStatus?, handOffComment?, handOffStatus?, worklog?, fixes?}}: what it names
   * changes, the rest stays; {@code parts} maps part ids to true or false, a null or blank {@code template} is the
   * tracker's again, a null status is no move.
   */
  @PutMapping("/api/development/connections/{id}/settings")
  RunSettings saveRunSettings(@PathVariable String id, @RequestBody JsonNode body) {
    return trackers.saveRunSettings(id, StrictBody.object(body, Set.of("parts", "template", "startStatus",
        "handOffComment", "handOffStatus", "worklog", "fixes")));
  }

  @DeleteMapping("/api/development/connections/{id}")
  ResponseEntity<Void> disconnect(@PathVariable String id, @RequestBody(required = false) Disconnect request) {
    trackers.disconnect(id, Reasons.check(request == null ? null : request.reason()));
    return ResponseEntity.noContent().build();
  }

  /** Electron main checks a link of the connection against this before it opens it; the renderer can't reach it. */
  @GetMapping("/internal/development-connections/{id}/web-origin")
  WebOrigin webOrigin(@PathVariable String id) {
    return new WebOrigin(trackers.webOrigin(id));
  }
}
