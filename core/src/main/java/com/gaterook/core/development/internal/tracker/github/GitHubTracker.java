package com.gaterook.core.development.internal.tracker.github;

import com.gaterook.core.development.Capabilities;
import com.gaterook.core.development.ConnectForm;
import com.gaterook.core.development.CreateMeta;
import com.gaterook.core.development.CreateRequest;
import com.gaterook.core.development.CreateResult;
import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssueContext;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.IssueRef;
import com.gaterook.core.development.IssueSort;
import com.gaterook.core.development.IssueTransition;
import com.gaterook.core.development.RunSettings;
import com.gaterook.core.development.TrackerScope;
import com.gaterook.core.development.internal.git.PullState;
import com.gaterook.core.development.internal.git.Worktrees;
import com.gaterook.core.development.internal.tracker.IssueTracker;
import com.gaterook.core.development.internal.tracker.Link;
import com.gaterook.core.development.internal.tracker.OAuthApps;
import com.gaterook.core.development.internal.tracker.RunOptions;
import com.gaterook.core.development.internal.tracker.TrackerCursors;
import com.gaterook.core.development.internal.tracker.TrackerException;
import com.gaterook.core.development.internal.tracker.TrackerException.Kind;
import com.gaterook.core.development.internal.tracker.TrackerHttp;
import com.gaterook.core.development.internal.tracker.TrackerHttp.Reply;
import com.gaterook.core.development.internal.tracker.TrackerUrls;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * GitHub Issues over the REST API, on github.com or GitHub Enterprise Server ({@code https://host/api/v3}), with a
 * fine-grained personal access token or, on github.com, the token of a sign-in with GitHub. An issue's key is
 * {@code owner/repo#12}; it reaches the API only after the pattern check, and the renderer carries it as a query
 * parameter, never as a path segment. The issues listed for an
 * account include pull requests: they are dropped. Pages follow the {@code Link} header on the API's own origin only.
 *
 * <p>GitHub has no supported way to upload an image into an issue, so this tracker takes none ({@code attachments}
 * and {@code inlineImages} are false) and the pictures of a new issue are refused before they get here.
 */
@Component
public class GitHubTracker implements IssueTracker {

  public static final String KIND = "github";
  static final String PUBLIC_API = "https://api.github.com";

  private static final int PAGE = 30;
  private static final int MAX_TEXT = 65_000;
  private static final Pattern OWNER = Pattern.compile("[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})");
  private static final Pattern REPO = Pattern.compile("[A-Za-z0-9._-]{1,100}");
  private static final Pattern KEY = Pattern.compile("([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/([A-Za-z0-9._-]{1,100})#"
      + "([1-9][0-9]{0,9})");
  private static final Pattern SLUG = Pattern.compile("([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/([A-Za-z0-9._-]{1,100})");
  private static final Pattern DIGITS = Pattern.compile("[1-9][0-9]{0,9}");
  /** A commit's full name, SHA-1 or SHA-256. */
  private static final Pattern SHA = Pattern.compile("[0-9a-f]{40}|[0-9a-f]{64}");
  private static final Pattern LABEL = Pattern.compile("[^\\p{Cntrl},]{1,50}");
  private static final Pattern LOGIN = Pattern.compile("[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\\[bot])?");
  private static final Set<String> CREATE_FIELDS = Set.of("labels", "assignees", "assignee", "milestone");
  private static final Pattern RESTRICTED = Pattern.compile("OAuth App access restrictions", Pattern.CASE_INSENSITIVE);
  private static final Pattern RESTRICTING_ORG = Pattern.compile("`([A-Za-z0-9-]{1,39})`");
  /** Where a person asks an organization to let GateRook's OAuth app in. */
  static final String ACCESS_PAGE = "https://github.com/settings/connections/applications/"
      + OAuthApps.GITHUB_CLIENT_ID;
  private static final Capabilities CAPABILITIES = new Capabilities(false, false, false, false, false, false, false,
      true, true, true, false, true);
  private static final int MAX_PART = 4_000;
  private static final int MAX_COMMENTS = 5;
  private static final int MAX_LINKED = 20;
  private static final RunOptions RUN_OPTIONS = new RunOptions(List.of(
      new RunSettings.Part(RunOptions.COMMENTS, "Comments, the 5 newest", "comments", true),
      new RunSettings.Part(RunOptions.LABELS, "Labels", "labels", true),
      new RunSettings.Part(RunOptions.LINKED, "Titles of linked issues and pull requests", "linked issues", false)),
      "You are working on GitHub issue {key}: {title}.\n{description}\n{labels}\n{comments}\n{linked issues}\n"
          + RunOptions.CLOSING, new RunSettings.Offers(true), "In progress");

  private final TrackerHttp http;
  private final TrackerCursors cursors;
  private final JsonMapper json;
  private final GitHubIssueWorkflow workflow;

  public GitHubTracker(TrackerHttp http, TrackerCursors cursors, JsonMapper json, GitHubIssueWorkflow workflow) {
    this.http = http;
    this.cursors = cursors;
    this.json = json;
    this.workflow = workflow;
  }

  @Override
  public String kind() {
    return KIND;
  }

  @Override
  public String label() {
    return "GitHub";
  }

  @Override
  public Capabilities capabilities() {
    return CAPABILITIES;
  }

  @Override
  public ConnectForm connectForm() {
    return new ConnectForm("Leave empty for github.com, or the address of your GitHub Enterprise Server", false,
        List.of(new ConnectForm.Field("token", "Fine-grained personal access token", "secret",
            "Issues: read and write, on the repositories you use", true)));
  }

  /** github.com when empty; otherwise the Enterprise Server's address, whose API is {@code /api/v3}. */
  @Override
  public String baseUrl(String typed, boolean loopbackAllowed) {
    if (typed == null || typed.isBlank()) {
      return PUBLIC_API;
    }
    String url = TrackerUrls.normalize(typed, loopbackAllowed);
    if (url.equals("https://github.com") || url.equals(PUBLIC_API)) {
      return PUBLIC_API;
    }
    URI uri = URI.create(url);
    String path = uri.getRawPath() == null ? "" : uri.getRawPath();
    if (path.isEmpty()) {
      return url + "/api/v3";
    }
    if (path.equals("/api/v3")) {
      return url;
    }
    throw new TrackerException(Kind.INVALID, "Use the address of your GitHub Enterprise Server, like "
        + "https://github.example.com; its API is found under /api/v3.");
  }

  /** github.com's pages for the public API; an Enterprise Server's are on its own host. */
  @Override
  public String webOrigin(String baseUrl) {
    return TrackerUrls.origin(PUBLIC_API.equals(baseUrl) ? "https://github.com" : baseUrl);
  }

  // ── Sign-in ─────────────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public Identity connect(Link link) {
    JsonNode me = http.tree(http.require(fetch(link, uri(link, "/user")), "read your account"));
    String login = me.path("login").asString("");
    if (!LOGIN.matcher(login).matches()) {
      throw new TrackerException(Kind.INVALID, "GitHub did not say who the token belongs to.");
    }
    String name = me.path("name").asString("");
    return new Identity(login, cut(name.isBlank() ? login : name, 256),
        PUBLIC_API.equals(link.baseUrl()) ? "cloud" : "server");
  }

  // ── Issues ──────────────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public IssuePage myIssues(Link link, String cursor, IssueSort sort) {
    return assigned(link, "mine", "open", cursor, sort);
  }

  /** A closed issue is done on GitHub, whichever reason it was closed for. */
  @Override
  public IssuePage doneIssues(Link link, String cursor, IssueSort sort) {
    return assigned(link, "done", "closed", cursor, sort);
  }

  private IssuePage assigned(Link link, String list, String state, String cursor, IssueSort sort) {
    String request = sort.cursorKey(list);
    if (cursor != null && !cursor.isBlank()) {
      JsonNode at = cursors.open("github-issues", link.connectionId(), request, cursor);
      return pageOf(link, request, openUrl(link, at), "issues".equals(at.path("m").asString("")));
    }
    IssueSort by = sort.withoutRank();
    Reply reply = fetch(link, uri(link, "/issues?filter=assigned&state=" + state + "&sort=" + by.field()
        + "&direction=" + by.direction() + "&per_page=" + PAGE));
    if (reply.status() == 403 || reply.status() == 404 || reply.status() == 422) {
      // A token whose type /issues refuses (fine-grained tokens on some servers): the search finds the same issues.
      return pageOf(link, request, uri(link, "/search/issues?q=" + enc("is:issue is:" + state + " assignee:@me")
          + searchOrder(sort) + "&per_page=" + PAGE), false);
    }
    return pageFrom(link, request, http.require(reply, "list your issues"), true);
  }

  @Override
  public IssuePage search(Link link, String text, String cursor, IssueSort sort) {
    String typed = typed(text);
    return searchPage(link, "all:" + typed, typed.isEmpty() ? "is:issue involves:@me" : typed + " is:issue", cursor, sort);
  }

  @Override
  public IssuePage searchScope(Link link, String scope, String text, String cursor) {
    String repo = slug(scope).group();
    // The project comes from the run. Keep free text inside one phrase so it cannot introduce another qualifier.
    String phrase = typed(text).replace('"', ' ').replace('\\', ' ').strip();
    String query = "repo:" + repo + " is:issue" + (phrase.isEmpty() ? "" : " \"" + phrase + "\"");
    return searchPage(link, "project:" + query, query, cursor, IssueSort.UPDATED);
  }

  @Override
  public IssuePage unassigned(Link link, String text, String cursor, IssueSort sort) {
    String typed = typed(text);
    return searchPage(link, "unassigned:" + typed, typed.isEmpty() ? "is:issue is:open no:assignee involves:@me"
        : typed + " is:issue is:open no:assignee", cursor, sort);
  }

  /** What was typed, as one line of at most 200 characters. */
  private static String typed(String text) {
    String typed = text == null ? "" : text.replaceAll("[\\p{Cntrl}]+", " ").strip();
    return typed.length() > 200 ? typed.substring(0, 200) : typed;
  }

  /** GitHub has no rank: {@link IssueSort#RANK} lists the recently updated first. */
  private static String searchOrder(IssueSort sort) {
    IssueSort by = sort.withoutRank();
    return "&sort=" + by.field() + "&order=" + by.direction();
  }

  private IssuePage searchPage(Link link, String scope, String query, String cursor, IssueSort sort) {
    String request = sort.cursorKey(scope);
    if (cursor != null && !cursor.isBlank()) {
      return pageOf(link, request, openUrl(link, cursors.open("github-issues", link.connectionId(), request, cursor)),
          false);
    }
    return pageOf(link, request, uri(link, "/search/issues?q=" + enc(query) + searchOrder(sort) + "&per_page="
        + PAGE), false);
  }

  private IssuePage pageOf(Link link, String request, URI url, boolean listing) {
    return pageFrom(link, request, http.require(fetch(link, url), "list issues"), listing);
  }

  private IssuePage pageFrom(Link link, String request, Reply reply, boolean listing) {
    JsonNode body = http.tree(reply);
    JsonNode items = body.isArray() ? body : body.path("items");
    List<Issue> out = new ArrayList<>();
    for (JsonNode item : items) {
      if (!item.has("pull_request")) {
        row(link, item, false).ifPresent(out::add);
      }
    }
    String next = GitHubPagination.next(reply, apiBase(link)).map(u -> cursors.seal("github-issues",
        link.connectionId(), request, json.createObjectNode().put("u", u.toString()).put("m", listing ? "issues"
            : "search"))).orElse(null);
    return new IssuePage(out, next);
  }

  /** The URL a sealed cursor holds, checked again against the API's origin. */
  private URI openUrl(Link link, JsonNode at) {
    return GitHubPagination.checked(at.path("u").asString(""), apiBase(link)).orElseThrow(() -> new TrackerException(
        Kind.INVALID, "That page link is not valid any more. Start the list again."));
  }

  @Override
  public Issue get(Link link, String key) {
    return requiredRow(link, readIssue(link, key));
  }

  private JsonNode readIssue(Link link, String key) {
    Matcher m = key(key);
    JsonNode body = http.tree(http.require(fetch(link, uri(link, "/repos/" + m.group(1) + "/" + m.group(2)
        + "/issues/" + m.group(3))), "read the issue"));
    if (body.has("pull_request")) {
      throw new TrackerException(Kind.NOT_FOUND, "That number is a pull request, not an issue.");
    }
    String state = body.path("state").asString("");
    if (!"open".equals(state) && !"closed".equals(state)) {
      throw new TrackerException(Kind.INVALID, "GitHub did not return the issue's current state.");
    }
    return body;
  }

  private Issue requiredRow(Link link, JsonNode body) {
    return row(link, body, true).orElseThrow(() -> new TrackerException(Kind.INVALID,
        "GitHub answered with an issue GateRook can't read."));
  }

  /** The issue of a list or a single answer; the repository is read from its own URL, never from a path of ours. */
  private Optional<Issue> row(Link link, JsonNode n, boolean withBody) {
    String repo = repository(n.path("repository_url").asString(""), link);
    String url = n.path("html_url").asString("");
    if (repo == null && url.startsWith(web(link) + "/")) {
      String[] parts = url.substring(web(link).length() + 1).split("/");
      repo = parts.length >= 2 ? parts[0] + "/" + parts[1] : null;
    }
    int number = n.path("number").asInt(0);
    if (repo == null || number < 1 || !SLUG.matcher(repo).matches()) {
      return Optional.empty();
    }
    String state = n.path("state").asString("open");
    String key = repo + "#" + number;
    long issueId = n.path("id").asLong(0);
    String status = "closed".equals(state) ? "Done" : "Open";
    if (issueId > 0) {
      if ("open".equals(state)) {
        String local = workflow.status(link.connectionId(), issueId);
        if (local != null) status = local;
      } else if ("closed".equals(state) && withBody) {
        workflow.set(link.connectionId(), issueId, "Done");
      }
    }
    JsonNode assigned = n.path("assignee");
    String assignee = assigned.path("login").asString("");
    JsonNode assignees = n.path("assignees");
    boolean openAndUnassigned = n.path("state").asString("").equals("open") && assigned.isNull()
        && (assignees.isMissingNode() || assignees.isArray() && assignees.isEmpty());
    // The repository is the project and the workflow supplies the issue status.
    return Optional.of(new Issue(link.connectionId(), key, cut(n.path("title").asString(""), 512),
        status, null, assignee.isEmpty() ? null : assignee, web(link) + "/" + repo + "/issues/" + number,
        instant(n.path("updated_at").asString("")), withBody ? n.path("body").asString("") : null, repo,
        repo, null, "Done".equals(status) ? "done" : "Open".equals(status) ? "new" : "indeterminate",
        instant(n.path("created_at").asString("")), List.of(),
        assignee.isBlank() ? null : http.avatars().github(link, assigned.path("avatar_url").asString("")),
        openAndUnassigned));
  }

  // ── Repositories, create meta ───────────────────────────────────────────────────────────────────────────────

  /** {@code acme/api} for {@code acme/api#12}. */
  @Override
  public String scopeOf(String key) {
    Matcher m = KEY.matcher(key == null ? "" : key);
    return m.matches() && !m.group(2).equals(".") && !m.group(2).equals("..") ? m.group(1) + "/" + m.group(2) : null;
  }

  @Override
  public List<TrackerScope> scopes(Link link) {
    List<TrackerScope> out = new ArrayList<>();
    URI url = uri(link, "/user/repos?per_page=100&sort=updated");
    for (int page = 0; page < 3 && url != null; page++) {
      Reply reply = http.require(fetch(link, url), "list your repositories");
      for (JsonNode repo : http.tree(reply)) {
        String name = repo.path("full_name").asString("");
        if (SLUG.matcher(name).matches()) {
          out.add(new TrackerScope(name, name));
        }
      }
      url = GitHubPagination.next(reply, apiBase(link)).orElse(null);
    }
    return out;
  }

  @Override
  public CreateMeta createMeta(Link link, String scopeKey) {
    Matcher repo = slug(scopeKey);
    String base = "/repos/" + repo.group(1) + "/" + repo.group(2);
    List<CreateMeta.Option> labels = new ArrayList<>();
    for (JsonNode l : http.tree(http.require(fetch(link, uri(link, base + "/labels?per_page=100")), "read the labels"))) {
      String name = l.path("name").asString("");
      if (LABEL.matcher(name).matches()) {
        labels.add(new CreateMeta.Option(name, name));
      }
    }
    List<CreateMeta.Option> milestones = new ArrayList<>();
    optional(link, base + "/milestones?state=open&per_page=100", m -> {
      String number = m.path("number").asString(Integer.toString(m.path("number").asInt(0)));
      if (DIGITS.matcher(number).matches()) {
        milestones.add(new CreateMeta.Option(number, cut(m.path("title").asString(number), 128)));
      }
    });
    List<CreateMeta.Option> assignees = new ArrayList<>();
    optional(link, base + "/assignees?per_page=100", u -> {
      String login = u.path("login").asString("");
      if (LOGIN.matcher(login).matches()) {
        assignees.add(new CreateMeta.Option(login, login));
      }
    });
    return new CreateMeta(scopeKey, List.of(new CreateMeta.IssueType("issue", "Issue", List.of(
        new CreateMeta.FieldMeta("labels", "Labels", false, "multi", labels),
        new CreateMeta.FieldMeta("milestone", "Milestone", false, "select", milestones)))), assignees, List.of());
  }

  private void optional(Link link, String path, java.util.function.Consumer<JsonNode> each) {
    Reply reply = fetch(link, uri(link, path));
    if (reply.status() >= 200 && reply.status() < 300) {
      http.tree(reply).forEach(each);
    }
  }

  // ── Create and comment ───────────────────────────────────────────────────────────────────────────────

  @Override
  public CreateResult create(Link link, CreateRequest request) {
    Matcher repo = slug(request.scope());
    if (request.hasImages()) {
      throw new TrackerException(Kind.INVALID, "GitHub Issues can't take pictures from GateRook.");
    }
    String title = request.summary() == null ? "" : request.summary().replaceAll("[\\p{Cntrl}]+", " ").strip();
    String text = request.description() == null ? "" : request.description();
    if (title.isEmpty() || title.length() > 256 || text.length() > MAX_TEXT) {
      throw new TrackerException(Kind.INVALID, "The title must be 1 to 256 characters and the text at most 65,000.");
    }
    ObjectNode body = json.createObjectNode();
    body.put("title", title);
    body.put("body", text);
    List<String> labels = new ArrayList<>();
    List<String> assignees = new ArrayList<>();
    String milestone = null;
    JsonNode chosen = request.fields();
    if (chosen != null && !chosen.isNull() && !chosen.isMissingNode()) {
      if (!chosen.isObject()) {
        throw new TrackerException(Kind.INVALID, "The fields of the issue are not valid.");
      }
      for (Map.Entry<String, JsonNode> e : chosen.properties()) {
        if (!CREATE_FIELDS.contains(e.getKey())) {
          throw new TrackerException(Kind.INVALID, "GitHub Issues has no field '"
              + e.getKey().replaceAll("[^A-Za-z0-9_]", "?") + "'.");
        }
        switch (e.getKey()) {
          case "labels" -> strings(e.getValue(), LABEL, labels);
          case "assignees" -> strings(e.getValue(), LOGIN, assignees);
          case "assignee" -> strings(json.createArrayNode().add(e.getValue().asString("")), LOGIN, assignees);
          default -> {
            milestone = e.getValue().asString("");
            if (!DIGITS.matcher(milestone).matches()) {
              throw new TrackerException(Kind.INVALID, "The milestone is not valid.");
            }
          }
        }
      }
    }
    if (!labels.isEmpty()) {
      ArrayNode a = body.putArray("labels");
      labels.forEach(a::add);
    }
    if (!assignees.isEmpty()) {
      ArrayNode a = body.putArray("assignees");
      assignees.forEach(a::add);
    }
    if (milestone != null) {
      body.put("milestone", Integer.parseInt(milestone));
    }
    JsonNode made = http.tree(http.require(send(link, "POST", uri(link, "/repos/" + repo.group(1) + "/"
        + repo.group(2) + "/issues"), body), "create the issue"));
    int number = made.path("number").asInt(0);
    if (number < 1) {
      throw new TrackerException(Kind.UNCERTAIN, "GitHub made an issue but did not say which. Look in "
          + repo.group() + ".");
    }
    List<String> warnings = new ArrayList<>();
    // GitHub drops labels, assignees and a milestone without triage rights and still answers 201: say so.
    ignored(warnings, "labels", labels, names(made.path("labels"), "name"));
    ignored(warnings, "assignees", assignees, names(made.path("assignees"), "login"));
    if (milestone != null && !milestone.equals(made.path("milestone").path("number").asString(Integer.toString(
        made.path("milestone").path("number").asInt(0))))) {
      warnings.add("GitHub did not set the milestone: the token may lack triage rights on " + repo.group() + ".");
    }
    String key = repo.group() + "#" + number;
    return new CreateResult(new IssueRef(link.connectionId(), key), web(link) + "/" + repo.group() + "/issues/"
        + number, warnings);
  }

  private static void ignored(List<String> warnings, String what, List<String> asked, List<String> got) {
    List<String> lost = asked.stream().filter(a -> got.stream().noneMatch(g -> g.equalsIgnoreCase(a))).toList();
    if (!lost.isEmpty()) {
      warnings.add("GitHub did not apply the " + what + " " + String.join(", ", lost)
          + ": the token may lack triage rights.");
    }
  }

  private static List<String> names(JsonNode array, String field) {
    List<String> out = new ArrayList<>();
    for (JsonNode n : array) {
      out.add(n.path(field).asString(""));
    }
    return out;
  }

  private static void strings(JsonNode v, Pattern shape, List<String> into) {
    if (!v.isArray() || v.size() > 20) {
      throw new TrackerException(Kind.INVALID, "A list of the issue's fields is not valid.");
    }
    for (JsonNode one : v) {
      String s = one.asString("");
      if (!shape.matcher(s).matches()) {
        throw new TrackerException(Kind.INVALID, "A value of the issue's fields is not valid.");
      }
      if (!into.contains(s)) {
        into.add(s);
      }
    }
  }

  @Override
  public void comment(Link link, String key, String markdown) {
    Matcher m = key(key);
    if (markdown == null || markdown.isBlank() || markdown.length() > MAX_TEXT) {
      throw new TrackerException(Kind.INVALID, "The comment must have text, at most 65,000 characters.");
    }
    http.require(send(link, "POST", uri(link, "/repos/" + m.group(1) + "/" + m.group(2) + "/issues/" + m.group(3)
        + "/comments"), json.createObjectNode().put("body", markdown)), "comment on the issue");
  }

  @Override
  public List<String> statuses(Link link) {
    return List.of("Open", "In progress", "In Review", "Done");
  }

  @Override
  public StatusChoices statusChoices(Link link, String key) {
    JsonNode body = readIssue(link, key);
    Issue issue = requiredRow(link, body);
    long issueId = body.path("id").asLong(0);
    if (issueId <= 0) throw new TrackerException(Kind.INVALID, "GitHub did not return the issue ID.");
    if (!issue.key().equalsIgnoreCase(key)) {
      throw new TrackerException(Kind.INVALID, "GitHub returned a different issue. Refresh the task.");
    }
    List<IssueTransition> choices = "done".equals(issue.statusCategory())
        ? List.of(new IssueTransition("reopen", "Reopen on GitHub", "Open", "new"))
        : List.of(new IssueTransition("open", "Open", "Open", "new"),
            new IssueTransition("in-progress", "In progress", "In progress", "indeterminate"),
            new IssueTransition("in-review", "In Review", "In Review", "indeterminate"),
            new IssueTransition("close", "Close as completed on GitHub", "Done", "done"));
    return new StatusChoices(new StatusTarget(issue.key(), Long.toString(issueId)), issue.status(), choices.stream()
        .filter(choice -> !choice.status().equals(issue.status())).toList());
  }

  @Override
  public void applyStatus(Link link, StatusTarget target, IssueTransition transition) {
    Matcher m = key(target.address());
    long issueId = Long.parseLong(target.identity());
    if (Set.of("open", "in-progress", "in-review").contains(transition.id())) {
      workflow.set(link.connectionId(), issueId, transition.status());
      return;
    }
    String path = "/repos/" + m.group(1) + "/" + m.group(2) + "/issues/" + m.group(3);
    JsonNode updated = http.tree(setIssueState(link, path, transition.id()));
    String expected = "close".equals(transition.id()) ? "closed" : "open";
    if (!expected.equals(updated.path("state").asString("")) || updated.path("id").asLong(0) != issueId) {
      throw new TrackerException(Kind.UNCERTAIN, "GitHub did not confirm the selected state. Refresh the task list.");
    }
    workflow.set(link.connectionId(), issueId, transition.status());
  }

  private Reply setIssueState(Link link, String path, String id) {
    ObjectNode body = switch (id) {
      case "close" -> json.createObjectNode().put("state", "closed").put("state_reason", "completed");
      case "reopen" -> json.createObjectNode().put("state", "open").put("state_reason", "reopened");
      default -> throw new TrackerException(Kind.INVALID, "Choose an available issue state.");
    };
    return http.require(send(link, "PATCH", uri(link, path), body), "change the issue state");
  }

  // ── Runs: what an agent gets ────────────────────────────────────────────────────────────────────────────────

  @Override
  public RunOptions runOptions() {
    return RUN_OPTIONS;
  }

  /** The labels, the 5 newest comments and the issues and pull requests that mention it, each read only when asked. */
  @Override
  public IssueContext context(Link link, String key, Set<String> parts) {
    Matcher m = key(key);
    String issue = "/repos/" + m.group(1) + "/" + m.group(2) + "/issues/" + m.group(3);
    List<String> labels = List.of();
    List<IssueContext.Comment> comments = List.of();
    if (parts.contains(RunOptions.LABELS) || parts.contains(RunOptions.COMMENTS)) {
      JsonNode body = http.tree(http.require(fetch(link, uri(link, issue)), "read the issue"));
      if (parts.contains(RunOptions.LABELS)) {
        labels = names(body.path("labels"), "name").stream().map(l -> cut(l.strip(), 50)).filter(l -> !l.isEmpty())
            .limit(MAX_LINKED).toList();
      }
      if (parts.contains(RunOptions.COMMENTS)) {
        comments = comments(link, issue, body.path("comments").asInt(0));
      }
    }
    List<IssueContext.Linked> linked = parts.contains(RunOptions.LINKED) ? linked(link, issue, m.group(1) + "/"
        + m.group(2)) : List.of();
    return new IssueContext(null, comments, labels, linked);
  }

  /** The 5 newest of {@code count} comments: GitHub lists them oldest first, so from the last page back. */
  private List<IssueContext.Comment> comments(Link link, String issue, int count) {
    List<JsonNode> got = new ArrayList<>();
    // shortcut: at most 3 pages back, enough unless GitHub's count is far off.
    for (int page = (Math.max(0, count) + 99) / 100, read = 0; page >= 1 && got.size() < MAX_COMMENTS && read < 3;
        page--, read++) {
      List<JsonNode> these = new ArrayList<>();
      http.tree(http.require(fetch(link, uri(link, issue + "/comments?per_page=100&page=" + page)),
          "read the comments")).forEach(these::add);
      got.addAll(0, these);
    }
    List<IssueContext.Comment> out = new ArrayList<>();
    for (JsonNode c : got.subList(Math.max(0, got.size() - MAX_COMMENTS), got.size())) {
      String text = c.path("body").asString("").strip();
      if (!text.isEmpty()) {
        out.add(new IssueContext.Comment(cut(c.path("user").path("login").asString(""), 64),
            instant(c.path("created_at").asString("")), cut(text, MAX_PART)));
      }
    }
    return List.copyOf(out);
  }

  /** The issues and pull requests that mention the issue, from its timeline's first page. */
  private List<IssueContext.Linked> linked(Link link, String issue, String repository) {
    List<IssueContext.Linked> out = new ArrayList<>();
    JsonNode events = http.tree(http.require(fetch(link, uri(link, issue + "/timeline?per_page=100")),
        "read the issue's timeline"));
    for (JsonNode e : events) {
      JsonNode source = e.path("source").path("issue");
      String repo = source.path("repository").path("full_name").asString("");
      int number = source.path("number").asInt(0);
      if (!"cross-referenced".equals(e.path("event").asString("")) || number < 1 || !SLUG.matcher(repo).matches()
          || out.size() == MAX_LINKED) {
        continue;
      }
      String key = (repo.equalsIgnoreCase(repository) ? "" : repo) + "#" + number;
      if (out.stream().noneMatch(l -> l.key().equals(key))) {
        out.add(new IssueContext.Linked(key, "mentioned in", cut(source.path("title").asString("").strip(), 512),
            source.has("pull_request")));
      }
    }
    return List.copyOf(out);
  }

  @Override
  public String openPullRequest(Link link, String repository, String head, String base, String title, String body,
      boolean draft) {
    Matcher m = SLUG.matcher(repository == null ? "" : repository);
    if (!m.matches() || head == null || base == null || title == null || title.isBlank() || title.length() > 256
        || (body != null && body.length() > MAX_TEXT)) {
      throw new TrackerException(Kind.INVALID, "The pull request needs a repository, branches, a title of at most 256 "
          + "characters and a description of at most 65,000.");
    }
    ObjectNode request = json.createObjectNode().put("title", title).put("head", head).put("base", base)
        .put("body", body == null ? "" : body).put("draft", draft);
    Reply reply = http.require(send(link, "POST", uri(link, "/repos/" + m.group(1) + "/" + m.group(2) + "/pulls"),
        request), "open the pull request");
    String url;
    try {
      url = json.readTree(reply.body()).path("html_url").asString("");
    } catch (RuntimeException e) {
      url = "";
    }
    // The address the person opens must be the pull request on this connection's own site.
    String prefix = web(link) + "/" + m.group(1) + "/" + m.group(2);
    if (url.length() > 2048 || url.chars().anyMatch(c -> c <= 0x20 || c >= 0x7f)
        || !url.regionMatches(true, 0, prefix, 0, prefix.length())
        || !url.substring(prefix.length()).matches("/pull/[1-9][0-9]{0,9}")) {
      throw new TrackerException(Kind.INVALID, "GitHub answered without the pull request's address.");
    }
    return url;
  }

  @Override
  public PullState pullRequest(Link link, String repository, int number) {
    Matcher m = SLUG.matcher(repository == null ? "" : repository);
    if (!m.matches() || number < 1) {
      throw new TrackerException(Kind.INVALID, "GateRook reads a pull request by its repository and number.");
    }
    JsonNode pr = http.tree(http.require(fetch(link, uri(link, "/repos/" + m.group(1) + "/" + m.group(2) + "/pulls/"
        + number)), "read the pull request"));
    PullState state = pullState(link, m, pr);
    if (state.number() != number) {
      throw new TrackerException(Kind.INVALID, "GitHub answered with another pull request.");
    }
    return state;
  }

  @Override
  public Optional<PullState> pullRequestFrom(Link link, String repository, String head) {
    Matcher m = SLUG.matcher(repository == null ? "" : repository);
    if (!m.matches() || !Worktrees.validBranch(head)) {
      throw new TrackerException(Kind.INVALID, "GateRook looks for a pull request by its repository and branch.");
    }
    JsonNode list = http.tree(http.require(fetch(link, uri(link, "/repos/" + m.group(1) + "/" + m.group(2)
        + "/pulls?state=all&per_page=10&head=" + enc(m.group(1) + ":" + head))), "look for the pull request"));
    for (JsonNode pr : list) {
      JsonNode from = pr.path("head");
      // The same branch name in a fork is someone else's pull request.
      if (repository.equalsIgnoreCase(from.path("repo").path("full_name").asString(""))
          && head.equals(from.path("ref").asString(""))) {
        return Optional.of(pullState(link, m, pr));
      }
    }
    return Optional.empty();
  }

  @Override
  public String commitChecks(Link link, String repository, String sha) {
    Matcher m = SLUG.matcher(repository == null ? "" : repository);
    if (!m.matches() || sha == null || !SHA.matcher(sha).matches()) {
      throw new TrackerException(Kind.INVALID, "GateRook reads CI only on a commit's full name.");
    }
    String commit = "/repos/" + m.group(1) + "/" + m.group(2) + "/commits/" + sha;
    JsonNode runs = http.tree(http.require(fetch(link, uri(link, commit + "/check-runs?per_page=100")), "read CI"));
    JsonNode status = http.tree(http.require(fetch(link, uri(link, commit + "/status")), "read CI"));
    List<String> conclusions = new ArrayList<>();
    runs.path("check_runs").forEach(r -> conclusions.add("completed".equals(r.path("status").asString(""))
        ? r.path("conclusion").asString("") : null));
    List<String> statuses = new ArrayList<>();
    status.path("statuses").forEach(s -> statuses.add(s.path("state").asString("")));
    return PullState.ci(conclusions, statuses);
  }

  /**
   * A pull request as GitHub's JSON has it, with CI on its head commit: its address must be on this connection's own
   * site, in the repository asked for. A token that can't read checks leaves CI unknown.
   */
  private PullState pullState(Link link, Matcher m, JsonNode pr) {
    String url = pr.path("html_url").asString("");
    int number = pr.path("number").asInt(0);
    String prefix = web(link) + "/" + m.group(1) + "/" + m.group(2) + "/pull/";
    if (number < 1 || url.length() > 2048 || url.chars().anyMatch(c -> c <= 0x20 || c >= 0x7f)
        || !url.regionMatches(true, 0, prefix, 0, prefix.length())
        || !url.substring(prefix.length()).equals(Integer.toString(number))) {
      throw new TrackerException(Kind.INVALID, "GitHub answered with another pull request.");
    }
    Instant mergedAt = instant(pr.path("merged_at").asString(""));
    String state = mergedAt != null ? PullState.MERGED
        : "closed".equals(pr.path("state").asString("")) ? PullState.CLOSED : PullState.OPEN;
    String head = pr.path("head").path("sha").asString("");
    head = SHA.matcher(head).matches() ? head : null;
    String ci;
    try {
      ci = head == null ? PullState.NONE : commitChecks(link, m.group(0), head);
    } catch (TrackerException e) {
      ci = PullState.UNKNOWN;
    }
    String base = pr.path("base").path("ref").asString("");
    String merge = pr.path("merge_commit_sha").asString("");
    return new PullState(url, number, state, mergedAt, Worktrees.validBranch(base) ? base : null, head,
        mergedAt != null && SHA.matcher(merge).matches() ? merge : null, ci);
  }

  // ── Plumbing ────────────────────────────────────────────────────────────────────────────────────────────────

  private Reply fetch(Link link, URI uri) {
    return send(link, "GET", uri, null);
  }

  /** One request with the token opened for it and closed after; a GET may follow GitHub's moved-repository redirect once. */
  private Reply send(Link link, String method, URI uri, JsonNode body) {
    Map<String, String> headers = new LinkedHashMap<>();
    headers.put("Accept", "application/vnd.github+json");
    headers.put("X-GitHub-Api-Version", "2022-11-28");
    byte[] bytes = null;
    if (body != null) {
      headers.put("Content-Type", "application/json");
      bytes = json.writeValueAsBytes(body);
    }
    Reply reply = http.signed(link, new TrackerHttp.Request(method, uri, headers, bytes),
        token -> "Bearer " + new String(token), true);
    if (link.oauth() && reply.status() == 403) {
      restrictingOrganization(reply).ifPresent(org -> {
        throw new TrackerException(Kind.REJECTED, org + " restricts OAuth apps. Ask for access for GateRook: "
            + ACCESS_PAGE);
      });
    }
    return reply;
  }

  /**
   * The organization whose OAuth App access restrictions refused a sign-in's token (new organizations have them on):
   * its name only, never the rest of GitHub's text. "An organization" when GitHub's text names none GateRook can read.
   */
  private Optional<String> restrictingOrganization(Reply reply) {
    String message;
    try {
      message = json.readTree(reply.body()).path("message").asString("");
    } catch (RuntimeException e) {
      return Optional.empty();
    }
    if (!RESTRICTED.matcher(message).find()) {
      return Optional.empty();
    }
    Matcher org = RESTRICTING_ORG.matcher(message);
    return Optional.of(org.find() ? org.group(1) : "An organization");
  }

  private static URI apiBase(Link link) {
    return URI.create(link.baseUrl());
  }

  private static URI uri(Link link, String pathAndQuery) {
    return URI.create(link.baseUrl() + pathAndQuery);
  }

  /** github.com for the public API, the Enterprise Server's own address otherwise. */
  private static String web(Link link) {
    String base = link.baseUrl();
    if (PUBLIC_API.equals(base)) {
      return "https://github.com";
    }
    return base.endsWith("/api/v3") ? base.substring(0, base.length() - "/api/v3".length()) : base;
  }

  private static String repository(String repositoryUrl, Link link) {
    String marker = "/repos/";
    int at = repositoryUrl.indexOf(marker);
    if (repositoryUrl.isEmpty() || at < 0 || !repositoryUrl.startsWith(link.baseUrl() + marker)) {
      return null;
    }
    String slug = repositoryUrl.substring(at + marker.length());
    return SLUG.matcher(slug).matches() ? slug : null;
  }

  private static Matcher key(String key) {
    Matcher m = KEY.matcher(key == null ? "" : key);
    if (!m.matches() || m.group(2).equals(".") || m.group(2).equals("..")) {
      throw new TrackerException(Kind.INVALID, "That is not a GitHub issue key (like acme/api#12).");
    }
    return m;
  }

  private static Matcher slug(String scope) {
    Matcher m = SLUG.matcher(scope == null ? "" : scope);
    if (!m.matches() || m.group(2).equals(".") || m.group(2).equals("..")) {
      throw new TrackerException(Kind.INVALID, "Choose a repository (like acme/api).");
    }
    return m;
  }

  private static String cut(String text, int max) {
    return text.length() <= max ? text : text.substring(0, max);
  }

  private static Instant instant(String text) {
    try {
      return text.isEmpty() ? null : Instant.parse(text);
    } catch (DateTimeParseException e) {
      return null;
    }
  }

  private static String enc(String text) {
    return URLEncoder.encode(text, StandardCharsets.UTF_8).replace("+", "%20");
  }
}
