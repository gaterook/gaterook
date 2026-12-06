package com.gaterook.core.development.internal.tracker.github;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.CreateRequest;
import com.gaterook.core.development.CreateResult;
import com.gaterook.core.development.HandOffMove;
import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssueContext;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.IssueSort;
import com.gaterook.core.development.RunSettings;
import com.gaterook.core.development.TrackerHarness;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.development.internal.git.PullState;
import com.gaterook.core.development.internal.tracker.Credential;
import com.gaterook.core.development.internal.tracker.Link;
import com.gaterook.core.development.internal.tracker.RunOptions;
import com.gaterook.core.development.internal.tracker.TrackerException;
import com.gaterook.core.development.internal.tracker.TrackerException.Kind;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;
import mockwebserver3.MockResponse;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/** What is particular to GitHub: the search fallback, the Link header's origin, one moved-repository hop, create and moves. */
class GitHubTrackerTest {

  private static final String TOKEN = "github_pat_11ABCDEFG0xYzTokenValue1234567890";

  private TrackerHarness harness;
  private TrackerServer server;
  private GitHubTracker github;

  @BeforeEach
  void start() {
    harness = new TrackerHarness();
    server = new TrackerServer();
    github = new GitHubTracker(harness.http, harness.cursors, TrackerHarness.JSON);
  }

  @AfterEach
  void stop() {
    server.close();
    harness.close();
  }

  private String api() {
    return server.address() + "/api/v3";
  }

  private Link link(Map<String, String> settings) {
    return new Link("tk_ghtest000001", "gh", api(), "server", null, settings, false, Credential.of(TOKEN.toCharArray()));
  }

  private static String issue(String api, int n) {
    return "{\"number\":" + n + ",\"title\":\"t" + n + "\",\"state\":\"open\",\"html_url\":\"https://x.test/" + n
        + "\",\"repository_url\":\"" + api + "/repos/acme/api\",\"created_at\":\"2026-10-02T09:15:30Z\","
        + "\"updated_at\":\"2026-12-02T09:15:30Z\"}";
  }

