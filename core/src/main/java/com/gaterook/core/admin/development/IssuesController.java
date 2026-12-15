package com.gaterook.core.admin.development;

import com.gaterook.core.admin.ApiRequestException;
import com.gaterook.core.development.CreateMeta;
import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssueContext;
import com.gaterook.core.development.IssueDrafts;
import com.gaterook.core.development.IssueFields;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.IssueRef;
import com.gaterook.core.development.IssueSort;
import com.gaterook.core.development.IssueTransition;
import com.gaterook.core.development.Trackers;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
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
    Trackers.ImageInput.class, IssuesController.Create.class, IssueTransition.class, Trackers.IssueDetails.class,
    IssueContext.Image.class, IssueContext.Comment.class,
    IssueDrafts.Question.class, IssueDrafts.Proposal.class, IssueFields.class, IssueFields.Field.class,
    IssueFields.Option.class, Trackers.FieldEdited.class})
class IssuesController {

  /** The pictures are base64 in the JSON: at most 5, 5 MiB each, 15 MiB in all (checked by {@link Trackers}). */
  record Create(String connection, String scope, String type, String summary, String description, JsonNode descriptionDoc,
      List<Trackers.ImageInput> images, JsonNode fields) {}

  private final Trackers trackers;
  private final IssueDrafts drafts;

