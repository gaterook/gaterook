package com.gaterook.core.development.internal.tracker.jira;

import static com.gaterook.core.development.internal.tracker.TrackerConnections.ISSUE_JQL;

import com.gaterook.core.development.Capabilities;
import com.gaterook.core.development.ConnectForm;
import com.gaterook.core.development.CreateMeta;
import com.gaterook.core.development.CreateRequest;
import com.gaterook.core.development.CreateResult;
import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssueContext;
import com.gaterook.core.development.IssueFields;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.IssueRef;
import com.gaterook.core.development.IssueSort;
import com.gaterook.core.development.IssueTransition;
import com.gaterook.core.development.RunSettings;
import com.gaterook.core.development.TrackerScope;
import com.gaterook.core.development.Trackers;
import com.gaterook.core.development.internal.tracker.IssueTracker;
import com.gaterook.core.development.internal.tracker.Link;
import com.gaterook.core.development.internal.tracker.RunOptions;
import com.gaterook.core.development.internal.tracker.TrackerCursors;
import com.gaterook.core.development.internal.tracker.TrackerException;
import com.gaterook.core.development.internal.tracker.TrackerException.Kind;
import com.gaterook.core.development.internal.tracker.TrackerHttp;
import com.gaterook.core.development.internal.tracker.TrackerHttp.Reply;
import com.gaterook.core.development.internal.tracker.TrackerUrls;
import java.math.BigDecimal;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.regex.Pattern;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Jira over REST v2, which Cloud and Data Center share. Cloud signs in with the account's email and an API token
 * (Basic); Data Center with a personal access token (Bearer). Which one it is, {@code serverInfo} says. A Jira Cloud
 * sign-in with Atlassian sends its access token (Bearer) to Atlassian's API for the site ({@link Link#apiUrl}), while
 * the links to issues keep the site's own address. Cloud searches with {@code /search/jql} and a page token; Data
 * Center with {@code /search} and {@code startAt}.
 *
 * <p>A new issue is made first, then its pictures are attached ({@code X-Atlassian-Token: no-check}, a multipart body
 * written by hand) and only then the description is updated with wiki markup naming them: a picture that fails to
 * upload leaves the issue made, with a warning, never a description that points at nothing.
 */
@Component
public class JiraTracker implements IssueTracker {

  public static final String KIND = "jira";
  static final String CLOUD = "cloud";
  static final String DATA_CENTER = "datacenter";

  private static final int PAGE = 25;
  private static final int MAX_SUMMARY = 255;
  private static final int MAX_TEXT = 32_000;
  private static final int MAX_SCRUM_BOARDS = 10;
  private static final int MAX_TYPES_WITH_FIELDS = 10;
  private static final String LIST_FIELDS = "summary,status,priority,assignee,updated,created,project,issuetype,resolution";
  private static final Set<String> STATUS_CATEGORIES = Set.of("new", "indeterminate", "done");
  private static final Set<String> SPRINT_STATES = Set.of("active", "future", "closed");
  private static final Pattern LEGACY_SPRINT_SEPARATOR = Pattern.compile(",(?=[a-zA-Z][a-zA-Z0-9]*=)");
  private static final Pattern DIGITS = Pattern.compile("[0-9]{1,18}");
  private static final Pattern CUSTOM_FIELD = Pattern.compile("customfield_[0-9]{1,9}");
  private static final Pattern USER_ID = Pattern.compile("[A-Za-z0-9:@._-]{1,128}");
  private static final Pattern LABEL = Pattern.compile("[^\\s]{1,255}");
  private static final Pattern NAME = Pattern.compile("[\\p{L}\\p{N} ._()-]{1,64}");
  private static final Set<String> NOT_FIELDS = Set.of("summary", "description", "project", "issuetype", "reporter",
      "attachment", "issuelinks", "parent", "timetracking");
  private static final DateTimeFormatter JIRA_TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSSZ");

  private static final Capabilities CAPABILITIES = new Capabilities(true, true, true, true, true, true, true, true,
      true, false, true, false, true);
  /** A field id Jira names in a URL: a system field's ({@code duedate}) or a custom one's ({@code customfield_10020}). */
  private static final Pattern EDIT_FIELD = Pattern.compile("[a-z][A-Za-z0-9]{0,63}|customfield_[0-9]{1,9}");
  /** Shown elsewhere (comments, attachments), moved by the workflow (status, resolution) or kept by Jira itself. */
  private static final Set<String> NOT_EDITED = Set.of("project", "status", "resolution", "comment", "attachment",
      "issuelinks", "worklog", "timetracking", "thumbnail", "watches", "votes", "creator", "created", "updated",
      "lastViewed", "resolutiondate", "progress", "aggregateprogress", "statuscategorychangedate");
  /** How a person reads an issue: its summary, the fields of its header, its description; then the rest. */
  private static final List<String> FIRST_FIELDS = List.of("summary", "issuetype", "priority", "assignee", "reporter",
      "description");
  private static final String SPRINT_FIELD = "com.pyxis.greenhopper.jira:gh-sprint";
  private static final int MAX_EDIT_FIELDS = 150;
  private static final int MAX_OPTIONS = 200;
  private static final int MAX_CHOICES = 100;
  private static final int MAX_PEOPLE = 50;
  /** The longest acceptance criteria or comment an agent gets. */
  private static final int MAX_PART = 4_000;
  private static final int MAX_COMMENTS = 5;
  private static final int MAX_LINKED = 20;
  private static final Set<String> IMAGE_TYPES = Set.of("image/png", "image/jpeg", "image/gif", "image/webp");
  private static final Pattern NUMBERED_SCREENSHOT = Pattern.compile("screenshot-[1-5]\\.(?:png|jpg|gif|webp)");
  private static final RunOptions RUN_OPTIONS = new RunOptions(List.of(
      new RunSettings.Part(RunOptions.ACCEPTANCE_CRITERIA, "Acceptance criteria", "acceptance criteria", true),
      new RunSettings.Part(RunOptions.COMMENTS, "Comments, the 5 newest", "comments", true),
      new RunSettings.Part(RunOptions.IMAGES, "Images, such as pasted screenshots", null, true),
      new RunSettings.Part(RunOptions.LINKED, "Titles of linked issues", "linked issues", false)),
      "You are working on Jira issue {key}: {summary}.\n{description}\n{acceptance criteria}\n{comments}\n"
          + "{linked issues}\n" + RunOptions.CLOSING, new RunSettings.Offers(true), "In Progress");

  /** How long a site's field ids serve again ({@link #fieldIds}). */
  static final Duration FIELD_IDS_FRESH = Duration.ofMinutes(10);
  /** A read made beside another, on a virtual thread of its own. */
  private static final Executor BESIDE = task -> Thread.ofVirtual().name("jira-read").start(task);

  private final TrackerHttp http;
  private final TrackerCursors cursors;
  private final JsonMapper json;
  /** The sites' field ids, by connection, API address and login. */
  private final Map<String, FieldIds> fieldIds = new ConcurrentHashMap<>();
  /** When a site last refused to order by Rank (no Jira Software), by the same key; it is asked again after a while. */
  private final Map<String, Long> withoutRank = new ConcurrentHashMap<>();

  public JiraTracker(TrackerHttp http, TrackerCursors cursors, JsonMapper json) {
    this.http = http;
    this.cursors = cursors;
    this.json = json;
  }

  @Override
  public String kind() {
    return KIND;
  }

  @Override
  public String label() {
    return "Jira";
  }

  @Override
  public Capabilities capabilities() {
    return CAPABILITIES;
  }

  @Override
  public ConnectForm connectForm() {
    return new ConnectForm("https://acme.atlassian.net or your Jira Data Center address", true, List.of(
        new ConnectForm.Field("email", "Email (Jira Cloud only)", "text", "The email of your Atlassian account",
            false),
        new ConnectForm.Field("token", "API token or personal access token", "secret",
            "Jira Cloud: an API token. Data Center: a personal access token", true)));
  }

  @Override
  public String baseUrl(String typed, boolean loopbackAllowed) {
    return TrackerUrls.normalize(typed, loopbackAllowed);
  }