  // ── Web origin ──────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void theWebOriginIsGitHubComOrTheEnterpriseServersHost() {
    assertThat(github.webOrigin("https://api.github.com")).isEqualTo("https://github.com");
    assertThat(github.webOrigin("https://ghe.example.com/api/v3")).isEqualTo("https://ghe.example.com");
    assertThat(github.webOrigin("https://ghe.example.com:8443/api/v3")).isEqualTo("https://ghe.example.com:8443");
    assertThatThrownBy(() -> github.webOrigin("http://ghe.example.com/api/v3")).isInstanceOf(TrackerException.class);
  }

  // ── Listing ─────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void runCommentsCannotFollowATransferOrWriteToAPullRequest() {
    String path = "/api/v3/repos/acme/api/issues/7";
    for (String wrong : List.of(issue(api(), 7).replace("/repos/acme/api", "/repos/acme/other"),
        issue(api(), 7).replace("\"number\":7", "\"number\":7,\"pull_request\":{}"))) {
      server.json("GET", path, 200, wrong);
      assertThatThrownBy(() -> github.commentCurrent(link(Map.of()), "acme/api#7", "update"))
          .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.NOT_FOUND));
    }
    assertThat(server.to("POST", path + "/comments")).isEmpty();
  }

  @Test
  void aRunSearchNamesOnlyItsRepositoryAndBindsTheCursorToIt() {
    server.on("GET", "/api/v3/search/issues", r -> new MockResponse.Builder().code(200)
        .addHeader("Link", "<" + api() + "/search/issues?page=2>; rel=\"next\"")
        .body("{\"items\":[" + issue(api(), 1) + "]}").build());
    String search = "checkout\" repo:acme/other";
    IssuePage page = github.searchScope(link(Map.of()), "acme/api", search, null);

    assertThat(page.items()).extracting(Issue::key).containsExactly("acme/api#1");
    assertThat(server.requests().getFirst().getUrl().queryParameter("q"))
        .isEqualTo("repo:acme/api is:issue \"checkout  repo:acme/other\"");
    assertThatThrownBy(() -> github.searchScope(link(Map.of()), "acme/other", search, page.next()))
        .isInstanceOf(TrackerException.class);
    assertThatThrownBy(() -> github.searchScope(link(Map.of()), "acme/api", "different", page.next()))
        .isInstanceOf(TrackerException.class);
    assertThatThrownBy(() -> github.searchScope(link(Map.of()), "acme/..", "", null))
        .isInstanceOf(TrackerException.class);
    assertThat(server.requests()).hasSize(1);
  }

  @Test
  void aTokenTheIssuesListRefusesFallsBackToTheSearch() {
    server.json("GET", "/api/v3/issues", 403, "{\"message\":\"Resource not accessible by personal access token\"}");
    server.on("GET", "/api/v3/search/issues", r -> TrackerServer.json(200,
        "{\"items\":[" + issue(api(), 1) + "]}"));

    IssuePage page = github.myIssues(link(Map.of()), null);

    assertThat(page.items()).extracting(i -> i.key()).containsExactly("acme/api#1");
    assertThat(server.to("GET", "/api/v3/search/issues").getFirst().getUrl().queryParameter("q"))
        .isEqualTo("is:issue is:open assignee:@me");
  }

  @Test
  void creationOrderIsSentToBothListingsAndIsBoundToTheCursor() {
    server.on("GET", "/api/v3/issues", r -> new MockResponse.Builder().code(200)
        .addHeader("Link", "<" + api() + "/issues?page=2>; rel=\"next\"").body("[]").build());
    server.json("GET", "/api/v3/search/issues", 200, "{\"items\":[]}");

    IssuePage oldest = github.myIssues(link(Map.of()), null, IssueSort.OLDEST);
    var list = server.to("GET", "/api/v3/issues").getFirst().getUrl();
    assertThat(list.queryParameter("sort")).isEqualTo("created");
    assertThat(list.queryParameter("direction")).isEqualTo("asc");
    assertThatThrownBy(() -> github.myIssues(link(Map.of()), oldest.next(), IssueSort.NEWEST))
        .isInstanceOf(TrackerException.class);
    assertThat(server.to("GET", "/api/v3/issues")).hasSize(1);

    github.search(link(Map.of()), "orders", null, IssueSort.NEWEST);
    var search = server.to("GET", "/api/v3/search/issues").getFirst().getUrl();
    assertThat(search.queryParameter("sort")).isEqualTo("created");
    assertThat(search.queryParameter("order")).isEqualTo("desc");
  }

  @Test
  void anIssueNamesItsRepositoryAsItsProjectHasNoTypeAndOpenIsNewWhileClosedIsDone() {
    server.on("GET", "/api/v3/issues", r -> TrackerServer.json(200, "[" + issue(api(), 1) + ","
        + issue(api(), 2).replace("\"state\":\"open\"", "\"state\":\"closed\"") + "]"));

    List<Issue> items = github.myIssues(link(Map.of()), null).items();

    assertThat(items.get(0)).extracting(Issue::projectKey, Issue::projectName, Issue::type, Issue::statusCategory)
        .containsExactly("acme/api", "acme/api", null, "new");
    assertThat(items.get(1).statusCategory()).isEqualTo("done");
    assertThat(items.getFirst().createdAt()).isEqualTo(Instant.parse("2026-10-02T09:15:30Z"));
    assertThat(items.getFirst().sprints()).isEmpty();
  }

  @Test
  void onlyAnExplicitlyOpenIssueWithNoAssigneesCanBeShownLocallyAsUnassigned() {
    String open = "\"state\":\"open\"";
    String unassigned = open + ",\"assignee\":null,\"assignees\":[]";
    server.json("GET", "/api/v3/search/issues", 200, "{\"items\":[" + String.join(",",
        issue(api(), 1).replace(open, unassigned),
        issue(api(), 2).replace(open, unassigned.replace("open", "closed")),
        issue(api(), 3).replace(open, open + ",\"assignee\":null,\"assignees\":[{\"login\":\"alex\"}]"),
        issue(api(), 4)) + "]}");

    IssuePage all = github.search(link(Map.of()), "", null);
    assertThat(all.items()).extracting(Issue::openAndUnassigned).containsExactly(true, false, false, false);
  }

  @Test
  void unassignedIssuesAreOpenOnesWithNoAssigneeAmongThoseOfTheAllListAndTheirCursorsAreTheirOwn() {
    server.on("GET", "/api/v3/search/issues", r -> new MockResponse.Builder().code(200)
        .addHeader("Link", "<" + api() + "/search/issues?page=2>; rel=\"next\"")
        .body("{\"items\":[" + issue(api(), 1) + "]}").build());

    IssuePage page = github.unassigned(link(Map.of()), "", null);
    github.unassigned(link(Map.of()), "checkout\u0007", null);

    List<String> asked = server.to("GET", "/api/v3/search/issues").stream()
        .map(r -> r.getUrl().queryParameter("q")).toList();
    assertThat(asked).containsExactly("is:issue is:open no:assignee involves:@me",
        "checkout is:issue is:open no:assignee");
    assertThatThrownBy(() -> github.search(link(Map.of()), "", page.next())).isInstanceOf(TrackerException.class);
    assertThat(github.unassigned(link(Map.of()), "", page.next()).items()).hasSize(1);
  }

  @Test
  void aNextLinkOnAnotherOriginIsNeverFollowedOrSealed() throws Exception {
    try (TrackerServer other = new TrackerServer()) {
      for (String next : new String[] {other.address() + "/api/v3/issues?page=2", "https://evil.example/api/v3/issues",
          api() + "/../admin/x", api() + "/issues/../../../x", "http://" + server.address().substring(7)
              + "/api/v3/issues", "/other/path", api().replace("://", "://user:pw@") + "/issues"}) {
        server.on("GET", "/api/v3/issues", r -> new MockResponse.Builder().code(200)
            .addHeader("Link", "<" + next + ">; rel=\"next\"").body("[" + issue(api(), 1) + "]").build());

        IssuePage page = github.myIssues(link(Map.of()), null);

        assertThat(page.items()).hasSize(1);
        assertThat(page.next()).as(next).isNull();
      }
      assertThat(other.requests()).isEmpty();
    }
  }

  @Test
  void aCursorForAnotherConnectionOrRequestIsRefused() {
    server.on("GET", "/api/v3/issues", r -> new MockResponse.Builder().code(200)
        .addHeader("Link", "<" + api() + "/issues?page=2>; rel=\"next\"").body("[" + issue(api(), 1) + "]").build());
    String cursor = github.myIssues(link(Map.of()), null).next();
    Link other = new Link("tk_other0000001", "o", api(), "server", null, Map.of(), false,
        Credential.of(TOKEN.toCharArray()));

    assertThatThrownBy(() -> github.myIssues(other, cursor)).isInstanceOf(TrackerException.class);
    assertThatThrownBy(() -> github.search(link(Map.of()), "x", cursor)).isInstanceOf(TrackerException.class);
  }

  // ── Redirects ───────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void aMovedRepositoryIsFollowedOnceOnTheSameHostForAGet() {
    server.on("GET", "/api/v3/repos/acme/old/issues/1", r -> new MockResponse.Builder().code(301)
        .addHeader("Location", api() + "/repositories/42/issues/1").build());
    server.json("GET", "/api/v3/repositories/42/issues/1", 200, issue(api(), 1).replace("api\"", "api\""));

    assertThat(github.get(link(Map.of()), "acme/old#1").key()).isEqualTo("acme/api#1");
    assertThat(server.to("GET", "/api/v3/repositories/42/issues/1").getFirst().getHeaders().get("Authorization"))
        .isEqualTo("Bearer " + TOKEN);
  }

  @Test
  void otherRedirectsAreMovedAndTheTokenGoesNowhereElse() throws Exception {
    try (TrackerServer other = new TrackerServer()) {
      server.on("GET", "/api/v3/repos/acme/cross/", r -> new MockResponse.Builder().code(301)
          .addHeader("Location", other.address() + "/x").build());
      server.on("GET", "/api/v3/repos/acme/twice/", r -> new MockResponse.Builder().code(301)
          .addHeader("Location", api() + "/repos/acme/twice/issues/1").build());
      server.on("POST", "/api/v3/repos/acme/api/issues/1/comments", r -> new MockResponse.Builder().code(307)
          .addHeader("Location", api() + "/elsewhere").build());

      for (Runnable call : new Runnable[] {() -> github.get(link(Map.of()), "acme/cross#1"),
          () -> github.get(link(Map.of()), "acme/twice#1"), () -> github.comment(link(Map.of()), "acme/api#1", "hi")}) {
        assertThatThrownBy(call::run).isInstanceOfSatisfying(TrackerException.class,
            e -> assertThat(e.kind()).isEqualTo(Kind.MOVED));
      }
      assertThat(other.requests()).isEmpty();
      assertThat(server.to("GET", "/api/v3/elsewhere")).isEmpty();
    }
  }

  // ── Address ─────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void theAddressIsGitHubDotComOrAnEnterpriseServersApiBase() {
    assertThat(github.baseUrl("", false)).isEqualTo("https://api.github.com");
    assertThat(github.baseUrl(null, false)).isEqualTo("https://api.github.com");
    assertThat(github.baseUrl("https://github.com/", false)).isEqualTo("https://api.github.com");
    assertThat(github.baseUrl("https://git.example.com", false)).isEqualTo("https://git.example.com/api/v3");
    assertThat(github.baseUrl("https://git.example.com/api/v3/", false)).isEqualTo("https://git.example.com/api/v3");
    for (String bad : new String[] {"http://git.example.com", "https://git.example.com/other", "ftp://x.test",
        "https://u:p@git.example.com", "https://git.example.com?x=1", "https://git.example.com/api/v3/../x"}) {
      assertThatThrownBy(() -> github.baseUrl(bad, false)).as(bad).isInstanceOf(TrackerException.class);
    }
    assertThat(github.baseUrl("http://127.0.0.1:8080", true)).isEqualTo("http://127.0.0.1:8080/api/v3");
    assertThatThrownBy(() -> github.baseUrl("http://127.0.0.1:8080", false)).isInstanceOf(TrackerException.class);
  }

  // ── Create ──────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void aNewIssueSendsTitleBodyAssigneesLabelsAndMilestone() throws Exception {
    server.on("POST", "/api/v3/repos/acme/api/issues", r -> TrackerServer.json(201,
        "{\"number\":9,\"labels\":[{\"name\":\"bug\"}],\"assignees\":[{\"login\":\"ada\"}],\"milestone\":{\"number\":3}}"));
    JsonNode fields = TrackerHarness.JSON.readTree(
        "{\"labels\":[\"bug\"],\"assignees\":[\"ada\"],\"milestone\":\"3\"}");

    CreateResult made = github.create(link(Map.of()), new CreateRequest("acme/api", null, "Checkout fails", "Pay twice.",
        List.of(), fields));

    assertThat(made.ref().key()).isEqualTo("acme/api#9");
    assertThat(made.url()).isEqualTo(server.address() + "/acme/api/issues/9");
    assertThat(made.warnings()).isEmpty();
    JsonNode sent = TrackerHarness.JSON.readTree(server.to("POST", "/api/v3/repos/acme/api/issues").getFirst()
        .getBody().utf8());
    assertThat(sent.path("title").asString()).isEqualTo("Checkout fails");
    assertThat(sent.path("body").asString()).isEqualTo("Pay twice.");
    assertThat(sent.path("labels").toString()).isEqualTo("[\"bug\"]");
    assertThat(sent.path("assignees").toString()).isEqualTo("[\"ada\"]");
    assertThat(sent.path("milestone").asInt()).isEqualTo(3);
  }

  @Test
  void whatGitHubIgnoredIsReportedAndNotSilentlyLost() throws Exception {
    server.json("POST", "/api/v3/repos/acme/api/issues", 201, "{\"number\":9,\"labels\":[],\"assignees\":[]}");
    JsonNode fields = TrackerHarness.JSON.readTree(
        "{\"labels\":[\"bug\"],\"assignees\":[\"ada\"],\"milestone\":\"3\"}");

    CreateResult made = github.create(link(Map.of()), new CreateRequest("acme/api", null, "T", "", List.of(), fields));

    assertThat(made.warnings()).hasSize(3).anyMatch(w -> w.contains("labels") && w.contains("bug"))
        .anyMatch(w -> w.contains("assignees")).anyMatch(w -> w.contains("milestone"));
  }

  @Test
  void invalidFieldsAndImagesAreRefusedBeforeAnyRequest() throws Exception {
    for (String json : new String[] {"{\"milestone\":\"x\"}", "{\"labels\":[\"a,b\"]}", "{\"labels\":\"bug\"}",
        "{\"assignees\":[\"a b\"]}", "{\"projects\":[\"1\"]}", "[1]"}) {
      JsonNode fields = TrackerHarness.JSON.readTree(json);
      assertThatThrownBy(() -> github.create(link(Map.of()), new CreateRequest("acme/api", null, "T", "", List.of(),
          fields))).as(json).isInstanceOfSatisfying(TrackerException.class,
              e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
    }
    assertThatThrownBy(() -> github.create(link(Map.of()), new CreateRequest("acme/api", null, "T", "", List.of(
        new CreateRequest.Image("a.png", "image/png", new byte[] {1})), null))).isInstanceOf(TrackerException.class);
    assertThat(github.capabilities().attachments()).isFalse();
    assertThat(github.capabilities().inlineImages()).isFalse();
    assertThat(server.requests()).isEmpty();
  }

  // ── Moves ───────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void leavingOpenIsTheDefaultAndSendsNothing() {
    List<HandOffMove> moves = github.handOffMoves(link(Map.of()), "acme/api#1");

    assertThat(moves).extracting(HandOffMove::id).containsExactly("leave", "close");
    assertThat(moves.getFirst().preferred()).isTrue();
    github.applyMove(link(Map.of()), "acme/api#1", "leave");
    assertThat(server.requests()).isEmpty();
  }

  @Test
  void closingSendsStateAndReasonAndTheLabelMoveExistsOnlyWhenConfigured() throws Exception {
    server.on("PATCH", "/api/v3/repos/acme/api/issues/1", r -> TrackerServer.json(200, "{}"));
    server.on("POST", "/api/v3/repos/acme/api/issues/1/labels", r -> TrackerServer.json(200, "[]"));
    Link labelled = link(Map.of("handOffLabel", "in-review"));

    github.applyMove(link(Map.of()), "acme/api#1", "close");
    assertThatThrownBy(() -> github.applyMove(link(Map.of()), "acme/api#1", "label:in-review"))
        .isInstanceOf(TrackerException.class);
    github.applyMove(labelled, "acme/api#1", "label:in-review");

    JsonNode patch = TrackerHarness.JSON.readTree(server.to("PATCH", "/api/v3/repos/acme/api/issues/1").getFirst()
        .getBody().utf8());
    assertThat(patch.path("state").asString()).isEqualTo("closed");
    assertThat(patch.path("state_reason").asString()).isEqualTo("completed");
    assertThat(github.handOffMoves(labelled, "acme/api#1")).extracting(HandOffMove::id)
        .containsExactly("leave", "close", "label:in-review");
    assertThat(TrackerHarness.JSON.readTree(server.to("POST", "/api/v3/repos/acme/api/issues/1/labels").getFirst()
        .getBody().utf8()).path("labels").toString()).isEqualTo("[\"in-review\"]");
    assertThatThrownBy(() -> github.applyMove(labelled, "acme/api#1", "label:other")).isInstanceOf(TrackerException.class);
  }

  @Test
  void aPullRequestOpensOnTheConnectionsOwnSiteAndARefusalIsTheTrackers() throws Exception {
    String web = server.address();
    server.on("POST", "/api/v3/repos/acme/api/pulls", r -> TrackerServer.json(201, "{\"number\":7,\"html_url\":\""
        + web + "/acme/api/pull/7\"}"));

    String url = github.openPullRequest(link(Map.of()), "acme/api", "gaterook/api-12", "main", "Round refunds",
        "Closes #12", true);

    assertThat(url).isEqualTo(web + "/acme/api/pull/7");
    server.json("POST", "/api/v3/repos/Acme/Portal/pulls", 201, "{\"html_url\":\"" + web + "/acme/portal/pull/21\"}");
    assertThat(github.openPullRequest(link(Map.of()), "Acme/Portal", "topic", "main", "Update portal", "", false))
        .isEqualTo(web + "/acme/portal/pull/21");
    server.json("POST", "/api/v3/repos/acme/shell/pulls", 201, "{\"html_url\":\"" + web + "/ACME/SHELL/pull/21/../edit\"}");
    assertThatThrownBy(() -> github.openPullRequest(link(Map.of()), "acme/shell", "topic", "main", "Update", "", false))
        .isInstanceOf(TrackerException.class);
    JsonNode sent = TrackerHarness.JSON.readTree(server.to("POST", "/api/v3/repos/acme/api/pulls").getFirst()
        .getBody().utf8());
    assertThat(sent.path("head").asString()).isEqualTo("gaterook/api-12");
    assertThat(sent.path("base").asString()).isEqualTo("main");
    assertThat(sent.path("title").asString()).isEqualTo("Round refunds");
    assertThat(sent.path("body").asString()).isEqualTo("Closes #12");
    assertThat(sent.path("draft").asBoolean()).isTrue();

    // An address elsewhere is not the pull request; a refusal says what GitHub refused.
    server.on("POST", "/api/v3/repos/acme/web/pulls", r -> TrackerServer.json(201,
        "{\"html_url\":\"https://evil.example/acme/web/pull/1\"}"));
    assertThatThrownBy(() -> github.openPullRequest(link(Map.of()), "acme/web", "b", "main", "t", "", false))
        .isInstanceOf(TrackerException.class).hasMessageContaining("address");
    server.on("POST", "/api/v3/repos/acme/locked/pulls", r -> TrackerServer.json(403,
        "{\"message\":\"Resource not accessible by integration\"}"));
    assertThatThrownBy(() -> github.openPullRequest(link(Map.of()), "acme/locked", "b", "main", "t", "", false))
        .isInstanceOf(TrackerException.class).satisfies(e -> assertThat(((TrackerException) e).kind())
            .isEqualTo(Kind.REJECTED));
    assertThatThrownBy(() -> github.openPullRequest(link(Map.of()), "../x", "b", "main", "t", "", false))
        .isInstanceOf(TrackerException.class);
  }

  private static final String HEAD = "a".repeat(40);
  private static final String MERGE = "b".repeat(40);

  private void checks(String repo, String sha, String runs, String statuses) {
    server.on("GET", "/api/v3/repos/" + repo + "/commits/" + sha + "/check-runs", r -> TrackerServer.json(200,
        "{\"check_runs\":[" + runs + "]}"));
    server.on("GET", "/api/v3/repos/" + repo + "/commits/" + sha + "/status", r -> TrackerServer.json(200,
        "{\"state\":\"pending\",\"statuses\":[" + statuses + "]}"));
  }

  @Test
  void aPullRequestIsReadWithCiOnItsHeadAndOnlyOnTheConnectionsOwnSite() throws Exception {
    String web = server.address();
    server.on("GET", "/api/v3/repos/acme/api/pulls/7", r -> TrackerServer.json(200, "{\"number\":7,\"html_url\":\""
        + web + "/acme/api/pull/7\",\"state\":\"closed\",\"merged\":true,\"merged_at\":\"2026-12-06T10:42:00Z\","
        + "\"merge_commit_sha\":\"" + MERGE + "\",\"base\":{\"ref\":\"main\"},\"head\":{\"sha\":\"" + HEAD
        + "\",\"ref\":\"gaterook/api-12\",\"repo\":{\"full_name\":\"acme/api\"}}}"));
    checks("acme/api", HEAD, "{\"status\":\"completed\",\"conclusion\":\"success\"}", "");

    assertThat(github.pullRequest(link(Map.of()), "acme/api", 7)).isEqualTo(new PullState(web + "/acme/api/pull/7", 7,
        PullState.MERGED, Instant.parse("2026-12-06T10:42:00Z"), "main", HEAD, MERGE, PullState.PASSED));
    assertThat(server.to("GET", "/api/v3/repos/acme/api/commits/" + HEAD + "/check-runs").getFirst().getUrl()
        .queryParameter("per_page")).isEqualTo("100");

    // Open, with a failed status: its merge commit means nothing until it is merged.
    String failing = "c".repeat(40);
    server.on("GET", "/api/v3/repos/acme/api/pulls/8", r -> TrackerServer.json(200, "{\"number\":8,\"html_url\":\""
        + web + "/acme/api/pull/8\",\"state\":\"open\",\"merged_at\":null,\"merge_commit_sha\":\"" + MERGE
        + "\",\"base\":{\"ref\":\"main\"},\"head\":{\"sha\":\"" + failing + "\"}}"));
    checks("acme/api", failing, "{\"status\":\"in_progress\",\"conclusion\":null}", "{\"state\":\"failure\"}");
    PullState open = github.pullRequest(link(Map.of()), "acme/api", 8);
    assertThat(open.state()).isEqualTo(PullState.OPEN);
    assertThat(open.mergeSha()).isNull();
    assertThat(open.ci()).isEqualTo(PullState.FAILED);

    // Closed without a merge, by a token that can't read checks: it still reads, and CI is unknown.
    String unread = "d".repeat(40);
    server.on("GET", "/api/v3/repos/acme/api/pulls/9", r -> TrackerServer.json(200, "{\"number\":9,\"html_url\":\""
        + web + "/acme/api/pull/9\",\"state\":\"closed\",\"merged\":false,\"merged_at\":null,\"head\":{\"sha\":\""
        + unread + "\"}}"));
    server.on("GET", "/api/v3/repos/acme/api/commits/" + unread + "/check-runs", r -> TrackerServer.json(403,
        "{\"message\":\"Resource not accessible by personal access token\"}"));
    PullState closed = github.pullRequest(link(Map.of()), "acme/api", 9);
    assertThat(closed.closed()).isTrue();
    assertThat(closed.ci()).isEqualTo(PullState.UNKNOWN);

    // Another site's address is not the pull request asked for, nor is another number.
    server.on("GET", "/api/v3/repos/acme/api/pulls/10", r -> TrackerServer.json(200, "{\"number\":10,\"html_url\":"
        + "\"https://evil.example/acme/api/pull/10\",\"state\":\"open\"}"));
    assertThatThrownBy(() -> github.pullRequest(link(Map.of()), "acme/api", 10)).isInstanceOf(TrackerException.class);
    server.on("GET", "/api/v3/repos/acme/api/pulls/11", r -> TrackerServer.json(200, "{\"number\":12,\"html_url\":\""
        + web + "/acme/api/pull/12\",\"state\":\"open\"}"));
    assertThatThrownBy(() -> github.pullRequest(link(Map.of()), "acme/api", 11)).isInstanceOf(TrackerException.class);
    assertThatThrownBy(() -> github.pullRequest(link(Map.of()), "../x", 7)).isInstanceOf(TrackerException.class);
    assertThatThrownBy(() -> github.pullRequest(link(Map.of()), "acme/api", 0)).isInstanceOf(TrackerException.class);
  }

  @Test
  void thePullRequestOfARunsBranchIsTheRepositorysOwnNeverAForksOfTheSameName() throws Exception {
    String web = server.address();
    server.on("GET", "/api/v3/repos/acme/api/pulls", r -> TrackerServer.json(200, "["
        + "{\"number\":21,\"html_url\":\"" + web + "/acme/api/pull/21\",\"state\":\"open\",\"head\":{\"sha\":\""
        + MERGE + "\",\"ref\":\"gaterook/api-12\",\"repo\":{\"full_name\":\"mallory/api\"}},\"base\":{\"ref\":"
        + "\"main\"}},"
        + "{\"number\":20,\"html_url\":\"" + web + "/acme/api/pull/20\",\"state\":\"open\",\"head\":{\"sha\":\""
        + HEAD + "\",\"ref\":\"gaterook/api-12\",\"repo\":{\"full_name\":\"Acme/API\"}},\"base\":{\"ref\":"
        + "\"main\"}}]"));
    checks("acme/api", HEAD, "", "");

    assertThat(github.pullRequestFrom(link(Map.of()), "acme/api", "gaterook/api-12")).contains(new PullState(
        web + "/acme/api/pull/20", 20, PullState.OPEN, null, "main", HEAD, null, PullState.NONE));
    var asked = server.to("GET", "/api/v3/repos/acme/api/pulls").getFirst().getUrl();
    assertThat(asked.queryParameter("head")).isEqualTo("acme:gaterook/api-12");
    assertThat(asked.queryParameter("state")).isEqualTo("all");

    server.on("GET", "/api/v3/repos/acme/web/pulls", r -> TrackerServer.json(200, "[]"));
    assertThat(github.pullRequestFrom(link(Map.of()), "acme/web", "gaterook/api-12")).isEmpty();
    assertThatThrownBy(() -> github.pullRequestFrom(link(Map.of()), "acme/api", "--evil"))
        .isInstanceOf(TrackerException.class);
  }

  @Test
  void ciOnACommitComesFromItsCheckRunsAndStatuses() {
    checks("acme/api", MERGE, "{\"status\":\"completed\",\"conclusion\":\"success\"}", "{\"state\":\"success\"}");
    assertThat(github.commitChecks(link(Map.of()), "acme/api", MERGE)).isEqualTo(PullState.PASSED);
    checks("acme/api", HEAD, "{\"status\":\"queued\",\"conclusion\":null}", "");
    assertThat(github.commitChecks(link(Map.of()), "acme/api", HEAD)).isEqualTo(PullState.PENDING);
    assertThatThrownBy(() -> github.commitChecks(link(Map.of()), "acme/api", "main"))
        .isInstanceOf(TrackerException.class);
  }

  // ── Runs: what an agent gets ────────────────────────────────────────────────────────────────────────────────

  private static String comments(int from, int to) {
    StringBuilder out = new StringBuilder("[");
    for (int i = from; i <= to; i++) {
      out.append(i == from ? "" : ",").append("{\"user\":{\"login\":\"u").append(i).append("\"},\"created_at\":"
          + "\"2026-11-30T10:00:00Z\",\"body\":\"c").append(i).append("\"}");
    }
    return out.append("]").toString();
  }

  @Test
  void anAgentGetsTheLabelsAndTheFiveNewestCommentsReadFromTheLastPageBack() {
    server.on("GET", "/api/v3/repos/acme/api/issues/1", r -> TrackerServer.json(200, "{\"number\":1,\"comments\":"
        + "103,\"labels\":[{\"name\":\"bug\"},{\"name\":\" ui \"},{\"name\":\"\"}]}"));
    server.on("GET", "/api/v3/repos/acme/api/issues/1/comments", r -> TrackerServer.json(200,
        "2".equals(r.getUrl().queryParameter("page")) ? comments(101, 103) : comments(1, 100)));

    IssueContext got = github.context(link(Map.of()), "acme/api#1", Set.of(RunOptions.LABELS, RunOptions.COMMENTS));

    assertThat(got.labels()).containsExactly("bug", "ui");
    assertThat(got.comments()).extracting(c -> c.author() + ": " + c.body()).containsExactly("u99: c99",
        "u100: c100", "u101: c101", "u102: c102", "u103: c103");
    assertThat(server.to("GET", "/api/v3/repos/acme/api/issues/1/comments")).extracting(r -> r.getUrl()
        .queryParameter("page")).containsExactly("2", "1");
    assertThat(got.linked()).isEmpty();
    assertThat(server.to("GET", "/api/v3/repos/acme/api/issues/1/timeline")).isEmpty();
  }

  @Test
  void linkedIssuesAndPullRequestsAreThoseThatMentionTheIssueEachOnce() {
    server.on("GET", "/api/v3/repos/acme/api/issues/1/timeline", r -> TrackerServer.json(200, "["
        + "{\"event\":\"labeled\"},"
        + "{\"event\":\"cross-referenced\",\"source\":{\"issue\":{\"number\":7,\"title\":\"Show local times\","
        + "\"pull_request\":{},\"repository\":{\"full_name\":\"acme/api\"}}}},"
        + "{\"event\":\"cross-referenced\",\"source\":{\"issue\":{\"number\":7,\"title\":\"Show local times\","
        + "\"pull_request\":{},\"repository\":{\"full_name\":\"acme/api\"}}}},"
        + "{\"event\":\"cross-referenced\",\"source\":{\"issue\":{\"number\":3,\"title\":\"Times in UTC\","
        + "\"repository\":{\"full_name\":\"acme/web\"}}}},"
        + "{\"event\":\"cross-referenced\",\"source\":{\"issue\":{\"number\":4,\"title\":\"x\","
        + "\"repository\":{\"full_name\":\"../evil\"}}}}]"));

    IssueContext got = github.context(link(Map.of()), "acme/api#1", Set.of(RunOptions.LINKED));

    assertThat(got.linked()).extracting(l -> l.key() + " " + l.pullRequest() + " " + l.title()).containsExactly(
        "#7 true Show local times", "acme/web#3 false Times in UTC");
    assertThat(server.to("GET", "/api/v3/repos/acme/api/issues/1")).allSatisfy(r -> assertThat(r.getUrl()
        .encodedPath()).endsWith("/timeline"));
  }

  @Test
  void startingARunChangesNothingOnGitHubAndTheHandOffSaysItFixesTheIssue() {
    RunOptions options = github.runOptions();

    assertThat(options.parts()).extracting(p -> p.id() + "=" + p.on()).containsExactly("comments=true", "labels=true",
        "linked=false");
    assertThat(options.offers()).isEqualTo(new RunSettings.Offers(false, false, true));
    assertThat(options.startStatus()).isNull();
    assertThat(options.handOffStatus()).isNull();
    assertThat(github.statuses(link(Map.of()))).isEmpty();
    assertThatThrownBy(() -> github.logWork(link(Map.of()), "acme/api#1", Instant.EPOCH,
        Duration.ofMinutes(5), null)).isInstanceOf(TrackerException.class);
    assertThat(server.requests()).isEmpty();
  }

  @Test
  void scopesFollowThePagesOfTheRepositoryList() {
    server.on("GET", "/api/v3/user/repos", r -> "2".equals(r.getUrl().queryParameter("page"))
        ? TrackerServer.json(200, "[{\"full_name\":\"acme/web\"}]")
        : new MockResponse.Builder().code(200).addHeader("Link", "<" + api() + "/user/repos?page=2>; rel=\"next\"")
            .body("[{\"full_name\":\"acme/api\",\"has_issues\":true}]").build());

    assertThat(github.scopes(link(Map.of()))).extracting(s -> s.key()).contains("acme/api");
  }

  // ── A sign-in's token and organizations that restrict OAuth apps ────────────────────────────────────────────

  /** GitHub's refusal when an organization restricts OAuth apps; the rest of its text is never shown. */
  private static String restricted(String org) {
    return "{\"message\":\"Although you appear to have the correct authorization credentials, the `" + org
        + "` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is "
        + "limited. Secret-looking detail 9f8e7d6c.\",\"documentation_url\":\"https://docs.github.com/x\"}";
  }

  private Link signedIn() {
    return new Link("tk_ghtest000002", "gh", api(), api(), "cloud", null, Map.of(), false, true,
        Credential.of(TOKEN.toCharArray()));
  }

  @Test
  void anOrganizationThatRestrictsOAuthAppsIsNamedForASignInWithTheWayToAskForAccess() {
    server.json("GET", "/api/v3/repos/acme/api/issues/7", 403, restricted("acme-corp"));

    assertThatThrownBy(() -> github.get(signedIn(), "acme/api#7")).isInstanceOfSatisfying(TrackerException.class,
        e -> {
          assertThat(e.kind()).isEqualTo(Kind.REJECTED);
          assertThat(e.getMessage()).isEqualTo("acme-corp restricts OAuth apps. Ask for access for GateRook: "
              + "https://github.com/settings/connections/applications/Ov23ctr8pxy4jy8NwDha");
        });
  }

  @Test
  void anOrganizationNameOfAnotherShapeIsNotRepeated() {
    AtomicReference<String> org = new AtomicReference<>();
    server.on("GET", "/api/v3/repos/acme/api/issues/7", r -> TrackerServer.json(403, restricted(org.get())));
    for (String name : new String[] {"acme<b>corp", "a".repeat(40), "acme corp", ""}) {
      org.set(name);
      assertThatThrownBy(() -> github.get(signedIn(), "acme/api#7")).as(name)
          .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.getMessage()).isEqualTo(
              "An organization restricts OAuth apps. Ask for access for GateRook: "
                  + "https://github.com/settings/connections/applications/Ov23ctr8pxy4jy8NwDha"));
    }
  }

  @Test
  void aTokenConnectionKeepsItsOwnRefusalAndOtherRefusalsOfASignInToo() {
    server.json("GET", "/api/v3/repos/acme/api/issues/7", 403, restricted("acme-corp"));
    server.json("GET", "/api/v3/repos/acme/api/issues/8", 403, "{\"message\":\"Resource not accessible by "
        + "integration\"}");

    assertThatThrownBy(() -> github.get(link(Map.of()), "acme/api#7")).isInstanceOfSatisfying(
        TrackerException.class, e -> assertThat(e.getMessage()).startsWith("The ticket system refused to read the issue")
            .doesNotContain("restricts OAuth apps"));
    assertThatThrownBy(() -> github.get(signedIn(), "acme/api#8")).isInstanceOfSatisfying(TrackerException.class,
        e -> assertThat(e.getMessage()).startsWith("The ticket system refused to read the issue")
            .contains("Resource not accessible by integration"));
  }

  @Test
  void anIssueKeyNamesItsRepository() {
    assertThat(github.scopeOf("acme/api#12")).isEqualTo("acme/api");
    for (String bad : new String[] {null, "", "acme/api", "acme/..#1", "PAY-311", "acme/api#0", "../x#1"}) {
      assertThat(github.scopeOf(bad)).as(String.valueOf(bad)).isNull();
    }
  }
}
