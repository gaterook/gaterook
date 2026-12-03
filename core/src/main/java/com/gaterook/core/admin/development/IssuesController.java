package com.gaterook.core.admin.development;

import com.gaterook.core.admin.ApiRequestException;
import com.gaterook.core.development.CreateMeta;
import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.IssueRef;
import com.gaterook.core.development.IssueSort;
import com.gaterook.core.development.IssueTransition;
import com.gaterook.core.development.Trackers;
import java.util.List;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/**
 * The issues of the connected trackers. Keys, search text and cursors come from the renderer and are checked by the
 * tracker that uses them; a key is a query parameter, never a path segment.
 */
@RestController
@RegisterReflectionForBinding({IssuePage.class, Trackers.CachedIssues.class, Issue[].class, Issue.class, Issue.Sprint.class, IssueRef.class, CreateMeta.class,
    CreateMeta.FieldMeta.class, CreateMeta.IssueType.class, CreateMeta.Option.class, Trackers.Created.class,
    Trackers.ImageInput.class, IssuesController.Create.class, IssueTransition.class, IssuesController.Transition.class})
class IssuesController {

  /** The pictures are base64 in the JSON: at most 5, 5 MiB each, 15 MiB in all (checked by {@link Trackers}). */
  record Create(String connection, String scope, String type, String summary, String description, JsonNode descriptionDoc,
      List<Trackers.ImageInput> images, JsonNode fields) {}

  record Transition(String connection, String key, String id, String fromStatus, String toStatus) {}

  private final Trackers trackers;

  IssuesController(Trackers trackers) {
    this.trackers = trackers;
  }

  /**
   * An empty connection merges results from every connection. The scope selects the ticket list.
   */
  @GetMapping("/api/development/issues")
  IssuePage issues(@RequestParam(name = "connection", required = false) String connection,
      @RequestParam(name = "scope", defaultValue = "mine") String scope,
      @RequestParam(name = "q", required = false) String q,
      @RequestParam(name = "cursor", required = false) String cursor,
      @RequestParam(name = "sort", defaultValue = "updated") String sort) {
    return trackers.issues(connection, list(scope), q, cursor, order(sort));
  }

  @GetMapping("/api/development/issues/cached")
  Trackers.CachedIssues cached(@RequestParam(name = "connection", required = false) String connection,
      @RequestParam(name = "scope", defaultValue = "mine") String scope,
      @RequestParam(name = "q", required = false) String q,
      @RequestParam(name = "sort", defaultValue = "updated") String sort) {
    return trackers.cachedIssues(connection, list(scope), q, order(sort));
  }

  private static Trackers.IssueList list(String scope) {
    return switch (scope) {
      case "mine" -> Trackers.IssueList.MINE;
      case "all" -> Trackers.IssueList.ALL;
      case "unassigned" -> Trackers.IssueList.UNASSIGNED;
      case "released" -> Trackers.IssueList.RELEASED;
      default -> throw ApiRequestException.unprocessable("Unknown list", "Choose mine, all, unassigned or released.", "/scope");
    };
  }

  private static IssueSort order(String sort) {
    return switch (sort) {
      case "filter" -> IssueSort.FILTER;
      case "updated" -> IssueSort.UPDATED;
      case "newest" -> IssueSort.NEWEST;
      case "oldest" -> IssueSort.OLDEST;
      default -> throw ApiRequestException.unprocessable("Unknown issue order", "Choose filter, updated, newest or oldest.", "/sort");
    };
  }

  @GetMapping("/api/development/issue")
  Issue issue(@RequestParam("connection") String connection, @RequestParam("key") String key) {
    return trackers.issue(connection, key);
  }

  @GetMapping("/api/development/connections/{connection}/avatars/{id:[a-f0-9]{64}}")
  ResponseEntity<byte[]> avatar(@PathVariable String connection, @PathVariable String id) {
    Trackers.Avatar image = trackers.avatar(connection, id);
    if (image == null) {
      return ResponseEntity.status(HttpStatus.NOT_FOUND).cacheControl(CacheControl.noStore()).build();
    }
    return ResponseEntity.ok().cacheControl(CacheControl.noStore()).header("X-Content-Type-Options", "nosniff")
        .contentType(MediaType.parseMediaType(image.mimeType())).body(image.data());
  }

  @GetMapping("/api/development/issue/transitions")
  List<IssueTransition> transitions(@RequestParam("connection") String connection, @RequestParam("key") String key) {
    return trackers.transitions(connection, key);
  }

  @PostMapping("/api/development/issue/transitions")
  IssueTransition transition(@RequestBody Transition request) {
    return trackers.transition(request.connection(), request.key(), request.id(), request.fromStatus(), request.toStatus());
  }

  @GetMapping("/api/development/create-meta")
  CreateMeta createMeta(@RequestParam("connection") String connection, @RequestParam("scope") String scope) {
    return trackers.createMeta(connection, scope);
  }

  @PostMapping("/api/development/issues")
  ResponseEntity<Trackers.Created> create(@RequestBody Create request) {
    Trackers.Created made = trackers.create(request.connection(), request.scope(), request.type(), request.summary(),
        request.description(), request.descriptionDoc(), request.images(), request.fields());
    return ResponseEntity.status(HttpStatus.CREATED).body(made);
  }
}