  // ── Sign-in ─────────────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public Identity connect(Link link) {
    if (link.oauth()) {
      // A sign-in with Atlassian is Jira Cloud's by itself, and Atlassian's API answers nothing without the token.
      JsonNode me = http.tree(http.require(send(link, "GET", "/rest/api/2/myself", null, null, true),
          "read your account"));
      String id = first(me, "accountId");
      if (id.isEmpty()) {
        throw new TrackerException(Kind.INVALID, "Jira did not say who signed in.");
      }
      return new Identity(cut(id, 128), cut(first(me, "displayName", "name"), 256), CLOUD);
    }
    Reply info = send(link, "GET", "/rest/api/2/serverInfo", null, null, false);
    String deployment;
    if (info.status() >= 200 && info.status() < 300) {
      deployment = "Cloud".equalsIgnoreCase(http.tree(info).path("deploymentType").asString("")) ? CLOUD : DATA_CENTER;
    } else if (info.status() == 401 || info.status() == 403) {
      deployment = link.login() == null || link.login().isBlank() ? DATA_CENTER : CLOUD;
    } else {
      throw http.failure(info, "read the Jira version");
    }
    Link known = new Link(link.connectionId(), link.name(), link.baseUrl(), deployment,
        CLOUD.equals(deployment) ? link.login() : null, link.settings(), link.allowPrivate(), link.credential());
    if (CLOUD.equals(deployment) && (known.login() == null || known.login().isBlank())) {
      throw new TrackerException(Kind.INVALID, "Jira Cloud signs in with your Atlassian email and an API token. "
          + "Enter the email.");
    }
    JsonNode me = http.tree(http.require(send(known, "GET", "/rest/api/2/myself", null, null, true),
        "read your account"));
    String id = first(me, "accountId", "key", "name");
    if (id.isEmpty()) {
      throw new TrackerException(Kind.INVALID, "Jira did not say who the token belongs to.");
    }
    return new Identity(cut(id, 128), cut(first(me, "displayName", "name"), 256), deployment);
  }

  // ── Issues ──────────────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public IssuePage myIssues(Link link, String cursor, IssueSort sort) {
    String jql = link.settings().get(ISSUE_JQL);
    return jql == null ? page(link, "mine", new Jql.Filter(Jql.MINE, ""), cursor, sort)
        : page(link, "custom:" + jql, Jql.Filter.custom(jql), cursor, sort);
  }

  @Override
  public IssuePage doneIssues(Link link, String cursor, IssueSort sort) {
    String jql = link.settings().get(ISSUE_JQL);
    Jql.Filter list = jql == null ? new Jql.Filter(Jql.MINE_DONE, "") : Jql.Filter.custom(jql);
    Jql.Filter done = jql == null ? list : new Jql.Filter(Jql.and(list.predicate(), Jql.DONE), list.order());
    return page(link, jql == null ? "done" : "done:" + jql, done, cursor, sort, null, false);
  }

  @Override
  public IssuePage search(Link link, String text, String cursor, IssueSort sort) {
    return page(link, "all:" + (text == null ? "" : text), new Jql.Filter(Jql.matching(text), ""), cursor, sort);
  }

  @Override
  public IssuePage searchScope(Link link, String scope, String text, String cursor) {
    String predicate = Jql.and("project = \"" + project(scope) + "\"", Jql.matching(text));
    return page(link, "project:" + predicate, new Jql.Filter(predicate, ""), cursor, IssueSort.UPDATED, scope, true);
  }

  @Override
  public IssuePage unassigned(Link link, String text, String cursor, IssueSort sort) {
    return page(link, "unassigned:" + (text == null ? "" : text), new Jql.Filter(Jql.and(Jql.UNASSIGNED, Jql.matching(text)), ""), cursor,
        sort);
  }

  @Override
  public IssuePage released(Link link, String text, String cursor, IssueSort sort) {
    // Jira can reject a JQL status name that none of the account's workflows use.
    if (cursor == null && statusList(link).valueStream()
        .noneMatch(s -> "Released".equalsIgnoreCase(s.path("name").asString("").strip()))) {
      return new IssuePage(List.of(), null);
    }
    String filter = Jql.and("status = \"Released\"", Jql.matching(text));
    return page(link, "released:" + filter, new Jql.Filter(filter, ""), cursor, sort, null, false);
  }

  private enum Phase { ALL, ACTIVE, REMAINING }

  /** Fetch active sprint work before other issues, even when the active work would otherwise be many pages away. */
  private IssuePage page(Link link, String request, Jql.Filter filter, String cursor, IssueSort sort) {
    return page(link, request, filter, cursor, sort, null, true);
  }

  private IssuePage page(Link link, String request, Jql.Filter filter, String cursor, IssueSort sort, String scope,
      boolean includeSprints) {
    String binding = sort.cursorKey(request);
    JsonNode at = cursor == null || cursor.isBlank() ? null : cursors.open("jira-search", link.connectionId(),
        binding, cursor);
    Phase phase = at == null ? Phase.ALL : switch (at.path("phase").asString("all")) {
      case "all" -> Phase.ALL;
      case "active" -> Phase.ACTIVE;
      case "remaining" -> Phase.REMAINING;
      default -> throw invalidPage();
    };
    String start = at == null ? "" : pageStart(at, phase, CLOUD.equals(link.deployment()));
    // A cursor from a previous version has only its page offset. Preserve its original, undivided search.
    String field = at != null && at.has("phase") ? at.path("field").asString(null)
        : includeSprints ? sprintField(link).orElse(null) : null;
    if ((field == null && phase != Phase.ALL) || (field != null && !CUSTOM_FIELD.matcher(field).matches())) {
      throw invalidPage();
    }
    if (at == null && field != null) {
      phase = Phase.ACTIVE;
    }

    Reply reply = search(link, filter, sort, field, phase, start, PAGE);
    if (reply.status() == 400 && at == null && phase == Phase.ACTIVE) {
      // Some Jira installations expose the field but do not offer the openSprints() JQL function.
      phase = Phase.ALL;
      reply = search(link, filter, sort, field, phase, "", PAGE);
    }
    IssuePage result = readPage(link, reply, binding, field, phase, scope);
    if (phase != Phase.ACTIVE || result.next() != null) {
      return result;
    }
    int space = PAGE - result.items().size();
    if (space <= 0) {
      ObjectNode next = position(Phase.REMAINING, field);
      return new IssuePage(result.items(), cursors.seal("jira-search", link.connectionId(), binding, next));
    }
    Reply remaining = search(link, filter, sort, field, Phase.REMAINING, "", space);
    IssuePage rest = readPage(link, remaining, binding, field, Phase.REMAINING, scope);
    List<Issue> items = new ArrayList<>(result.items());
    Set<String> seen = new LinkedHashSet<>();
    items.forEach(i -> seen.add(i.key()));
    rest.items().stream().filter(i -> seen.add(i.key())).forEach(items::add);
    return new IssuePage(items, rest.next());
  }

  private static String pageStart(JsonNode at, Phase phase, boolean cloud) {
    if (phase == Phase.REMAINING && !at.has("t") && !at.has("s")) {
      return "";
    }
    if (cloud) {
      String token = at.path("t").asString("");
      if (token.isEmpty() || token.length() > 2048 || token.chars().anyMatch(c -> c < 0x20 || c > 0x7e)) {
        throw invalidPage();
      }
      return "&nextPageToken=" + enc(token);
    }
    long from = at.path("s").asLong(-1);
    if (from < 0 || from > 100_000) {
      throw invalidPage();
    }
    return "&startAt=" + from;
  }

  private static TrackerException invalidPage() {
    return new TrackerException(Kind.INVALID, "That page link is not valid any more. Start the list again.");
  }

  /**
   * One page of a search. In {@link IssueSort#RANK} on a site that can't order by Rank (Jira without Jira Software
   * answers 400), the same page comes the recently updated first, and the site is remembered for a while.
   */
  private Reply search(Link link, Jql.Filter query, IssueSort sort, String field, Phase phase, String start, int size) {
    String site = site(link);
    Long refused = withoutRank.get(site);
    boolean ranks = refused == null || System.nanoTime() - refused >= FIELD_IDS_FRESH.toNanos();
    IssueSort order = sort == IssueSort.RANK && !ranks ? IssueSort.UPDATED : sort;
    Reply reply = searchIn(link, query, order, field, phase, start, size);
    if (order == IssueSort.RANK && reply.status() == 400) {
      Reply updated = searchIn(link, query, IssueSort.UPDATED, field, phase, start, size);
      // Another refusal, such as openSprints() a site doesn't offer, stays the caller's to handle.
      if (updated.status() >= 200 && updated.status() < 300) {
        withoutRank.put(site, System.nanoTime());
        return updated;
      }
    }
    return reply;
  }

  private Reply searchIn(Link link, Jql.Filter query, IssueSort sort, String field, Phase phase, String start, int size) {
    String filter = query.predicate();
    if (phase != Phase.ALL) {
      // The site's field id also works on sites where several fields are named Sprint.
      String sprint = "cf[" + field.substring("customfield_".length()) + "]";
      String condition = phase == Phase.ACTIVE ? sprint + " IN openSprints()"
          : "(" + sprint + " NOT IN openSprints() OR " + sprint + " is EMPTY)";
      filter = Jql.and(filter, condition);
    } else if (filter.isEmpty() && CLOUD.equals(link.deployment())) {
      // Cloud's enhanced search requires a bounded JQL query even for All issues with no search text.
      filter = "created <= now()";
    }
    String ordered = sort == IssueSort.FILTER && !query.order().isEmpty()
        ? (filter + " " + query.order()).strip() : Jql.ordered(filter, sort);
    String path = searchPath(link) + "?jql=" + enc(ordered) + "&fields=" + listFields(field) + "&maxResults=" + size + start;
    return send(link, "GET", path, null, null, true);
  }

  private static String searchPath(Link link) {
    return CLOUD.equals(link.deployment()) ? "/rest/api/2/search/jql" : "/rest/api/2/search";
  }

  @Override
  public void validateIssueFilter(Link link, String filter) {
    if (filter != null) {
      Reply reply = send(link, "GET", searchPath(link) + "?jql=" + enc(filter) + "&fields=key&maxResults=1",
          null, null, true);
      http.require(reply, "validate the JQL filter");
    }
  }

  private ObjectNode position(Phase phase, String field) {
    ObjectNode at = json.createObjectNode().put("phase", phase.name().toLowerCase(Locale.ROOT));
    if (field != null) {
      at.put("field", field);
    }
    return at;
  }

  private IssuePage readPage(Link link, Reply reply, String binding, String field, Phase phase, String scope) {
    JsonNode body = http.tree(http.require(reply, "search issues"));
    List<Issue> items = new ArrayList<>();
    for (JsonNode node : body.path("issues")) {
      if (scope == null || scope.equals(actualProject(node)) && scope.equals(scopeOf(node.path("key").asString("")))) {
        issue(link, node, false, field).ifPresent(items::add);
      }
    }
    ObjectNode at = null;
    if (CLOUD.equals(link.deployment())) {
      String token = body.path("nextPageToken").asString("");
      if (!token.isEmpty() && !body.path("isLast").asBoolean(false)) {
        at = position(phase, field).put("t", token);
      }
    } else {
      long from = body.path("startAt").asLong(0) + body.path("issues").size();
      if (from < body.path("total").asLong(0) && !body.path("issues").isEmpty()) {
        at = position(phase, field).put("s", from);
      }
    }
    return new IssuePage(items, at == null ? null : cursors.seal("jira-search", link.connectionId(), binding, at));
  }

  @Override
  public Issue get(Link link, String key) {
    return details(link, key, false);
  }

  @Override
  public Issue currentIssue(Link link, String key) {
    return details(link, key, true);
  }

  private Issue details(Link link, String key, boolean requireCurrent) {
    String checked = key(key);
    String field = sprintField(link).orElse(null);
    JsonNode node = readIssue(link, checked, listFields(field) + ",description");
    if (requireCurrent) {
      requireCurrentKey(key, node);
    }
    return issue(link, node, true, field).orElseThrow(() -> new TrackerException(Kind.INVALID,
        "Jira answered with an issue GateRook can't read."));
  }

  private JsonNode readIssue(Link link, String checkedKey, String fields) {
    return http.tree(http.require(send(link, "GET", "/rest/api/2/issue/" + checkedKey + "?fields=" + fields,
        null, null, true), "read the issue"));
  }

  private static String actualProject(JsonNode issue) {
    return issue.path("fields").path("project").path("key").asString("");
  }

  private void requireCurrentKey(String key, JsonNode issue) {
    if (!key.equals(issue.path("key").asString("")) || !scopeOf(key).equals(actualProject(issue))) {
      throw new TrackerException(Kind.NOT_FOUND, "Jira could not verify the issue's current key and project.");
    }
  }

  private static String listFields(String sprintField) {
    return sprintField == null ? LIST_FIELDS : LIST_FIELDS + "," + sprintField;
  }

  private Optional<Issue> issue(Link link, JsonNode node, boolean withDescription, String sprintField) {
    String key = node.path("key").asString("");
    if (!Jql.KEY.matcher(key).matches()) {
      return Optional.empty();
    }
    JsonNode f = node.path("fields");
    String description = withDescription ? f.path("description").asString("") : null;
    // The key names the project (Jira gives a moved issue a new key); the answer's name only when it says the same.
    String project = scopeOf(key);
    String projectName = project.equals(f.path("project").path("key").asString(""))
        ? nullIfEmpty(cut(f.path("project").path("name").asString(""), 128)) : null;
    String category = f.path("status").path("statusCategory").path("key").asString("");
    JsonNode assigned = f.path("assignee");
    String assignee = nullIfEmpty(assigned.path("displayName").asString("").strip());
    return Optional.of(new Issue(link.connectionId(), key, cut(f.path("summary").asString(""), 512),
        cut(f.path("status").path("name").asString(""), 64), nullIfEmpty(f.path("priority").path("name").asString("")),
        assignee, link.baseUrl() + "/browse/" + key,
        time(f.path("updated").asString("")), description, project, projectName,
        nullIfEmpty(cut(f.path("issuetype").path("name").asString(""), 64)),
        STATUS_CATEGORIES.contains(category) ? category : null, time(f.path("created").asString("")),
        sprintField == null ? List.of() : memberships(f.path(sprintField)),
        assignee == null ? null : http.avatars().jira(link, assigned.path("avatarUrls")),
        assigned.isNull() && f.path("resolution").isNull()));
  }

  private static List<Issue.Sprint> memberships(JsonNode sprints) {
    Map<String, Issue.Sprint> byId = new LinkedHashMap<>();
    if (sprints.isArray()) {
      for (JsonNode s : sprints) {
        Issue.Sprint sprint = s.isString() ? legacySprint(s.asString()) : sprint(
            s.path("id").asString(""), s.path("name").asString(""), s.path("state").asString(""),
            s.path("startDate").asString(""), s.path("endDate").asString(""));
        if (sprint != null) {
          byId.putIfAbsent(sprint.id(), sprint);
        }
      }
    }
    return List.copyOf(byId.values());
  }

  /** Older Data Center instances return a GreenHopper Sprint.toString() in the custom field. */
  private static Issue.Sprint legacySprint(String value) {
    if (value.length() > MAX_TEXT || !value.startsWith("com.atlassian.greenhopper.service.sprint.Sprint@")
        || !value.endsWith("]")) {
      return null;
    }
    int open = value.indexOf('[');
    if (open < 0) {
      return null;
    }
    Map<String, String> parts = new LinkedHashMap<>();
    for (String part : LEGACY_SPRINT_SEPARATOR.split(value.substring(open + 1, value.length() - 1))) {
      int equals = part.indexOf('=');
      if (equals > 0) {
        parts.putIfAbsent(part.substring(0, equals), part.substring(equals + 1));
      }
    }
    return sprint(parts.getOrDefault("id", ""), parts.getOrDefault("name", ""), parts.getOrDefault("state", ""),
        parts.getOrDefault("startDate", ""), parts.getOrDefault("endDate", ""));
  }

  private static Issue.Sprint sprint(String id, String name, String state, String start, String end) {
    String normalizedState = state.toLowerCase(Locale.ROOT);
    String label = singleLine(cut(name, 128));
    if (!DIGITS.matcher(id).matches() || label.isEmpty() || !SPRINT_STATES.contains(normalizedState)) {
      return null;
    }
    return new Issue.Sprint(id, label, normalizedState, time(start), time(end));
  }

  // ── Projects, create meta ───────────────────────────────────────────────────────────────────────────────────

  /** {@code PAY} for {@code PAY-311}. */
  @Override
  public String scopeOf(String key) {
    return key != null && Jql.KEY.matcher(key).matches() ? key.substring(0, key.lastIndexOf('-')) : null;
  }

  @Override
  public List<TrackerScope> scopes(Link link) {
    boolean cloud = CLOUD.equals(link.deployment());
    JsonNode body = http.tree(http.require(send(link, "GET", cloud ? "/rest/api/2/project/search?maxResults=100"
        + "&orderBy=key" : "/rest/api/2/project", null, null, true), "list the projects"));
    JsonNode list = cloud ? body.path("values") : body;
    List<TrackerScope> out = new ArrayList<>();
    for (JsonNode project : list) {
      String key = project.path("key").asString("");
      if (Jql.PROJECT.matcher(key).matches()) {
        out.add(new TrackerScope(key, cut(project.path("name").asString(key), 128)));
      }
    }
    return out;
  }

  @Override
  public CreateMeta createMeta(Link link, String scopeKey) {
    String project = project(scopeKey);
    JsonNode types = http.tree(http.require(send(link, "GET", "/rest/api/2/issue/createmeta/" + project
        + "/issuetypes?maxResults=50", null, null, true), "read the issue types"));
    JsonNode list = types.path("values").isArray() ? types.path("values") : types.path("issueTypes");
    List<CreateMeta.IssueType> out = new ArrayList<>();
    for (JsonNode type : list) {
      String id = type.path("id").asString("");
      if (!DIGITS.matcher(id).matches() || type.path("subtask").asBoolean(false)) {
        continue;
      }
      List<CreateMeta.FieldMeta> fields = out.size() < MAX_TYPES_WITH_FIELDS ? fieldsOf(link, project, id) : List.of();
      JsonNode level = type.path("hierarchyLevel");
      out.add(new CreateMeta.IssueType(id, cut(type.path("name").asString(id), 64), fields,
          level.isInt() ? level.intValue() : null));
    }
    return new CreateMeta(project, out, assignable(link, project), List.of());
  }

  private List<CreateMeta.FieldMeta> fieldsOf(Link link, String project, String typeId) {
    Reply reply = send(link, "GET", "/rest/api/2/issue/createmeta/" + project + "/issuetypes/" + typeId
        + "?maxResults=100", null, null, true);
    if (reply.status() < 200 || reply.status() >= 300) {
      return List.of();
    }
    JsonNode body = http.tree(reply);
    JsonNode list = body.path("values").isArray() ? body.path("values") : body.path("fields");
    List<CreateMeta.FieldMeta> out = new ArrayList<>();
    for (JsonNode f : list) {
      String id = f.path("fieldId").asString(f.path("key").asString(""));
      if (id.isEmpty() || NOT_FIELDS.contains(id) || !(CUSTOM_FIELD.matcher(id).matches() || !id.contains("_"))) {
        continue;
      }
      String schema = f.path("schema").path("type").asString("");
      String items = f.path("schema").path("items").asString("");
      String kind = switch (schema) {
        case "user" -> "user";
        case "number" -> "number";
        case "date", "datetime" -> "date";
        case "array" -> "multi";
        case "priority", "option", "version", "component" -> "select";
        default -> "text";
      };
      if (schema.equals("array") && items.equals("string")) {
        kind = "multi";
      }
      List<CreateMeta.Option> options = new ArrayList<>();
      for (JsonNode v : f.path("allowedValues")) {
        String oid = v.path("id").asString(v.path("name").asString(""));
        String oname = v.path("name").asString(v.path("value").asString(oid));
        if (!oid.isEmpty() && options.size() < 100) {
          options.add(new CreateMeta.Option(cut(oid, 128), cut(oname, 128)));
        }
      }
      out.add(new CreateMeta.FieldMeta(id, cut(f.path("name").asString(id), 64), f.path("required").asBoolean(false),
          kind, options));
    }
    return out;
  }

  private List<CreateMeta.Option> assignable(Link link, String project) {
    Reply reply = send(link, "GET", "/rest/api/2/user/assignable/search?project=" + project + "&maxResults=50", null,
        null, true);
    List<CreateMeta.Option> out = new ArrayList<>();
    if (reply.status() >= 200 && reply.status() < 300) {
      boolean cloud = CLOUD.equals(link.deployment());
      for (JsonNode u : http.tree(reply)) {
        String id = cloud ? u.path("accountId").asString("") : u.path("name").asString(u.path("key").asString(""));
        if (USER_ID.matcher(id).matches()) {
          out.add(new CreateMeta.Option(id, cut(u.path("displayName").asString(id), 128)));
        }
      }
    }
    return out;
  }

  /** Open and future sprints of the project's Scrum boards; empty for a site without Jira Software or a Kanban-only project. */
  @Override
  public List<CreateMeta.Option> sprints(Link link, String scopeKey) {
    return sprints(link, project(scopeKey), true);
  }

  /** A dedicated sprint read can report a failure. An issue's other edit fields must still be available. */
  private List<CreateMeta.Option> sprints(Link link, String project, boolean reportFailure) {
    if (fieldIds(link, reportFailure).sprint().isEmpty()) {
      return List.of();
    }
    Map<String, CreateMeta.Option> out = new LinkedHashMap<>();
    Reply refused = null;
    for (String boardId : scrumBoards(link, project, reportFailure)) {
      if (out.size() >= MAX_CHOICES) {
        break;
      }
      Reply sprints = send(link, "GET", "/rest/agile/1.0/board/" + boardId + "/sprint?state=active,future"
          + "&maxResults=50", null, null, true);
      if (sprints.status() < 200 || sprints.status() >= 300) {
        refused = sprints;
        continue;
      }
      for (JsonNode s : http.tree(sprints).path("values")) {
        String id = s.path("id").asString(Long.toString(s.path("id").asLong(-1)));
        if (DIGITS.matcher(id).matches() && out.size() < MAX_CHOICES) {
          out.putIfAbsent(id, new CreateMeta.Option(id, cut(s.path("name").asString(id), 128)));
        }
      }
    }
    if (reportFailure && out.isEmpty() && refused != null) {
      throw http.failure(refused, "read sprints");
    }
    return List.copyOf(out.values());
  }

  /** Bound both board discovery and the number of per-board sprint requests while opening the dialog. */
  private Set<String> scrumBoards(Link link, String project, boolean reportFailure) {
    Set<String> ids = new LinkedHashSet<>();
    int start = 0;
    while (start < MAX_SCRUM_BOARDS) {
      int remaining = MAX_SCRUM_BOARDS - start;
      Reply reply = send(link, "GET", "/rest/agile/1.0/board?projectKeyOrId=" + project
          + "&type=scrum&maxResults=" + remaining + "&startAt=" + start, null, null, true);
      if (reply.status() < 200 || reply.status() >= 300) {
        if (reportFailure && ids.isEmpty()) {
          throw http.failure(reply, "read Scrum boards");
        }
        break;
      }
      JsonNode page = http.tree(reply);
      JsonNode boards = page.path("values");
      if (!boards.isArray() || boards.isEmpty()) {
        break;
      }
      for (JsonNode board : boards) {
        String id = board.path("id").asString(Long.toString(board.path("id").asLong(-1)));
        if (DIGITS.matcher(id).matches()) {
          ids.add(id);
        }
        if (++start >= MAX_SCRUM_BOARDS) {
          break;
        }
      }
      if (page.path("isLast").asBoolean(start >= page.path("total").asInt(0))) {
        break;
      }
    }
    return ids;
  }

  /** The id of the field that holds a sprint ({@code customfield_10020}); it differs from site to site. */
  private Optional<String> sprintField(Link link) {
    return fieldIds(link, false).sprint();
  }

  /**
   * The site's Sprint and "Acceptance criteria" fields, which differ from site to site: read from {@code /field} once
   * for {@link #FIELD_IDS_FRESH}, so an issue read doesn't ask Jira for them every time. A connection's other site or
   * account reads them again; a failed read is never kept.
   */
  /** A site as the caches know it: its connection, API address and login. */
  private static String site(Link link) {
    return link.connectionId() + "\n" + link.apiUrl() + "\n" + Objects.toString(link.login(), "");
  }

  private FieldIds fieldIds(Link link, boolean reportFailure) {
    String site = site(link);
    long now = System.nanoTime();
    FieldIds known = fieldIds.get(site);
    if (known != null && now - known.at() < FIELD_IDS_FRESH.toNanos()) {
      return known;
    }
    Reply reply = send(link, "GET", "/rest/api/2/field", null, null, true);
    if (reply.status() < 200 || reply.status() >= 300) {
      if (reportFailure) {
        throw http.failure(reply, "read the sprint field");
      }
      return new FieldIds(Optional.empty(), Optional.empty(), now);
    }
    String sprint = null;
    String criteria = null;
    for (JsonNode f : http.tree(reply)) {
      String id = f.path("id").asString("");
      if (!CUSTOM_FIELD.matcher(id).matches()) {
        continue;
      }
      if (sprint == null && SPRINT_FIELD.equals(f.path("schema").path("custom").asString(""))) {
        sprint = id;
      }
      if (criteria == null && "acceptance criteria".equalsIgnoreCase(f.path("name").asString("").strip())) {
        criteria = id;
      }
    }
    FieldIds read = new FieldIds(Optional.ofNullable(sprint), Optional.ofNullable(criteria), now);
    fieldIds.put(site, read);
    return read;
  }

  /** The site's Sprint and "Acceptance criteria" field ids, when it has them, as read at {@code at} (nanoseconds). */
  private record FieldIds(Optional<String> sprint, Optional<String> criteria, long at) {}

  // ── Create and comment ───────────────────────────────────────────────────────────────────────────────

  @Override
  public CreateResult create(Link link, CreateRequest request) {
    String project = project(request.scope());
    String type = request.type() == null ? "" : request.type();
    if (!DIGITS.matcher(type).matches()) {
      throw new TrackerException(Kind.INVALID, "Choose the type of the issue.");
    }
    String summary = singleLine(request.summary());
    if (summary.isEmpty() || summary.length() > MAX_SUMMARY) {
      throw new TrackerException(Kind.INVALID, "The summary must be 1 to 255 characters.");
    }
    String description = request.description() == null ? "" : request.description();
    if (description.length() > MAX_TEXT) {
      throw new TrackerException(Kind.INVALID, "The description is longer than Jira takes (32,000 characters).");
    }
    ObjectNode fields = json.createObjectNode();
    fields.putObject("project").put("key", project);
    fields.putObject("issuetype").put("id", type);
    fields.put("summary", summary);
    fields.put("description", description);
    applyFields(link, fields, request.fields());

    JsonNode made = http.tree(http.require(send(link, "POST", "/rest/api/2/issue", body("fields", fields),
        "application/json", true), "create the issue"));
    String key = made.path("key").asString("");
    if (!Jql.KEY.matcher(key).matches() || !key.startsWith(project + "-")) {
      throw new TrackerException(Kind.UNCERTAIN, "Jira did not confirm a new issue in " + project
          + ". Check the project before creating another issue.");
    }
    List<String> warnings = new ArrayList<>();
    List<Integer> unconfirmed = request.hasImages() ? attach(link, key, description, request, warnings) : List.of();
    return new CreateResult(new IssueRef(link.connectionId(), key), link.baseUrl() + "/browse/" + key, warnings, unconfirmed);
  }

  private List<Integer> attach(Link link, String key, String description, CreateRequest request,
      List<String> warnings) {
    Set<String> names = new LinkedHashSet<>();
    try {
      names.addAll(upload(link, key, request.images()));
    } catch (TrackerException e) {
      warnings.add("Jira created " + key + " but did not confirm the picture upload. Check its attachments. "
          + e.getMessage());
      return unconfirmedImages(request, Set.of());
    }
    List<Integer> unconfirmed = unconfirmedImages(request, names);
    if (!unconfirmed.isEmpty()) {
      warnings.add("Jira did not confirm every picture by name. Check the attachments on " + key + ".");
    }
    if (names.isEmpty()) return unconfirmed;
    StringBuilder text = new StringBuilder();
    int start = 0;
    for (CreateRequest.ImageAt at : request.imagePositions()) {
      String expected = request.images().get(at.index()).name();
      if (names.remove(expected)) {
        text.append(description, start, at.offset()).append('!').append(expected).append("|thumbnail!");
        start = at.offset();
      }
    }
    text.append(description, start, description.length());
    // Plain text has no image positions. Keep its pictures in selection order even if Jira reports them in reverse.
    List<String> appended = new ArrayList<>();
    for (CreateRequest.Image image : request.images()) {
      if (names.remove(image.name())) appended.add(image.name());
    }
    appended.addAll(names); // Jira may have renamed an upload.
    for (String name : appended) {
      text.append(text.isEmpty() ? "" : "\n\n").append('!').append(name).append("|thumbnail!");
    }
    try {
      http.require(send(link, "PUT", "/rest/api/2/issue/" + key, body("fields", json.createObjectNode()
          .put("description", text.toString())), "application/json", true), "show the pictures in the description");
    } catch (TrackerException e) {
      warnings.add("Jira attached pictures to " + key + " but did not confirm the updated description. "
          + e.getMessage());
    }
    return unconfirmed;
  }

  /** Uploads pictures to an issue ({@code X-Atlassian-Token: no-check}) and answers the names Jira confirmed. */
  private Set<String> upload(Link link, String keyOrId, List<CreateRequest.Image> images) {
    Multipart multipart = Multipart.of(images);
    Reply uploaded = http.require(send(link, "POST", "/rest/api/2/issue/" + keyOrId + "/attachments",
        multipart.body(), multipart.contentType(), true), "attach the pictures");
    Set<String> names = new LinkedHashSet<>();
    for (JsonNode a : http.tree(uploaded)) {
      String name = a.path("filename").asString("");
      if (name.matches("[A-Za-z0-9._-]{1,80}")) {
        names.add(name);
      }
    }
    return names;
  }

  /** Pictures added while a field is changed: attached to the issue's numeric id, each confirmed by its name. */
  @Override
  public List<String> attachImages(Link link, StatusTarget target, List<CreateRequest.Image> images) {
    if (!DIGITS.matcher(target.address()).matches()) {
      throw invalidField("attachment");
    }
    Set<String> names = upload(link, target.address(), images);
    List<String> confirmed = new ArrayList<>();
    for (CreateRequest.Image image : images) {
      confirmed.add(names.contains(image.name()) ? image.name() : null);
    }
    return confirmed;
  }

  /** Names identify the original pictures even when Jira returns the upload results in another order. */
  private static List<Integer> unconfirmedImages(CreateRequest request, Set<String> names) {
    List<Integer> missing = new ArrayList<>();
    for (int i = 0; i < request.images().size(); i++) {
      if (!names.contains(request.images().get(i).name())) missing.add(i);
    }
    return missing;
  }

  /** Copies the chosen values into {@code fields}, each in the shape Jira wants; a field GateRook doesn't set is refused. */
  private void applyFields(Link link, ObjectNode fields, JsonNode chosen) {
    if (chosen == null || chosen.isNull() || chosen.isMissingNode()) {
      return;
    }
    if (!chosen.isObject() || chosen.size() > 30) {
      throw new TrackerException(Kind.INVALID, "The fields of the issue are not valid.");
    }
    boolean cloud = CLOUD.equals(link.deployment());
    for (Map.Entry<String, JsonNode> e : chosen.properties()) {
      String id = e.getKey();
      JsonNode v = e.getValue();
      switch (id) {
        case "priority" -> {
          String text = scalar(id, v);
          ObjectNode p = fields.putObject("priority");
          if (DIGITS.matcher(text).matches()) {
            p.put("id", text);
          } else if (NAME.matcher(text).matches()) {
            p.put("name", text);
          } else {
            throw invalidField(id);
          }
        }
        case "assignee" -> {
          String text = scalar(id, v);
          if (!USER_ID.matcher(text).matches()) {
            throw invalidField(id);
          }
          fields.putObject("assignee").put(cloud ? "accountId" : "name", text);
        }
        case "labels" -> {
          ArrayNode labels = fields.putArray("labels");
          for (String label : strings(id, v)) {
            if (!LABEL.matcher(label).matches()) {
              throw invalidField(id);
            }
            labels.add(label);
          }
        }
        case "components", "fixVersions" -> {
          ArrayNode ids = fields.putArray(id);
          for (String one : strings(id, v)) {
            if (!DIGITS.matcher(one).matches()) {
              throw invalidField(id);
            }
            ids.addObject().put("id", one);
          }
        }
        case "sprint" -> {
          String text = scalar(id, v);
          if (!DIGITS.matcher(text).matches()) {
            throw invalidField(id);
          }
          String field = sprintField(link).orElseThrow(() -> new TrackerException(Kind.INVALID,
              "This Jira site has no sprint field."));
          fields.put(field, Long.parseLong(text));
        }
        default -> {
          if (!CUSTOM_FIELD.matcher(id).matches() || v.toString().length() > 4_096) {
            throw invalidField(id);
          }
          fields.set(id, v);
        }
      }
    }
  }

  @Override
  public void comment(Link link, String key, String markdown) {
    postComment(link, key(key), markdown);
  }

  @Override
  public void commentCurrent(Link link, String key, String markdown) {
    String checked = key(key);
    JsonNode issue = readIssue(link, checked, "project");
    requireCurrentKey(checked, issue);
    postComment(link, issueId(issue), markdown);
  }

  private static String issueId(JsonNode issue) {
    String id = issue.path("id").asString("");
    if (!DIGITS.matcher(id).matches()) {
      throw new TrackerException(Kind.INVALID, "Jira did not return the issue's ID.");
    }
    // Jira can keep an old key as an alias after a move. Pin writes to the issue we checked.
    return id;
  }

  private void postComment(Link link, String keyOrId, String markdown) {
    if (markdown == null || markdown.isBlank() || markdown.length() > MAX_TEXT) {
      throw new TrackerException(Kind.INVALID, "The comment must have text, at most 32,000 characters.");
    }
    http.require(send(link, "POST", "/rest/api/2/issue/" + keyOrId + "/comment", body("body", markdown),
        "application/json", true), "comment on the issue");
  }

  @Override
  public StatusChoices statusChoices(Link link, String key) {
    String checked = key(key);
    JsonNode issue = readIssue(link, checked, "project,status");
    requireCurrentKey(checked, issue);
    String id = issueId(issue);
    String status = issue.at("/fields/status/name").asString("");
    if (status.isBlank() || status.length() > 64) {
      throw new TrackerException(Kind.INVALID, "Jira did not return a current status GateRook can verify.");
    }
    return new StatusChoices(new StatusTarget(id, id), status, transitions(link, id));
  }

  @Override
  public void applyStatus(Link link, StatusTarget target, IssueTransition transition) {
    postTransition(link, target.address(), transition.id());
  }

  private List<IssueTransition> transitions(Link link, String target) {
    JsonNode body = http.tree(http.require(send(link, "GET", "/rest/api/2/issue/" + target + "/transitions", null,
        null, true), "read the transitions"));
    List<IssueTransition> choices = new ArrayList<>();
    for (JsonNode t : body.path("transitions")) {
      String id = t.path("id").asString("");
      String label = t.path("name").asString("");
      // A workflow action's label alone cannot establish where it moves the issue.
      String status = cut(t.path("to").path("name").asString(""), 64);
      String category = t.at("/to/statusCategory/key").asString("");
      if (DIGITS.matcher(id).matches() && !status.isBlank() && t.path("isAvailable").asBoolean(true)) {
        choices.add(new IssueTransition(id, label.isBlank() ? status : cut(label, 128), status,
            STATUS_CATEGORIES.contains(category) ? category : null));
      }
    }
    return choices;
  }

  private void postTransition(Link link, String target, String moveId) {
    ObjectNode body = json.createObjectNode();
    body.putObject("transition").put("id", moveId);
    http.require(send(link, "POST", "/rest/api/2/issue/" + target + "/transitions", bytes(body), "application/json",
        true), "move the issue");
  }

  // ── Changing fields ─────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The fields Jira's edit screen offers for the issue ({@code editmeta}) with the values the issue has now. Each is
   * read by its schema: what GateRook can't set safely (a cascading select, a team, a field without the {@code set}
   * operation) is shown read-only. Assignee is always there: Jira assigns through a call of its own, also when the
   * edit screen leaves the field out.
   */
  @Override
  public FieldChoices fieldChoices(Link link, String key, String only) {
    String checked = key(key);
    if (only != null && !EDIT_FIELD.matcher(only).matches()) {
      throw new TrackerException(Kind.INVALID, "That is not a field of a Jira issue.");
    }
    JsonNode meta = http.tree(http.require(send(link, "GET", "/rest/api/2/issue/" + checked + "/editmeta", null, null,
        true), "read what can be changed")).path("fields");
    Map<String, JsonNode> editable = new LinkedHashMap<>();
    for (String id : meta.propertyNames()) {
      if (EDIT_FIELD.matcher(id).matches() && !NOT_EDITED.contains(id) && (only == null || only.equals(id))
          && editable.size() < MAX_EDIT_FIELDS) {
        editable.put(id, meta.path(id));
      }
    }
    boolean withAssignee = only == null || "assignee".equals(only);
    Set<String> read = new LinkedHashSet<>(List.of("project", "status"));
    if (withAssignee) {
      read.add("assignee");
    }
    read.addAll(editable.keySet());
    JsonNode issue = readIssue(link, checked, String.join(",", read));
    requireCurrentKey(checked, issue);
    String id = issueId(issue);
    JsonNode values = issue.path("fields");
    boolean cloud = CLOUD.equals(link.deployment());
    List<IssueFields.Field> fields = new ArrayList<>();
    for (Map.Entry<String, JsonNode> e : editable.entrySet()) {
      fields.add(editField(link, checked, e.getKey(), e.getValue(), values.path(e.getKey()), cloud));
    }
    if (withAssignee && !editable.containsKey("assignee")) {
      fields.add(new IssueFields.Field("assignee", "Assignee", "user", false, null,
          people(values.path("assignee"), cloud), List.of(), null));
    }
    // A stable sort: the rest keep the order of Jira's edit screen.
    fields.sort(Comparator.comparingInt(f -> FIRST_FIELDS.contains(f.id()) ? FIRST_FIELDS.indexOf(f.id())
        : FIRST_FIELDS.size()));
    return new FieldChoices(new StatusTarget(id, id), new IssueFields(checked, fields));
  }

  private IssueFields.Field editField(Link link, String key, String id, JsonNode meta, JsonNode value, boolean cloud) {
    String name = cut(singleLine(meta.path("name").asString("")), 64);
    if (name.isEmpty()) {
      name = id;
    }
    boolean required = meta.path("required").asBoolean(false);
    JsonNode schema = meta.path("schema");
    String type = schema.path("type").asString("");
    String system = schema.path("system").asString("");
    String custom = schema.path("custom").asString("");
    boolean settable = false;
    for (JsonNode operation : meta.path("operations")) {
      settable |= "set".equals(operation.asString(""));
    }
    String kind = !settable ? "readonly" : switch (type) {
      case "string" -> "description".equals(system) || "environment".equals(system) || custom.endsWith(":textarea")
          ? "markup" : "text";
      case "number" -> "number";
      case "date" -> "date";
      case "datetime" -> "datetime";
      case "priority", "issuetype", "option", "version", "component", "securitylevel" -> "select";
      case "user" -> "user";
      case "array" -> switch (schema.path("items").asString("")) {
        case "string" -> "labels".equals(system) || custom.endsWith(":labels") ? "labels" : "readonly";
        case "option", "version", "component" -> "multi";
        case "user" -> "users";
        default -> SPRINT_FIELD.equals(custom) ? "sprint" : "readonly";
      };
      default -> "readonly";
    };
    List<IssueFields.Option> options = List.of();
    if (kind.equals("select") || kind.equals("multi")) {
      options = allowedValues(meta.path("allowedValues"));
      if (options.isEmpty()) {
        kind = "readonly";
      }
    } else if (kind.equals("sprint")) {
      options = sprints(link, project(scopeOf(key)), false).stream().map(s -> new IssueFields.Option(s.id(), s.name()))
          .toList();
    }
    // A change sets the whole field, so a value GateRook can't name (a user name it can't send, more than it reads)
    // would be dropped by it: such a field, like an issue in two open sprints, is changed in Jira.
    int entries = value.isArray() ? value.size() : value.isObject() ? 1 : 0;
    int named = switch (kind) {
      case "user", "users" -> people(value, cloud).size();
      case "labels" -> labels(value).size();
      case "select", "multi" -> chosen(value).size();
      default -> entries;
    };
    boolean openSprints = kind.equals("sprint")
        && memberships(value).stream().filter(s -> !"closed".equals(s.state())).count() > 1;
    // Clearing the security level would widen who sees the issue: that stays a change made in Jira.
    if (named < entries || openSprints || "security".equals(id)) {
      kind = "readonly";
    }
    return switch (kind) {
      case "text" -> new IssueFields.Field(id, name, kind, required, textValue(value), List.of(), List.of(),
          MAX_SUMMARY);
      case "markup" -> new IssueFields.Field(id, name, kind, required, textValue(value), List.of(), List.of(),
          MAX_TEXT);
      case "number" -> new IssueFields.Field(id, name, kind, required, value.isNumber()
          ? value.decimalValue().stripTrailingZeros().toPlainString() : null, List.of(), List.of(), null);
      case "date" -> new IssueFields.Field(id, name, kind, required, value.isString()
          && value.asString().matches("[0-9]{4}-[0-9]{2}-[0-9]{2}") ? value.asString() : null, List.of(), List.of(),
          null);
      case "datetime" -> {
        Instant at = value.isString() ? time(value.asString()) : null;
        yield new IssueFields.Field(id, name, kind, required, at == null ? null : at.toString(), List.of(), List.of(),
            null);
      }
      case "select", "multi" -> new IssueFields.Field(id, name, kind, required, null, chosen(value), options, null);
      case "labels" -> new IssueFields.Field(id, name, kind, required, null, labels(value), List.of(), null);
      case "user", "users" -> new IssueFields.Field(id, name, kind, required, null, people(value, cloud), List.of(),
          null);
      case "sprint" -> {
        // The open sprint the issue is in; closed ones are its history.
        List<IssueFields.Option> current = memberships(value).stream().filter(s -> !"closed".equals(s.state()))
            .sorted(Comparator.comparing(s -> "active".equals(s.state()) ? 0 : 1)).limit(1)
            .map(s -> new IssueFields.Option(s.id(), s.name())).toList();
        List<IssueFields.Option> all = new ArrayList<>(options);
        current.stream().filter(c -> all.stream().noneMatch(o -> o.id().equals(c.id()))).forEach(all::add);
        yield new IssueFields.Field(id, name, kind, required, null, current, all, null);
      }
      default -> new IssueFields.Field(id, name, "readonly", required, nullIfEmpty(cut(shown(value), MAX_PART)),
          List.of(), List.of(), null);
    };
  }

  /** What may be chosen: options without the archived and disabled ones, by Jira's numeric ids. */
  private static List<IssueFields.Option> allowedValues(JsonNode list) {
    List<IssueFields.Option> out = new ArrayList<>();
    for (JsonNode v : list) {
      String id = v.path("id").asString("");
      if (DIGITS.matcher(id).matches() && !v.path("archived").asBoolean(false) && !v.path("disabled").asBoolean(false)
          && out.size() < MAX_OPTIONS) {
        out.add(new IssueFields.Option(id, choiceName(v, id)));
      }
    }
    return out;
  }

  /** The chosen option, version or component, or those of a list. */
  private static List<IssueFields.Option> chosen(JsonNode value) {
    List<IssueFields.Option> out = new ArrayList<>();
    for (JsonNode v : value.isArray() ? value : List.of(value)) {
      String id = v.path("id").asString("");
      if (DIGITS.matcher(id).matches() && out.size() < MAX_CHOICES) {
        out.add(new IssueFields.Option(id, choiceName(v, id)));
      }
    }
    return out;
  }

  private static List<IssueFields.Option> labels(JsonNode value) {
    List<IssueFields.Option> out = new ArrayList<>();
    for (JsonNode label : value) {
      String text = label.asString("");
      if (LABEL.matcher(text).matches() && out.size() < MAX_CHOICES) {
        out.add(new IssueFields.Option(text, text));
      }
    }
    return out;
  }

  private static String choiceName(JsonNode v, String id) {
    String name = cut(singleLine(first(v, "name", "value")), 128);
    return name.isEmpty() ? id : name;
  }

  /** A person, or the people of a list: Cloud by account id, Data Center by user name. */
  private static List<IssueFields.Option> people(JsonNode value, boolean cloud) {
    List<IssueFields.Option> out = new ArrayList<>();
    for (JsonNode u : value.isArray() ? value : List.of(value)) {
      String id = cloud ? u.path("accountId").asString("") : first(u, "name", "key");
      if (USER_ID.matcher(id).matches() && out.size() < MAX_CHOICES) {
        String name = cut(singleLine(first(u, "displayName", "name")), 128);
        out.add(new IssueFields.Option(id, name.isEmpty() ? id : name));
      }
    }
    return out;
  }

  private static String textValue(JsonNode value) {
    return value.isString() && !value.asString().isEmpty() ? value.asString() : null;
  }

  /** A value GateRook doesn't edit, as text: a name, a key with its summary, the items of a list. */
  private static String shown(JsonNode v) {
    if (v.isString()) {
      return v.asString();
    }
    if (v.isNumber()) {
      return v.decimalValue().stripTrailingZeros().toPlainString();
    }
    if (v.isBoolean()) {
      return v.asBoolean() ? "Yes" : "No";
    }
    if (v.isArray()) {
      List<String> items = new ArrayList<>();
      for (JsonNode one : v) {
        String text = shown(one);
        if (!text.isBlank() && items.size() < MAX_CHOICES) {
          items.add(text);
        }
      }
      return String.join(", ", items);
    }
    if (v.isObject()) {
      String name = singleLine(first(v, "displayName", "name", "value"));
      String key = v.path("key").asString("");
      String summary = singleLine(v.at("/fields/summary").asString(""));
      if (!name.isEmpty()) {
        JsonNode child = v.path("child");
        return child.isObject() ? name + " › " + shown(child) : name;
      }
      return Jql.KEY.matcher(key).matches() ? (key + " " + summary).strip() : "";
    }
    return "";
  }

  /**
   * Writes one checked value in the shape Jira wants for the field's kind, to the issue's numeric id. Assignee goes
   * through Jira's assign call.
   */
  @Override
  public void applyField(Link link, StatusTarget target, IssueFields.Field field, FieldValue value) {
    String id = field.id();
    if (!EDIT_FIELD.matcher(id).matches() || NOT_EDITED.contains(id) || !DIGITS.matcher(target.address()).matches()) {
      throw invalidField(id);
    }
    String person = CLOUD.equals(link.deployment()) ? "accountId" : "name";
    if ("assignee".equals(id)) {
      ObjectNode body = json.createObjectNode();
      if (value.ids().isEmpty()) {
        body.putNull(person);
      } else {
        body.put(person, userId(id, value.ids().getFirst()));
      }
      http.require(send(link, "PUT", "/rest/api/2/issue/" + target.address() + "/assignee", bytes(body),
          "application/json", true), "assign the issue");
      return;
    }
    ObjectNode fields = json.createObjectNode();
    String text = value.text();
    List<String> ids = value.ids();
    switch (field.kind()) {
      case "text", "markup", "date" -> {
        if (text == null) fields.putNull(id); else fields.put(id, text);
      }
      case "number" -> {
        if (text == null) fields.putNull(id); else fields.put(id, new BigDecimal(text));
      }
      case "datetime" -> {
        if (text == null) fields.putNull(id); else fields.put(id, JIRA_TIME.format(Instant.parse(text).atOffset(ZoneOffset.UTC)));
      }
      case "select" -> {
        if (ids.isEmpty()) fields.putNull(id); else fields.putObject(id).put("id", digits(id, ids.getFirst()));
      }
      case "multi" -> {
        ArrayNode list = fields.putArray(id);
        for (String one : ids) {
          list.addObject().put("id", digits(id, one));
        }
      }
      case "labels" -> {
        ArrayNode list = fields.putArray(id);
        for (String one : ids) {
          if (!LABEL.matcher(one).matches()) {
            throw invalidField(id);
          }
          list.add(one);
        }
      }
      case "user" -> {
        if (ids.isEmpty()) fields.putNull(id); else fields.putObject(id).put(person, userId(id, ids.getFirst()));
      }
      case "users" -> {
        ArrayNode list = fields.putArray(id);
        for (String one : ids) {
          list.addObject().put(person, userId(id, one));
        }
      }
      case "sprint" -> {
        if (ids.isEmpty()) fields.putNull(id); else fields.put(id, Long.parseLong(digits(id, ids.getFirst())));
      }
      default -> throw invalidField(id);
    }
    http.require(send(link, "PUT", "/rest/api/2/issue/" + target.address(), body("fields", fields),
        "application/json", true), "change the issue");
  }

  private static String digits(String field, String id) {
    if (!DIGITS.matcher(id).matches()) {
      throw invalidField(field);
    }
    return id;
  }

  private static String userId(String field, String id) {
    if (!USER_ID.matcher(id).matches()) {
      throw invalidField(field);
    }
    return id;
  }

  /**
   * Assignee: the people Jira would assign the issue to, narrowed by {@code query}. Another person field: those, or
   * with a query the active people Jira finds by name (Cloud: accounts of people, not apps).
   */
  @Override
  public List<IssueFields.Option> fieldUsers(Link link, String key, String field, String query) {
    String checked = key(key);
    boolean cloud = CLOUD.equals(link.deployment());
    String text = query == null ? "" : query.strip();
    String search = text.isEmpty() ? "" : (cloud ? "&query=" : "&username=") + enc(text);
    String path = "assignee".equals(field) || text.isEmpty()
        ? "/rest/api/2/user/assignable/search?issueKey=" + checked + "&maxResults=" + MAX_PEOPLE + search
        : "/rest/api/2/user/search?maxResults=" + MAX_PEOPLE + search;
    JsonNode found = http.tree(http.require(send(link, "GET", path, null, null, true), "find people"));
    List<IssueFields.Option> out = new ArrayList<>();
    for (JsonNode u : found) {
      if (!u.path("active").asBoolean(true) || cloud && !"atlassian".equals(u.path("accountType").asString("atlassian"))) {
        continue;
      }
      List<IssueFields.Option> one = people(u, cloud);
      if (!one.isEmpty() && out.size() < MAX_PEOPLE) {
        out.add(one.getFirst());
      }
    }
    return out;
  }

  // ── Runs: what an agent gets and statuses ────────────────────────────────────────────────────────────────

  @Override
  public RunOptions runOptions() {
    return RUN_OPTIONS;
  }

  /**
   * The acceptance criteria (the site's field of that name, if it has one), the 5 newest comments, the pictures and
   * the linked issues, each read only when asked for.
   */
  @Override
  public IssueContext context(Link link, String key, Set<String> parts) {
    String checked = key(key);
    // The comments are read beside the issue's other parts: neither waits for the other.
    CompletableFuture<List<IssueContext.Comment>> comments = parts.contains(RunOptions.COMMENTS)
        ? CompletableFuture.supplyAsync(() -> comments(link, checked), BESIDE)
        : CompletableFuture.completedFuture(List.of());
    String criteriaField = parts.contains(RunOptions.ACCEPTANCE_CRITERIA) ? criteriaField(link).orElse(null) : null;
    List<String> fields = new ArrayList<>();
    if (criteriaField != null) {
      fields.add(criteriaField);
    }
    if (parts.contains(RunOptions.LINKED)) {
      fields.add("issuelinks");
    }
    if (parts.contains(RunOptions.IMAGES)) {
      fields.add("attachment");
    }
    String criteria = null;
    List<IssueContext.Linked> linked = List.of();
    List<IssueContext.Image> images = List.of();
    List<String> leftOut = new ArrayList<>();
    if (!fields.isEmpty()) {
      JsonNode f = http.tree(http.require(send(link, "GET", "/rest/api/2/issue/" + checked + "?fields="
          + String.join(",", fields), null, null, true), "read the issue")).path("fields");
      if (criteriaField != null) {
        criteria = nullIfEmpty(cut(plain(f.path(criteriaField)).strip(), MAX_PART));
      }
      if (parts.contains(RunOptions.LINKED)) {
        linked = links(f.path("issuelinks"));
      }
      if (parts.contains(RunOptions.IMAGES)) {
        images = images(link, f.path("attachment"), leftOut);
      }
    }
    return new IssueContext(criteria, joined(comments), List.of(), linked, images, leftOut);
  }

  /** What a read made beside this one answered; its failure is this one's. */
  private static <T> T joined(CompletableFuture<T> read) {
    try {
      return read.join();
    } catch (CompletionException e) {
      if (e.getCause() instanceof RuntimeException failure) {
        throw failure;
      }
      throw e;
    }
  }

  /**
   * The issue's pictures, read through the API: Cloud's content without its redirect to another host, Data Center's
   * from its own attachment address. Other files stay in Jira; a picture that can't be given is named in {@code
   * leftOut}.
   */
  private List<IssueContext.Image> images(Link link, JsonNode attachments, List<String> leftOut) {
    List<IssueContext.Image> out = new ArrayList<>();
    long total = 0;
    for (JsonNode a : attachments) {
      String id = a.path("id").asString("");
      String type = a.path("mimeType").asString("").toLowerCase(Locale.ROOT);
      String name = cut(singleLine(a.path("filename").asString("")), 100);
      long size = a.path("size").asLong(-1);
      if (!type.startsWith("image/")) {
        continue;
      }
      long limit = Math.min(Trackers.MAX_IMAGE_BYTES, Trackers.MAX_IMAGES_BYTES - total);
      if (out.size() == Trackers.MAX_IMAGES || !DIGITS.matcher(id).matches() || !IMAGE_TYPES.contains(type)
          || name.isEmpty() || size < 1 || size > limit) {
        leftOut.add(name.isEmpty() ? "a picture without a name" : name);
        continue;
      }
      String path = CLOUD.equals(link.deployment()) || link.oauth()
          ? "/rest/api/2/attachment/content/" + id + "?redirect=false" : "/secure/attachment/" + id + "/" + enc(name);
      try {
        byte[] data = http.require(http.signed(link, new TrackerHttp.Request("GET", URI.create(link.apiUrl() + path),
            Map.of("Accept", "*/*"), null, limit), token -> authorization(link, token), false), "read a picture").body();
        out.add(new IssueContext.Image(id, name, type, data));
        total += data.length;
      } catch (TrackerException e) {
        // Left out: the run starts with the rest.
        leftOut.add(name);
      }
    }
    // GateRook numbers its uploads in selection order. Jira can list those attachments in a different order.
    if (out.stream().allMatch(image -> NUMBERED_SCREENSHOT.matcher(image.name()).matches())) {
      out.sort(Comparator.comparing(IssueContext.Image::name));
    }
    return List.copyOf(out);
  }

  /** The id of the site's field named "Acceptance criteria", if it has one; it differs from site to site. */
  private Optional<String> criteriaField(Link link) {
    return fieldIds(link, false).criteria();
  }

  /** The 5 newest comments, asked newest first; kept oldest first, as they were written. */
  private List<IssueContext.Comment> comments(Link link, String key) {
    JsonNode body = http.tree(http.require(send(link, "GET", "/rest/api/2/issue/" + key + "/comment?orderBy=-created"
        + "&maxResults=" + MAX_COMMENTS, null, null, true), "read the comments"));
    List<IssueContext.Comment> out = new ArrayList<>();
    for (JsonNode c : body.path("comments")) {
      String text = c.path("body").asString("").strip();
      if (!text.isEmpty()) {
        out.add(new IssueContext.Comment(cut(singleLine(c.path("author").path("displayName").asString("")), 128),
            time(c.path("created").asString("")), cut(text, MAX_PART)));
      }
    }
    out.sort(Comparator.comparing(IssueContext.Comment::at, Comparator.nullsFirst(Comparator.naturalOrder())));
    return List.copyOf(out.subList(Math.max(0, out.size() - MAX_COMMENTS), out.size()));
  }

  private static List<IssueContext.Linked> links(JsonNode links) {
    List<IssueContext.Linked> out = new ArrayList<>();
    for (JsonNode l : links) {
      boolean outward = l.has("outwardIssue");
      JsonNode issue = l.path(outward ? "outwardIssue" : "inwardIssue");
      String key = issue.path("key").asString("");
      if (Jql.KEY.matcher(key).matches() && out.size() < MAX_LINKED) {
        out.add(new IssueContext.Linked(key, nullIfEmpty(cut(singleLine(l.path("type").path(outward ? "outward"
            : "inward").asString("")), 64)), cut(singleLine(issue.path("fields").path("summary").asString("")), 512),
            false));
      }
    }
    return List.copyOf(out);
  }

  /** A field's text: a text field's own, or the values of an option or a list, one per line. */
  private static String plain(JsonNode v) {
    if (v.isString()) {
      return v.asString("");
    }
    if (v.isObject()) {
      return v.path("value").asString("");
    }
    List<String> lines = new ArrayList<>();
    for (JsonNode one : v) {
      String text = plain(one).strip();
      if (!text.isEmpty()) {
        lines.add("- " + text);
      }
    }
    return String.join("\n", lines);
  }

  private JsonNode statusList(Link link) {
    JsonNode statuses = http.tree(http.require(send(link, "GET", "/rest/api/2/status", null, null, true),
        "read the statuses"));
    if (!statuses.isArray()) {
      throw new TrackerException(Kind.INVALID, "Jira returned an unreadable status list.");
    }
    return statuses;
  }

  @Override
  public List<String> statuses(Link link) {
    Set<String> names = new LinkedHashSet<>();
    for (JsonNode s : statusList(link)) {
      String name = singleLine(s.path("name").asString(""));
      if (!name.isEmpty() && name.length() <= 64 && names.size() < 200) {
        names.add(name);
      }
    }
    return List.copyOf(names);
  }

  // ── Plumbing ────────────────────────────────────────────────────────────────────────────────────────────────

  /** One request with the link's credential opened for it and closed after. */
  private Reply send(Link link, String method, String path, byte[] body, String contentType, boolean signed) {
    Map<String, String> headers = new LinkedHashMap<>();
    headers.put("Accept", "application/json");
    if (contentType != null) {
      headers.put("Content-Type", contentType);
    }
    if (contentType != null && contentType.startsWith("multipart/")) {
      headers.put("X-Atlassian-Token", "no-check");
    }
    URI uri = URI.create(link.apiUrl() + path);
    if (!signed) {
      return http.send(link, new TrackerHttp.Request(method, uri, headers, body), false);
    }
    return http.signed(link, new TrackerHttp.Request(method, uri, headers, body), token -> authorization(link, token),
        false);
  }

  private static String authorization(Link link, char[] token) {
    if (link.oauth()) {
      return "Bearer " + new String(token);
    }
    if (CLOUD.equals(link.deployment())) {
      return "Basic " + Base64.getEncoder().encodeToString((link.login() + ":" + new String(token))
          .getBytes(StandardCharsets.UTF_8));
    }
    return "Bearer " + new String(token);
  }

  private byte[] body(String name, Object value) {
    ObjectNode node = json.createObjectNode();
    if (value instanceof JsonNode tree) {
      node.set(name, tree);
    } else {
      node.put(name, String.valueOf(value));
    }
    return bytes(node);
  }

  private byte[] bytes(JsonNode node) {
    return json.writeValueAsBytes(node);
  }

  static String key(String key) {
    if (key == null || !Jql.KEY.matcher(key).matches()) {
      throw new TrackerException(Kind.INVALID, "That is not a Jira issue key (like PAY-311).");
    }
    return key;
  }

  private static String project(String scope) {
    if (scope == null || !Jql.PROJECT.matcher(scope).matches()) {
      throw new TrackerException(Kind.INVALID, "Choose a Jira project.");
    }
    return scope;
  }

  private static TrackerException invalidField(String id) {
    return new TrackerException(Kind.INVALID, "GateRook can't set the field '" + id.replaceAll("[^A-Za-z0-9_]", "?")
        + "' like that.");
  }

  private static String scalar(String id, JsonNode v) {
    if (!v.isString() && !v.isNumber()) {
      throw invalidField(id);
    }
    return v.asString("");
  }

  private static List<String> strings(String id, JsonNode v) {
    if (!v.isArray() || v.size() > 20) {
      throw invalidField(id);
    }
    Set<String> out = new LinkedHashSet<>();
    for (JsonNode one : v) {
      out.add(scalar(id, one));
    }
    return List.copyOf(out);
  }

  private static String first(JsonNode n, String... names) {
    for (String name : names) {
      String v = n.path(name).asString("");
      if (!v.isEmpty()) {
        return v;
      }
    }
    return "";
  }

  private static String singleLine(String text) {
    return text == null ? "" : text.replaceAll("[\\p{Cntrl}]+", " ").strip();
  }

  private static String cut(String text, int max) {
    return text.length() <= max ? text : text.substring(0, max);
  }

  private static String nullIfEmpty(String text) {
    return text.isEmpty() ? null : text;
  }

  private static Instant time(String text) {
    if (text.isEmpty()) {
      return null;
    }
    try {
      return OffsetDateTime.parse(text, JIRA_TIME).toInstant();
    } catch (DateTimeParseException e) {
      try {
        return OffsetDateTime.parse(text).toInstant();
      } catch (DateTimeParseException ignored) {
        return null;
      }
    }
  }

  private static String enc(String text) {
    return URLEncoder.encode(text, StandardCharsets.UTF_8).replace("+", "%20");
  }
}