  IssuesController(Trackers trackers, IssueDrafts drafts) {
    this.trackers = trackers;
    this.drafts = drafts;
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
      case "done" -> Trackers.IssueList.DONE;
      default -> throw ApiRequestException.unprocessable("Unknown list", "Choose mine, done, all, unassigned or released.",
          "/scope");
    };
  }

  private static IssueSort order(String sort) {
    return switch (sort) {
      case "filter" -> IssueSort.FILTER;
      case "updated" -> IssueSort.UPDATED;
      case "newest" -> IssueSort.NEWEST;
      case "oldest" -> IssueSort.OLDEST;
      case "rank" -> IssueSort.RANK;
      default -> throw ApiRequestException.unprocessable("Unknown issue order", "Choose filter, rank, updated, newest or oldest.", "/sort");
    };
  }

  @GetMapping("/api/development/issue")
  Issue issue(@RequestParam("connection") String connection, @RequestParam("key") String key) {
    return trackers.issue(connection, key);
  }

  @GetMapping("/api/development/issue/details")
  ResponseEntity<Trackers.IssueDetails> issueDetails(@RequestParam("connection") String connection,
      @RequestParam("key") String key) {
    return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(trackers.issueDetails(connection, key));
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
  IssueTransition changeStatus(@RequestBody JsonNode body) {
    JsonNode request = StrictBody.object(body, Set.of("connection", "key", "id", "fromStatus", "toStatus"));
    String connection = StrictBody.text(request, "connection");
    String key = StrictBody.text(request, "key");
    Trackers.StatusSelection selected = trackers.selectStatus(connection, key, StrictBody.text(request, "id"),
        StrictBody.text(request, "fromStatus"), StrictBody.text(request, "toStatus"));
    return trackers.applySelectedStatus(connection, key, selected);
  }

  /** What the person may change in the issue and the values it has now, read fresh from its tracker. */
  @GetMapping("/api/development/issue/fields")
  ResponseEntity<IssueFields> issueFields(@RequestParam("connection") String connection,
      @RequestParam("key") String key) {
    return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(trackers.issueFields(connection, key));
  }

  /**
   * Changes one field: {@code from} is the value the person saw (text or null, or a list of ids), {@code to} the one
   * they chose, in the same shape. The core checks both against the field as the tracker has it now.
   */
  @PostMapping("/api/development/issue/fields")
  Trackers.FieldEdited editField(@RequestBody JsonNode body) {
    JsonNode request = StrictBody.object(body, Set.of("connection", "key", "field", "from", "to", "toDoc", "images"));
    if (!request.has("from") || !request.has("to")) {
      throw ApiRequestException.unprocessable("Field value", "Send the value you saw as from and the new one as to.",
          request.has("from") ? "/to" : "/from");
    }
    // A formatted text from the visual editor comes as toDoc, with the pictures pasted into it.
    List<Trackers.ImageInput> images = new ArrayList<>();
    JsonNode pictures = request.path("images");
    if (!pictures.isMissingNode()) {
      if (!pictures.isArray() || pictures.size() > Trackers.MAX_IMAGES) {
        throw ApiRequestException.unprocessable("Pictures", "Send up to " + Trackers.MAX_IMAGES + " pictures.", "/images");
      }
      for (JsonNode item : pictures) {
        JsonNode picture = StrictBody.object(item, Set.of("mimeType", "data"));
        images.add(new Trackers.ImageInput(StrictBody.text(picture, "mimeType"), StrictBody.text(picture, "data")));
      }
    }
    return trackers.editIssueField(StrictBody.text(request, "connection"), StrictBody.text(request, "key"),
        StrictBody.text(request, "field"), request.get("from"), request.get("to"), request.get("toDoc"), images);
  }

  /** People a person field of the issue can be set to; {@code q} narrows them by name. */
  @GetMapping("/api/development/issue/users")
  ResponseEntity<List<IssueFields.Option>> issueUsers(@RequestParam("connection") String connection,
      @RequestParam("key") String key, @RequestParam("field") String field,
      @RequestParam(name = "q", required = false) String q) {
    return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(trackers.issueUsers(connection, key, field, q));
  }

  @GetMapping("/api/development/create-meta")
  ResponseEntity<CreateMeta> createMeta(@RequestParam("connection") String connection, @RequestParam("scope") String scope,
      @RequestParam(name = "includeSprints", defaultValue = "true") boolean includeSprints) {
    return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(
        includeSprints ? trackers.createMeta(connection, scope) : trackers.createFields(connection, scope));
  }

  @GetMapping("/api/development/create-meta/sprints")
  ResponseEntity<List<CreateMeta.Option>> createSprints(@RequestParam("connection") String connection,
      @RequestParam("scope") String scope) {
    return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(trackers.createSprints(connection, scope));
  }

  @PostMapping("/api/development/issues")
  ResponseEntity<Trackers.Created> create(@RequestBody Create request) {
    Trackers.Created made = trackers.create(request.connection(), request.scope(), request.type(), request.summary(),
        request.description(), request.descriptionDoc(), request.images(), request.fields());
    return ResponseEntity.status(HttpStatus.CREATED).body(made);
  }

  @PostMapping("/api/development/issues/draft")
  IssueDrafts.Reply draft(@RequestBody JsonNode body) {
    JsonNode request = StrictBody.object(body, Set.of("agent", "accountId", "prompt", "clarifications", "images"));
    List<IssueDrafts.Clarification> turns = new ArrayList<>();
    JsonNode history = request.path("clarifications");
    if (!history.isMissingNode()) {
      if (!history.isArray() || history.size() > IssueDrafts.MAX_CLARIFICATIONS) {
        throw ApiRequestException.unprocessable("Clarifications", "Send up to three question and answer pairs.", "/clarifications");
      }
      for (JsonNode item : history) {
        JsonNode turn = StrictBody.object(item, Set.of("question", "answer"));
        turns.add(new IssueDrafts.Clarification(StrictBody.text(turn, "question"), StrictBody.text(turn, "answer")));
      }
    }
    List<Trackers.ImageInput> images = new ArrayList<>();
    JsonNode pictures = request.path("images");
    if (!pictures.isMissingNode()) {
      if (!pictures.isArray() || pictures.size() > Trackers.MAX_IMAGES) {
        throw ApiRequestException.unprocessable("Draft pictures", "Send up to " + Trackers.MAX_IMAGES + " pictures.", "/images");
      }
      for (JsonNode item : pictures) {
        JsonNode picture = StrictBody.object(item, Set.of("mimeType", "data"));
        images.add(new Trackers.ImageInput(StrictBody.text(picture, "mimeType"), StrictBody.text(picture, "data")));
      }
    }
    return drafts.draft(StrictBody.text(request, "agent"), StrictBody.text(request, "accountId"),
        StrictBody.text(request, "prompt"), turns, images);
  }
}
