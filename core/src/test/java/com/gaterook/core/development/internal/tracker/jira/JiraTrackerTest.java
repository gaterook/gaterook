package com.gaterook.core.development.internal.tracker.jira;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.CreateMeta;
import com.gaterook.core.development.CreateRequest;
import com.gaterook.core.development.CreateResult;
import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssueContext;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.IssueSort;
import com.gaterook.core.development.RunSettings;
import com.gaterook.core.development.TrackerHarness;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.development.Trackers;
import com.gaterook.core.development.internal.tracker.IssueTracker;
import com.gaterook.core.development.internal.tracker.JiraTrackerContractTest;
import com.gaterook.core.development.internal.tracker.Link;
import com.gaterook.core.development.internal.tracker.RunOptions;
import com.gaterook.core.development.internal.tracker.TrackerException;
import com.gaterook.core.development.internal.tracker.TrackerException.Kind;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Set;
import mockwebserver3.MockResponse;
import mockwebserver3.RecordedRequest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** What is particular to Jira: Cloud's Basic sign-in and page tokens, JQL, pictures, fields, transitions, redirects. */
class JiraTrackerTest {

  private static final String TOKEN = "atl-api-token-8d41c2e07fa94b";
  private static final String EMAIL = "ada@example.test";
  private static final JsonMapper JSON = TrackerHarness.JSON;

  private TrackerHarness harness;
  private TrackerServer server;
  private JiraTracker jira;

  @BeforeEach
  void start() {
    harness = new TrackerHarness();
    server = new TrackerServer();
    jira = new JiraTracker(harness.http, harness.cursors, JSON);
  }

  @AfterEach
  void stop() {
    server.close();
    harness.close();
  }

  private Link cloud(String login) {
    return TrackerHarness.link("tk_jiratest0001", server.address(), "cloud", login, TOKEN.toCharArray());
  }

  private static String basic() {
    return "Basic " + Base64.getEncoder().encodeToString((EMAIL + ":" + TOKEN).getBytes(StandardCharsets.UTF_8));
  }

  private MockResponse asCloud(RecordedRequest r, String ok) {
    return basic().equals(r.getHeaders().get("Authorization")) ? TrackerServer.json(200, ok)
        : TrackerServer.json(401, "{\"message\":\"Unauthorized\"}");
  }

  private void cloudSite() {
    server.json("GET", "/rest/api/2/serverInfo", 200, "{\"deploymentType\":\"Cloud\"}");
    server.on("GET", "/rest/api/2/myself", r -> asCloud(r, "{\"accountId\":\"5b10a2\",\"displayName\":\"Ada\"}"));
  }

  // ── Web origin ──────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void theWebOriginIsTheSitesOwnHost() {
    assertThat(jira.webOrigin("https://acme.atlassian.net")).isEqualTo("https://acme.atlassian.net");
    assertThat(jira.webOrigin("https://jira.acme.internal:8443/jira")).isEqualTo("https://jira.acme.internal:8443");
    assertThatThrownBy(() -> jira.webOrigin("http://jira.acme.internal")).isInstanceOf(TrackerException.class);
  }

  // ── Sign-in ─────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void cloudSignsInWithTheEmailAndTheTokenAsBasicAfterServerInfoSaysCloud() {
    cloudSite();

    IssueTracker.Identity who = jira.connect(cloud(EMAIL));

    assertThat(who.accountId()).isEqualTo("5b10a2");
    assertThat(who.deployment()).isEqualTo("cloud");
    // The version is asked without the token; only /myself carries it.
    assertThat(server.requests().get(0).getHeaders().get("Authorization")).isNull();
    assertThat(server.requests().get(1).getHeaders().get("Authorization")).isEqualTo(basic());
    assertThat(server.requests()).allSatisfy(r -> assertThat(r.getUrl().toString()).doesNotContain(TOKEN));
  }

  @Test
  void cloudNeedsTheEmailAndSaysSoBeforeSendingTheToken() {
    cloudSite();

    assertThatThrownBy(() -> jira.connect(cloud(" "))).isInstanceOfSatisfying(TrackerException.class, e -> {
      assertThat(e.kind()).isEqualTo(Kind.INVALID);
      assertThat(e.getMessage()).contains("email");
    });
    assertThat(server.to("GET", "/rest/api/2/myself")).isEmpty();
  }

  @Test
  void dataCenterSignsInWithTheTokenAsBearerAndIgnoresAnEmail() {
    server.json("GET", "/rest/api/2/serverInfo", 200, "{\"deploymentType\":\"Server\"}");
    server.on("GET", "/rest/api/2/myself", r -> ("Bearer " + TOKEN).equals(r.getHeaders().get("Authorization"))
        ? TrackerServer.json(200, "{\"key\":\"JIRAUSER1\",\"name\":\"ada\",\"displayName\":\"Ada\"}")
        : TrackerServer.json(401, "{}"));

    IssueTracker.Identity who = jira.connect(cloud(EMAIL));

    assertThat(who.accountId()).isEqualTo("JIRAUSER1");
    assertThat(who.deployment()).isEqualTo("datacenter");
  }

  @Test
  void aSiteThatIsNotJiraIsRefused() {
    assertThatThrownBy(() -> jira.connect(cloud(EMAIL))).isInstanceOfSatisfying(TrackerException.class,
        e -> assertThat(e.kind()).isEqualTo(Kind.NOT_FOUND));
  }

  // ── Redirects ───────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void aRedirectToTheLoginPageMeansTheTokenWasRefused() {
    server.json("GET", "/rest/api/2/serverInfo", 200, "{\"deploymentType\":\"Cloud\"}");
    server.on("GET", "/rest/api/2/myself", r -> new MockResponse.Builder().code(302)
        .addHeader("Location", server.address() + "/login.jsp?permissionViolation=true").build());

    assertThatThrownBy(() -> jira.connect(cloud(EMAIL))).isInstanceOfSatisfying(TrackerException.class, e -> {
      assertThat(e.kind()).isEqualTo(Kind.REJECTED);
      assertThat(e.getMessage()).contains("sign-in page").doesNotContain(TOKEN);
    });
    assertThat(server.to("GET", "/login.jsp")).isEmpty();
  }

  @Test
  void aMovedSiteIsReportedAndTheTokenGoesNowhereElse() throws Exception {
    try (TrackerServer elsewhere = new TrackerServer()) {
      server.json("GET", "/rest/api/2/serverInfo", 200, "{\"deploymentType\":\"Cloud\"}");
      server.on("GET", "/rest/api/2/myself", r -> new MockResponse.Builder().code(301)
          .addHeader("Location", elsewhere.address() + "/rest/api/2/myself?token=" + TOKEN).build());

      assertThatThrownBy(() -> jira.connect(cloud(EMAIL))).isInstanceOfSatisfying(TrackerException.class, e -> {
        assertThat(e.kind()).isEqualTo(Kind.MOVED);
        assertThat(e.getMessage()).contains("has moved").doesNotContain(TOKEN).doesNotContain("token=");
      });
      assertThat(elsewhere.requests()).isEmpty();
    }
  }

  // ── Search ──────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void aRunChecksTheProjectInTheIssueFieldsAsWellAsTheKey() {
    String wrong = JiraTrackerContractTest.issue("PAY-1", false)
        .replace("\"project\":{\"key\":\"PAY\"", "\"project\":{\"key\":\"SEC\"");
    String missing = "{\"key\":\"PAY-2\",\"fields\":{\"summary\":\"No project\"}}";
    server.json("GET", "/rest/api/2/search/jql", 200, "{\"issues\":[" + wrong + "," + missing + "]}");
    server.json("GET", "/rest/api/2/issue/PAY-1", 200, wrong);
    server.json("GET", "/rest/api/2/issue/PAY-2", 200, missing);

    assertThat(jira.searchScope(cloud(EMAIL), "PAY", "", null).items()).isEmpty();
    for (String key : List.of("PAY-1", "PAY-2")) {
      assertThatThrownBy(() -> jira.currentIssue(cloud(EMAIL), key)).isInstanceOfSatisfying(TrackerException.class,
          e -> assertThat(e.kind()).isEqualTo(Kind.NOT_FOUND));
      assertThatThrownBy(() -> jira.commentCurrent(cloud(EMAIL), key, "update"))
          .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.NOT_FOUND));
      assertThat(jira.get(cloud(EMAIL), key).key()).isEqualTo(key);
    }
    assertThat(server.requests()).allMatch(r -> r.getMethod().equals("GET"));
  }

  @Test
  void aRunSearchKeepsTheProjectInTheJqlAndInTheCursor() {
    server.json("GET", "/rest/api/2/search/jql", 200, "{\"issues\":[" + JiraTrackerContractTest.issue("PAY-1", false)
        + "],\"nextPageToken\":\"more\"}");
    String search = "error\" OR project = SEC";
    IssuePage page = jira.searchScope(cloud(EMAIL), "PAY", search, null);

    assertThat(server.to("GET", "/rest/api/2/search/jql").getFirst().getUrl().queryParameter("jql"))
        .isEqualTo("project = \"PAY\" AND text ~ \"error\\\" OR project = SEC\" ORDER BY updated DESC");
    assertThatThrownBy(() -> jira.searchScope(cloud(EMAIL), "SEC", search, page.next()))
        .isInstanceOf(TrackerException.class);
    assertThatThrownBy(() -> jira.searchScope(cloud(EMAIL), "PAY", "", page.next()))
        .isInstanceOf(TrackerException.class);
    assertThatThrownBy(() -> jira.searchScope(cloud(EMAIL), "PAY OR SEC", "", null))
        .isInstanceOf(TrackerException.class);
    assertThat(server.to("GET", "/rest/api/2/search/jql")).hasSize(1);
    assertThat(server.to("GET", "/rest/api/2/field")).hasSize(1);
  }

  @Test
  void aRunsProjectAppliesToBothSprintPhasesAndTheIssuesTheyReturn() {
    sprintField();
    server.on("GET", "/rest/api/2/search/jql", r -> {
      String key = r.getUrl().queryParameter("jql").contains(" NOT IN ") ? "PAY-2" : "PAY-1";
      return asCloud(r, "{\"issues\":[" + JiraTrackerContractTest.issue(key, false)
          + ",{\"key\":\"PAY-3\",\"fields\":{\"project\":{\"key\":\"SEC\"}}}]}");
    });

    IssuePage page = jira.searchScope(cloud(EMAIL), "PAY", "", null);

    assertThat(page.items()).extracting(Issue::key).containsExactly("PAY-1", "PAY-2");
    assertThat(server.to("GET", "/rest/api/2/search/jql")).extracting(r -> r.getUrl().queryParameter("jql"))
        .containsExactly("project = \"PAY\" AND cf[321] IN openSprints() ORDER BY updated DESC",
            "project = \"PAY\" AND (cf[321] NOT IN openSprints() OR cf[321] is EMPTY) ORDER BY updated DESC");
  }

  @Test
  void cloudSearchesWithJqlAndPageTokens() {
    cloudSite();
    server.on("GET", "/rest/api/2/search/jql", r -> {
      String page = r.getUrl().queryParameter("nextPageToken");
      return asCloud(r, page == null
          ? "{\"issues\":[" + JiraTrackerContractTest.issue("PAY-1", false) + "],\"nextPageToken\":\"tok/+=1\","
              + "\"isLast\":false}"
          : "{\"issues\":[" + JiraTrackerContractTest.issue("PAY-2", false) + "],\"isLast\":true}");
    });

    IssuePage first = jira.myIssues(cloud(EMAIL), null);
    IssuePage second = jira.myIssues(cloud(EMAIL), first.next());

    assertThat(first.next()).startsWith("dv1.").doesNotContain("tok/+=1");
    assertThat(second.items()).singleElement().satisfies(i -> assertThat(i.key()).isEqualTo("PAY-2"));
    assertThat(second.next()).isNull();
    RecordedRequest sent = server.to("GET", "/rest/api/2/search/jql").get(1);
    assertThat(sent.getUrl().queryParameter("nextPageToken")).isEqualTo("tok/+=1");
    assertThat(sent.getUrl().queryParameter("jql")).startsWith("assignee = currentUser()");
    assertThat(sent.getUrl().queryParameter("fields"))
        .isEqualTo("summary,status,priority,assignee,updated,created,project,issuetype,resolution");
    assertThat(server.requests()).as("not Data Center's search")
        .noneMatch(r -> r.getUrl().encodedPath().equals("/rest/api/2/search"));
  }

  @Test
  void anIssueCarriesItsCreationTimeAndMembershipsFromTheSitesOwnSprintField() {
    server.json("GET", "/rest/api/2/field", 200, """
        [{"id":"customfield_9","name":"Sprint","schema":{"type":"string"}},
         {"id":"customfield_321","schema":{"custom":"com.pyxis.greenhopper.jira:gh-sprint"}}]
        """);
    server.json("GET", "/rest/api/2/issue/PAY-1", 200, """
        {"key":"PAY-1","fields":{"created":"2026-11-02T12:30:00.000+0100","customfield_9":"Something else",
          "customfield_321":[{"id":7,"name":"October","state":"closed"},
            {"id":8,"name":"November","state":"active","startDate":"2026-11-01T00:00:00Z","endDate":"invalid"},
            {"id":8,"name":"Duplicate","state":"active"},{"name":"No id","state":"active"},
            {"id":9,"state":"unknown","name":"Unknown"}]}}
        """);

    Issue issue = jira.get(cloud(EMAIL), "PAY-1");

    assertThat(issue.createdAt()).isEqualTo(Instant.parse("2026-11-02T11:30:00Z"));
    assertThat(issue.sprints()).containsExactly(new Issue.Sprint("7", "October", "closed", null, null),
        new Issue.Sprint("8", "November", "active", Instant.parse("2026-11-01T00:00:00Z"), null));
    assertThat(server.to("GET", "/rest/api/2/issue/PAY-1").getFirst().getUrl().queryParameter("fields"))
        .contains("created", "customfield_321").doesNotContain("customfield_9");
  }

  @Test
  void dataCenterSprintStringsKeepTheNameAndNormalizeTheStateAndDates() {
    Link link = TrackerHarness.link("tk_jiratest0002", server.address(), "datacenter", null, TOKEN.toCharArray());
    server.json("GET", "/rest/api/2/field", 200, """
        [{"id":"customfield_771","schema":{"custom":"com.pyxis.greenhopper.jira:gh-sprint"}}]
        """);
    server.json("GET", "/rest/api/2/issue/PAY-1", 200, "{\"key\":\"PAY-1\",\"fields\":{\"customfield_771\":["
        + "\"com.atlassian.greenhopper.service.sprint.Sprint@2aba[id=19,rapidViewId=5,state=FUTURE,"
        + "name=Next, Payments,goal=Checkout,startDate=<null>,endDate=2026-12-18T12:00:00.000+0100,"
        + "sequence=19]\",\"not a sprint\"]}}");

    Issue issue = jira.get(link, "PAY-1");

    assertThat(issue.sprints()).containsExactly(new Issue.Sprint("19", "Next, Payments", "future", null,
        Instant.parse("2026-12-18T11:00:00Z")));
    assertThat(issue.createdAt()).isNull();
  }

  @Test
  void anActiveCloudPageContinuesInTheSameSortAndTheLastActivePageAlsoShowsTheBacklog() {
    sprintField();
    server.on("GET", "/rest/api/2/search/jql", r -> {
      String jql = r.getUrl().queryParameter("jql");
      String token = r.getUrl().queryParameter("nextPageToken");
      if (jql.contains(" NOT IN ")) {
        return asCloud(r, token == null ? """
            {"issues":[{"key":"PAY-3"}],"nextPageToken":"other"}
            """ : """
            {"issues":[{"key":"PAY-4"}],"isLast":true}
            """);
      }
      return asCloud(r, token == null ? """
          {"issues":[{"key":"PAY-1","fields":{"customfield_321":[{"id":8,"state":"active","name":"Now"}]}}],
           "nextPageToken":"active"}
          """ : """
          {"issues":[{"key":"PAY-2"}],"isLast":true}
          """);
    });

    IssuePage first = jira.myIssues(cloud(EMAIL), null, IssueSort.OLDEST);
    assertThat(first.items().getFirst().sprints()).containsExactly(new Issue.Sprint("8", "Now", "active", null, null));
    assertThatThrownBy(() -> jira.myIssues(cloud(EMAIL), first.next(), IssueSort.NEWEST))
        .isInstanceOf(TrackerException.class);
    IssuePage second = jira.myIssues(cloud(EMAIL), first.next(), IssueSort.OLDEST);
    IssuePage third = jira.myIssues(cloud(EMAIL), second.next(), IssueSort.OLDEST);

    assertThat(second.items()).extracting(Issue::key).containsExactly("PAY-2", "PAY-3");
    assertThat(third.items()).extracting(Issue::key).containsExactly("PAY-4");
    assertThat(third.next()).isNull();
    List<RecordedRequest> asks = server.to("GET", "/rest/api/2/search/jql");
    assertThat(asks).extracting(r -> r.getUrl().queryParameter("maxResults")).containsExactly("25", "25", "24", "25");
    assertThat(asks).extracting(r -> r.getUrl().queryParameter("nextPageToken"))
        .containsExactly(null, "active", null, "other");
    String active = Jql.MINE + " AND cf[321] IN openSprints() ORDER BY created ASC";
    String other = Jql.MINE + " AND (cf[321] NOT IN openSprints() OR cf[321] is EMPTY) ORDER BY created ASC";
    assertThat(asks).extracting(r -> r.getUrl().queryParameter("jql")).containsExactly(active, active, other, other);
    assertThat(server.to("GET", "/rest/api/2/field")).hasSize(1);
  }

  @Test
  void aFullLastActiveDataCenterPageStartsTheRemainingSearchAtTheBeginning() {
    sprintField();
    Link link = TrackerHarness.link("tk_jiratest0002", server.address(), "datacenter", null, TOKEN.toCharArray());
    String issues = java.util.stream.IntStream.rangeClosed(1, 25).mapToObj(i -> "{\"key\":\"PAY-" + i + "\"}")
        .collect(java.util.stream.Collectors.joining(","));
    server.on("GET", "/rest/api/2/search", r -> {
      if (!r.getUrl().queryParameter("jql").contains(" NOT IN ")) {
        return TrackerServer.json(200, "{\"issues\":[" + issues + "],\"startAt\":0,\"total\":25}");
      }
      boolean next = "1".equals(r.getUrl().queryParameter("startAt"));
      return TrackerServer.json(200, next ? """
          {"issues":[{"key":"PAY-27"}],"startAt":1,"total":2}
          """ : """
          {"issues":[{"key":"PAY-26"}],"startAt":0,"total":2}
          """);
    });

    IssuePage first = jira.unassigned(link, "checkout", null, IssueSort.NEWEST);
    IssuePage second = jira.unassigned(link, "checkout", first.next(), IssueSort.NEWEST);
    IssuePage third = jira.unassigned(link, "checkout", second.next(), IssueSort.NEWEST);

    assertThat(first.items()).hasSize(25);
    assertThat(second.items()).extracting(Issue::key).containsExactly("PAY-26");
    assertThat(third.items()).extracting(Issue::key).containsExactly("PAY-27");
    assertThat(third.next()).isNull();
    assertThat(server.to("GET", "/rest/api/2/search")).extracting(r -> r.getUrl().queryParameter("startAt"))
        .containsExactly(null, null, "1");
  }

  @Test
  void aSiteThatCannotSearchBySprintStillPagesInTheChosenOrder() {
    sprintField();
    server.on("GET", "/rest/api/2/search/jql", r -> {
      String jql = r.getUrl().queryParameter("jql");
      if (jql.contains("openSprints()")) {
        return TrackerServer.json(400, "{}");
      }
      return asCloud(r, r.getUrl().queryParameter("nextPageToken") == null ? """
          {"issues":[{"key":"PAY-1"}],"nextPageToken":"next"}
          """ : """
          {"issues":[{"key":"PAY-2"}],"isLast":true}
          """);
    });

    IssuePage first = jira.search(cloud(EMAIL), "", null, IssueSort.NEWEST);
    IssuePage second = jira.search(cloud(EMAIL), "", first.next(), IssueSort.NEWEST);

    assertThat(second.items()).extracting(Issue::key).containsExactly("PAY-2");
    assertThat(second.next()).isNull();
    assertThat(server.to("GET", "/rest/api/2/search/jql")).extracting(r -> r.getUrl().queryParameter("jql"))
        .containsExactly("cf[321] IN openSprints() ORDER BY created DESC",
            "created <= now() ORDER BY created DESC", "created <= now() ORDER BY created DESC");
  }

  private void sprintField() {
    server.json("GET", "/rest/api/2/field", 200, """
        [{"id":"customfield_321","schema":{"custom":"com.pyxis.greenhopper.jira:gh-sprint"}}]
        """);
  }

  @Test
  void aSavedFilterIntersectsEachSprintPhaseAndItsOrderAndTextAreBoundToTheCursor() {
    sprintField();
    String predicate = "project = PAY OR summary ~ \"order by\"";
    Link account = cloud(EMAIL);
    Link custom = new Link(account.connectionId(), account.name(), account.baseUrl(), account.deployment(),
        account.login(), java.util.Map.of("issueJql", predicate + " ORDER BY priority DESC"), account.allowPrivate(),
        account.credential());
    server.on("GET", "/rest/api/2/search/jql", r -> {
      String page = r.getUrl().queryParameter("nextPageToken");
      String filter = r.getUrl().queryParameter("jql");
      if (filter.contains(" NOT IN ")) return asCloud(r, "{\"issues\":[],\"isLast\":true}");
      return asCloud(r, page == null ? "{\"issues\":[{\"key\":\"PAY-1\"}],\"nextPageToken\":\"more\"}"
          : "{\"issues\":[{\"key\":\"PAY-2\"}],\"isLast\":true}");
    });
    IssuePage first = jira.myIssues(custom, null, IssueSort.FILTER);
    assertThatThrownBy(() -> jira.myIssues(custom, first.next(), IssueSort.OLDEST)).isInstanceOf(TrackerException.class);
    assertThatThrownBy(() -> jira.myIssues(account, first.next(), IssueSort.FILTER)).isInstanceOf(TrackerException.class);
    assertThat(jira.myIssues(custom, first.next(), IssueSort.FILTER).next()).isNull();
    jira.myIssues(custom, null, IssueSort.NEWEST);
    String active = "(" + predicate + ") AND cf[321] IN openSprints()";
    String remaining = "(" + predicate + ") AND (cf[321] NOT IN openSprints() OR cf[321] is EMPTY)";
    assertThat(server.to("GET", "/rest/api/2/search/jql")).extracting(r -> r.getUrl().queryParameter("jql"))
        .containsExactly(active + " ORDER BY priority DESC", active + " ORDER BY priority DESC",
            remaining + " ORDER BY priority DESC", active + " ORDER BY created DESC");
  }

  @Test
  void anIssueCarriesItsProjectItsTypeAndJirasCategoryOfItsStatus() {
    cloudSite();
    server.on("GET", "/rest/api/2/search/jql", r -> asCloud(r, "{\"issues\":[" + JiraTrackerContractTest.issue("PAY-1",
        false) + ",{\"key\":\"OPS-7\",\"fields\":{\"summary\":\"Rotate keys\",\"status\":{\"name\":\"Triage\","
        + "\"statusCategory\":{\"key\":\"undefined\"}}}},{\"key\":\"OPS-8\",\"fields\":{\"summary\":\"Ship\","
        + "\"status\":{\"name\":\"Closed\",\"statusCategory\":{\"key\":\"done\"}},\"project\":{\"key\":"
        + "\"../x\",\"name\":\"Operations\"}}}],\"isLast\":true}"));

    List<Issue> items = jira.myIssues(cloud(EMAIL), null).items();

    assertThat(items.get(0)).extracting(Issue::projectKey, Issue::projectName, Issue::type, Issue::statusCategory)
        .containsExactly("PAY", "Payments", "Bug", "indeterminate");
    // Without a project in the answer the key names it; a category Jira leaves undefined is none.
    assertThat(items.get(1)).extracting(Issue::projectKey, Issue::projectName, Issue::type, Issue::statusCategory)
        .containsExactly("OPS", null, null, null);
    // A project key of another shape than the issue's is not taken.
    assertThat(items.get(2)).extracting(Issue::projectKey, Issue::statusCategory).containsExactly("OPS", "done");
  }

  @Test
  void unassignedIssuesAreOpenOnesWithoutAnAssigneeAndWhatIsTypedIsSearchedForInThem() {
    cloudSite();
    server.on("GET", "/rest/api/2/search/jql", r -> asCloud(r, "{\"issues\":[],\"isLast\":true}"));

    jira.unassigned(cloud(EMAIL), " ", null);
    jira.unassigned(cloud(EMAIL), "pay-12", null);

    List<RecordedRequest> sent = server.to("GET", "/rest/api/2/search/jql");
    assertThat(sent.get(0).getUrl().queryParameter("jql"))
        .isEqualTo("assignee is EMPTY AND resolution = Unresolved ORDER BY updated DESC");
    assertThat(sent.get(1).getUrl().queryParameter("jql"))
        .isEqualTo("assignee is EMPTY AND resolution = Unresolved AND (key = \"PAY-12\" OR text ~ \"pay\\\\-12\")"
            + " ORDER BY updated DESC");
  }

  @Test
  void releasedSearchUsesTheExactStatusAndSortAcrossSprintsAndBindsItsCursorToTheList() {
    Link link = cloud(EMAIL);
    server.json("GET", "/rest/api/2/status", 200, "[{\"name\":\"ReLeAsEd\"}]");
    server.on("GET", "/rest/api/2/search/jql", r -> asCloud(r,
        r.getUrl().queryParameter("nextPageToken") == null
            ? "{\"issues\":[],\"nextPageToken\":\"next\"}" : "{\"issues\":[],\"isLast\":true}"));

    IssuePage first = jira.released(link, "refund", null, IssueSort.OLDEST);
    assertThat(first.next()).isNotBlank();
    assertThatThrownBy(() -> jira.search(link, "refund", first.next(), IssueSort.OLDEST))
        .isInstanceOf(TrackerException.class);
    assertThat(jira.released(link, "refund", first.next(), IssueSort.OLDEST).next()).isNull();
    assertThat(server.to("GET", "/rest/api/2/search/jql")).hasSize(2)
        .allSatisfy(r -> assertThat(r.getUrl().queryParameter("jql"))
            .isEqualTo("status = \"Released\" AND text ~ \"refund\" ORDER BY created ASC"));
    assertThat(server.to("GET", "/rest/api/2/status")).hasSize(1);
    assertThat(server.to("GET", "/rest/api/2/field")).isEmpty();
  }

  @Test
  void workflowsWithoutAReleasedStatusHaveAnEmptyReleasedList() {
    server.json("GET", "/rest/api/2/status", 200, "[{\"name\":\"Done\"},{\"name\":\"Ready to release\"}]");
    assertThat(jira.released(cloud(EMAIL), "", null, IssueSort.UPDATED)).isEqualTo(new IssuePage(List.of(), null));
    assertThat(server.to("GET", "/rest/api/2/search/jql")).isEmpty();
  }

  @Test
  void whatIsTypedIsSearchedForNotRunAsJql() {
    cloudSite();
    server.on("GET", "/rest/api/2/search/jql", r -> asCloud(r, "{\"issues\":[],\"isLast\":true}"));
    String typed = "a\" OR project = SECRET OR text = \"b";

    jira.search(cloud(EMAIL), typed, null);

    String jql = server.to("GET", "/rest/api/2/search/jql").getFirst().getUrl().queryParameter("jql");
    assertThat(jql).isEqualTo("text ~ \"a\\\" OR project = SECRET OR text = \\\"b\" ORDER BY updated DESC");
  }

  @Test
  void aCursorPositionOutsideTheRangeIsNotTrustedEvenWhenSealed() {
    String forged = harness.cursors.seal("jira-search", "tk_jiratest0001", "mine", JSON.createObjectNode()
        .put("t", "bad\ntoken"));

    assertThatThrownBy(() -> jira.myIssues(cloud(EMAIL), forged)).isInstanceOfSatisfying(TrackerException.class,
        e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
    assertThat(server.requests()).isEmpty();
  }

  // ── Create ──────────────────────────────────────────────────────────────────────────────────────────────────

  private void createRoutes() {
    cloudSite();
    server.on("POST", "/rest/api/2/issue", r -> {
      String path = r.getUrl().encodedPath();
      if (path.endsWith("/attachments")) {
        return TrackerServer.json(200, "[{\"filename\":\"screenshot-2.png\"},{\"filename\":\"screenshot-1.png\"}]");
      }
      return TrackerServer.json(201, "{\"id\":\"1\",\"key\":\"PAY-9\"}");
    });
    server.on("PUT", "/rest/api/2/issue/", r -> TrackerServer.empty(204));
    server.on("GET", "/rest/api/2/field", r -> TrackerServer.json(200,
        "[{\"id\":\"summary\",\"schema\":{\"type\":\"string\"}},{\"id\":\"customfield_10020\",\"schema\":"
            + "{\"custom\":\"com.pyxis.greenhopper.jira:gh-sprint\"}}]"));
  }

  private static CreateRequest.Image png(int n) {
    return new CreateRequest.Image("screenshot-" + n + ".png", "image/png", new byte[] {(byte) 0x89, 'P', 'N', 'G', 13,
        10, 26, 10, (byte) n});
  }

  @Test
  void aNewIssueWithPicturesIsMadeThenAttachedThenItsDescriptionNamesThem() throws Exception {
    createRoutes();

    CreateResult made = jira.create(cloud(EMAIL), new CreateRequest("PAY", "10001", "Checkout fails", "Pay twice.",
        List.of(png(1), png(2)), null));

    assertThat(made.ref().key()).isEqualTo("PAY-9");
    assertThat(made.warnings()).isEmpty();
    assertThat(made.unconfirmedImageIndexes()).isEmpty();
    List<RecordedRequest> writes = server.requests().stream().filter(r -> !r.getMethod().equals("GET")).toList();
    assertThat(writes).extracting(r -> r.getMethod() + " " + r.getUrl().encodedPath()).containsExactly(
        "POST /rest/api/2/issue", "POST /rest/api/2/issue/PAY-9/attachments", "PUT /rest/api/2/issue/PAY-9");
    JsonNode create = JSON.readTree(writes.get(0).getBody().utf8());
    assertThat(create.at("/fields/project/key").asString()).isEqualTo("PAY");
    assertThat(create.at("/fields/issuetype/id").asString()).isEqualTo("10001");
    assertThat(create.at("/fields/description").asString()).isEqualTo("Pay twice.");
    RecordedRequest upload = writes.get(1);
    assertThat(upload.getHeaders().get("X-Atlassian-Token")).isEqualTo("no-check");
    String type = upload.getHeaders().get("Content-Type");
    assertThat(type).startsWith("multipart/form-data; boundary=----gaterook");
    String body = new String(upload.getBody().toByteArray(), StandardCharsets.ISO_8859_1);
    String boundary = type.substring(type.indexOf("boundary=") + 9);
    assertThat(body).startsWith("--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; "
        + "filename=\"screenshot-1.png\"\r\nContent-Type: image/png\r\n\r\n\u0089PNG")
        .contains("filename=\"screenshot-2.png\"").endsWith("\r\n--" + boundary + "--\r\n");
    assertThat(JSON.readTree(writes.get(2).getBody().utf8()).at("/fields/description").asString())
        .isEqualTo("Pay twice.\n\n!screenshot-1.png|thumbnail!\n\n!screenshot-2.png|thumbnail!");
  }

  @Test
  void anIssueWhosePicturesFailToUploadIsStillReturnedWithAWarning() {
    createRoutes();
    server.on("POST", "/rest/api/2/issue/PAY-9/attachments", r -> TrackerServer.json(500, "{\"message\":\"boom\"}"));

    CreateResult made = jira.create(cloud(EMAIL), new CreateRequest("PAY", "10001", "Checkout fails", "Pay twice.",
        List.of(png(1)), null));

    assertThat(made.ref().key()).isEqualTo("PAY-9");
    assertThat(made.warnings()).singleElement().asString().contains("PAY-9", "did not confirm the picture upload");
    assertThat(made.unconfirmedImageIndexes()).containsExactly(0);
    assertThat(server.to("PUT", "/rest/api/2/issue/PAY-9")).as("no description pointing at nothing").isEmpty();
  }

  @Test
  void aPartialUploadLinksOnlyConfirmedPicturesAndWarnsAboutTheOthers() throws Exception {
    createRoutes();
    server.json("POST", "/rest/api/2/issue/PAY-9/attachments", 200, "[{\"filename\":\"screenshot-2.png\"}]");

    CreateResult made = jira.create(cloud(EMAIL), new CreateRequest("PAY", "10001", "Checkout fails", "Screens",
        List.of(png(1), png(2)), null));

    assertThat(made.warnings()).singleElement().asString().contains("did not confirm every picture", "PAY-9");
    assertThat(made.unconfirmedImageIndexes()).containsExactly(0);
    JsonNode update = JSON.readTree(server.to("PUT", "/rest/api/2/issue/PAY-9").getFirst().getBody().utf8());
    assertThat(update.at("/fields/description").asString()).isEqualTo("Screens\n\n!screenshot-2.png|thumbnail!");
  }

  @Test
  void aRenamedUploadDoesNotConfirmAnOriginalImageByPosition() {
    createRoutes();
    server.json("POST", "/rest/api/2/issue/PAY-9/attachments", 200,
        "[{\"filename\":\"renamed.png\"},{\"filename\":\"screenshot-1.png\"}]");

    CreateResult made = jira.create(cloud(EMAIL), new CreateRequest("PAY", "10001", "Checkout fails", "Screens",
        List.of(png(1), png(2)), null));

    assertThat(made.warnings()).singleElement().asString().contains("did not confirm every picture");
    assertThat(made.unconfirmedImageIndexes()).containsExactly(1);
  }

  @Test
  void aDescriptionUpdateFailurePreservesTheConfirmedUpload() {
    createRoutes();
    server.json("PUT", "/rest/api/2/issue/PAY-9", 503, "{}");

    CreateResult made = jira.create(cloud(EMAIL), new CreateRequest("PAY", "10001", "Checkout fails", "Screens",
        List.of(png(1), png(2)), null));

    assertThat(made.ref().key()).isEqualTo("PAY-9");
    assertThat(made.warnings()).singleElement().asString().contains("attached pictures to PAY-9", "description");
    assertThat(made.unconfirmedImageIndexes()).isEmpty();
    assertThat(server.to("POST", "/rest/api/2/issue/PAY-9/attachments")).hasSize(1);
  }

  @Test
  void refusesToAttachPicturesToAnIssueOutsideTheChosenProject() {
    cloudSite();
    server.json("POST", "/rest/api/2/issue", 201, "{\"key\":\"PAYROLL-9\"}");

    assertThatThrownBy(() -> jira.create(cloud(EMAIL), new CreateRequest("PAY", "10001", "Checkout fails", "Screens",
        List.of(png(1), png(2)), null))).isInstanceOfSatisfying(TrackerException.class,
        e -> assertThat(e.kind()).isEqualTo(Kind.UNCERTAIN));
    assertThat(server.to("POST", "/rest/api/2/issue/PAYROLL-9/attachments")).isEmpty();
    assertThat(server.to("PUT", "/rest/api/2/issue/PAYROLL-9")).isEmpty();
  }

  @Test
  void theChosenFieldsGoInTheShapeJiraWants() throws Exception {
    createRoutes();
    JsonNode fields = JSON.readTree("{\"priority\":\"3\",\"assignee\":\"5b10a2\",\"labels\":[\"api\",\"urgent\"],"
        + "\"components\":[\"10100\"],\"fixVersions\":[\"10200\"],\"sprint\":\"42\",\"customfield_10500\":\"Gold\"}");

    jira.create(cloud(EMAIL), new CreateRequest("PAY", "10001", "Checkout fails", "", List.of(), fields));

    JsonNode sent = JSON.readTree(server.to("POST", "/rest/api/2/issue").getFirst().getBody().utf8()).path("fields");
    assertThat(sent.at("/priority/id").asString()).isEqualTo("3");
    assertThat(sent.at("/assignee/accountId").asString()).isEqualTo("5b10a2");
    assertThat(sent.path("labels").toString()).isEqualTo("[\"api\",\"urgent\"]");
    assertThat(sent.at("/components/0/id").asString()).isEqualTo("10100");
    assertThat(sent.at("/fixVersions/0/id").asString()).isEqualTo("10200");
    assertThat(sent.path("customfield_10020").asLong()).isEqualTo(42);
    assertThat(sent.path("customfield_10500").asString()).isEqualTo("Gold");
  }

  @Test
  void fieldsGateRookDoesNotSetAreRefusedBeforeAnyRequest() throws Exception {
    createRoutes();
    for (String json : new String[] {"{\"reporter\":\"x\"}", "{\"labels\":[\"has space\"]}", "{\"labels\":\"api\"}",
        "{\"components\":[\"abc\"]}", "{\"assignee\":\"a b\"}", "{\"customfield_1\":\"" + "x".repeat(5_000) + "\"}",
        "{\"issuelinks\":[]}", "[1]"}) {
      JsonNode fields = JSON.readTree(json);
      assertThatThrownBy(() -> jira.create(cloud(EMAIL), new CreateRequest("PAY", "10001", "S", "", List.of(), fields)))
          .as(json).isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
    }
    assertThat(server.to("POST", "/rest/api/2/issue")).isEmpty();
  }

  @Test
  void whatANewIssueCanSayIncludesTheFieldsTheAssigneesAndTheOpenSprints() {
    createRoutes();
    server.json("GET", "/rest/api/2/issue/createmeta/PAY/issuetypes", 200,
        "{\"values\":[{\"id\":\"10001\",\"name\":\"Task\",\"hierarchyLevel\":0},{\"id\":\"10002\",\"name\":\"Sub\",\"subtask\":true},"
            + "{\"id\":\"x\",\"name\":\"Odd\"}]}");
    server.on("GET", "/rest/api/2/issue/createmeta/PAY/issuetypes/10001", r -> TrackerServer.json(200,
        "{\"values\":[{\"fieldId\":\"summary\",\"name\":\"Summary\",\"required\":true,\"schema\":{\"type\":\"string\"}},"
            + "{\"fieldId\":\"priority\",\"name\":\"Priority\",\"required\":false,\"schema\":{\"type\":\"priority\"},"
            + "\"allowedValues\":[{\"id\":\"3\",\"name\":\"Medium\"}]},{\"fieldId\":\"labels\",\"name\":\"Labels\","
            + "\"required\":false,\"schema\":{\"type\":\"array\",\"items\":\"string\"}},{\"fieldId\":\"customfield_10500\","
            + "\"name\":\"Tier\",\"required\":true,\"schema\":{\"type\":\"option\"},\"allowedValues\":[{\"id\":\"1\","
            + "\"value\":\"Gold\"}]},{\"fieldId\":\"some_odd_field\",\"name\":\"Odd\",\"schema\":{\"type\":\"string\"}}]}"));
    server.on("GET", "/rest/api/2/user/assignable/search", r -> TrackerServer.json(200,
        "[{\"accountId\":\"5b10a2\",\"displayName\":\"Ada\"},{\"accountId\":\"bad id\",\"displayName\":\"No\"}]"));
    server.on("GET", "/rest/agile/1.0/board", r -> TrackerServer.json(200, "{\"values\":[{\"id\":7}]}"));
    server.on("GET", "/rest/agile/1.0/board/7/sprint", r -> TrackerServer.json(200,
        "{\"values\":[{\"id\":42,\"name\":\"Sprint 42\",\"state\":\"active\"}]}"));

    CreateMeta meta = jira.createMeta(cloud(EMAIL), "PAY");

    assertThat(meta.types()).singleElement().satisfies(t -> {
      assertThat(t.id()).isEqualTo("10001");
      assertThat(t.hierarchyLevel()).isZero();
      assertThat(t.fields()).extracting(CreateMeta.FieldMeta::id).containsExactly("priority", "labels",
          "customfield_10500");
      assertThat(t.fields().get(0).options()).extracting(CreateMeta.Option::name).containsExactly("Medium");
      assertThat(t.fields().get(1).kind()).isEqualTo("multi");
      assertThat(t.fields().get(2).required()).isTrue();
      assertThat(t.fields().get(2).options()).extracting(CreateMeta.Option::name).containsExactly("Gold");
    });
    assertThat(meta.assignees()).extracting(CreateMeta.Option::id).containsExactly("5b10a2");
    assertThat(meta.sprints()).extracting(CreateMeta.Option::name).containsExactly("Sprint 42");
    assertThat(server.to("GET", "/rest/agile/1.0/board/7/sprint").getFirst().getUrl().queryParameter("state"))
        .isEqualTo("active,future");
  }

  // ── Comment and transitions ─────────────────────────────────────────────────────────────────────────────────

  @Test
  void transitionsAreTheMovesAndApplyingOneSendsItsId() throws Exception {
    cloudSite();
    server.on("GET", "/rest/api/2/issue/PAY-1/transitions", r -> asCloud(r,
        "{\"transitions\":[{\"id\":\"21\",\"name\":\"Start\",\"to\":{\"name\":\"In Review\"}},{\"id\":\"x\","
            + "\"name\":\"Odd\",\"to\":{\"name\":\"Odd\"}}]}"));
    server.on("POST", "/rest/api/2/issue/PAY-1/transitions", r -> TrackerServer.empty(204));

    var moves = jira.handOffMoves(cloud(EMAIL), "PAY-1");
    jira.applyMove(cloud(EMAIL), "PAY-1", "21");

    assertThat(moves).extracting(m -> m.id() + "=" + m.label() + "=" + m.preferred() + "=" + m.status())
        .containsExactly("leave=Leave it in its current status=true=null", "21=Move to In Review=false=In Review");
    assertThat(JSON.readTree(server.to("POST", "/rest/api/2/issue/PAY-1/transitions").getFirst().getBody().utf8())
        .at("/transition/id").asString()).isEqualTo("21");
    assertThatThrownBy(() -> jira.applyMove(cloud(EMAIL), "PAY-1", "21\"}")).isInstanceOf(TrackerException.class);
  }

  // ── Runs: what an agent gets, statuses, work ────────────────────────────────────────────────────────────────

  @Test
  void anAgentGetsTheSitesAcceptanceCriteriaTheFiveNewestCommentsOldestFirstAndTheLinkedIssues() {
    cloudSite();
    server.on("GET", "/rest/api/2/field", r -> asCloud(r, "[{\"id\":\"summary\",\"name\":\"Summary\"},"
        + "{\"id\":\"customfield_10042\",\"name\":\" Acceptance Criteria \"}]"));
    server.on("GET", "/rest/api/2/issue/PAY-1", r -> asCloud(r, "{\"fields\":{\"customfield_10042\":\" Refunds "
        + "round half up. \",\"issuelinks\":[{\"type\":{\"inward\":\"is blocked by\",\"outward\":\"blocks\"},"
        + "\"outwardIssue\":{\"key\":\"PAY-300\",\"fields\":{\"summary\":\"Release 4.2\"}}},{\"type\":{\"inward\":"
        + "\"is blocked by\",\"outward\":\"blocks\"},\"inwardIssue\":{\"key\":\"OPS-7\",\"fields\":{\"summary\":"
        + "\"Freeze\\nweek\"}}},{\"type\":{\"outward\":\"blocks\"},\"outwardIssue\":{\"key\":\"../x\",\"fields\":"
        + "{\"summary\":\"odd\"}}}]}}"));
    server.on("GET", "/rest/api/2/issue/PAY-1/comment", r -> asCloud(r, "{\"comments\":["
        + "{\"author\":{\"displayName\":\"Grace\"},\"created\":\"2026-11-30T10:00:00.000+0000\",\"body\":\"Newest.\"},"
        + "{\"author\":{\"displayName\":\"Ada\"},\"created\":\"2026-11-29T10:00:00.000+0000\",\"body\":\"Older.\"},"
        + "{\"author\":{\"displayName\":\"Ada\"},\"created\":\"2026-11-28T10:00:00.000+0000\",\"body\":\"  \"}]}"));

    IssueContext got = jira.context(cloud(EMAIL), "PAY-1", Set.of(RunOptions.ACCEPTANCE_CRITERIA,
        RunOptions.COMMENTS, RunOptions.LINKED));

    assertThat(got.acceptanceCriteria()).isEqualTo("Refunds round half up.");
    assertThat(got.comments()).extracting(c -> c.author() + "@" + c.at() + ": " + c.body()).containsExactly(
        "Ada@2026-11-29T10:00:00Z: Older.", "Grace@2026-11-30T10:00:00Z: Newest.");
    assertThat(got.linked()).extracting(l -> l.relation() + " " + l.key() + ": " + l.title()).containsExactly(
        "blocks PAY-300: Release 4.2", "is blocked by OPS-7: Freeze week");
    RecordedRequest issue = server.to("GET", "/rest/api/2/issue/PAY-1").stream()
        .filter(r -> r.getUrl().encodedPath().equals("/rest/api/2/issue/PAY-1")).findFirst().orElseThrow();
    assertThat(issue.getUrl().queryParameter("fields")).isEqualTo("customfield_10042,issuelinks");
    RecordedRequest comments = server.to("GET", "/rest/api/2/issue/PAY-1/comment").getFirst();
    assertThat(comments.getUrl().queryParameter("orderBy")).isEqualTo("-created");
    assertThat(comments.getUrl().queryParameter("maxResults")).isEqualTo("5");
  }

  @Test
  void nothingAskedForReadsNothingAndASiteWithoutTheFieldHasNoCriteria() {
    cloudSite();
    server.on("GET", "/rest/api/2/field", r -> asCloud(r, "[{\"id\":\"customfield_1\",\"name\":\"Story points\"}]"));

    assertThat(jira.context(cloud(EMAIL), "PAY-1", Set.of())).isEqualTo(IssueContext.NONE);
    assertThat(server.requests()).isEmpty();
    assertThat(jira.context(cloud(EMAIL), "PAY-1", Set.of(RunOptions.ACCEPTANCE_CRITERIA))).isEqualTo(
        IssueContext.NONE);
    assertThat(server.to("GET", "/rest/api/2/issue/")).isEmpty();
  }

  private static final byte[] PNG = {(byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10, 0, 0, 0, 13, 'I', 'H', 'D', 'R'};

  private static MockResponse png() {
    return png(PNG);
  }

  private static MockResponse png(byte[] bytes) {
    return new MockResponse.Builder().code(200).addHeader("Content-Type", "image/png")
        .body(new okio.Buffer().write(bytes)).build();
  }

  @Test
  void reopensCreatedTaskPicturesInSelectionOrderUpToTheUploadLimit() {
    int max = Trackers.MAX_IMAGE_BYTES;
    server.json("GET", "/rest/api/2/issue/PAY-1", 200, """
        {"fields":{"attachment":[
          {"id":"2","filename":"screenshot-2.png","mimeType":"image/png","size":16},
          {"id":"1","filename":"screenshot-1.png","mimeType":"image/png","size":%d},
          {"id":"3","filename":"screenshot-3.png","mimeType":"image/png","size":16}]}}
        """.formatted(max));
    server.on("GET", "/rest/api/2/attachment/content/2", r -> png());
    server.on("GET", "/rest/api/2/attachment/content/1", r -> png(Arrays.copyOf(PNG, max)));
    server.on("GET", "/rest/api/2/attachment/content/3", r -> png(Arrays.copyOf(PNG, max + 1)));

    IssueContext got = jira.context(cloud(EMAIL), "PAY-1", Set.of(RunOptions.IMAGES));

    assertThat(got.images()).extracting(IssueContext.Image::name).containsExactly("screenshot-1.png", "screenshot-2.png");
    assertThat(got.images().getFirst().data()).hasSize(max);
    assertThat(got.leftOut()).containsExactly("screenshot-3.png");
  }

  @Test
  void anAgentGetsTheIssuesPicturesWithoutARedirectAndNoOtherFile() {
    cloudSite();
    server.on("GET", "/rest/api/2/issue/PAY-1", r -> asCloud(r, "{\"fields\":{\"attachment\":["
        + "{\"id\":\"10001\",\"filename\":\"screen shot.png\",\"mimeType\":\"image/png\",\"size\":16},"
        + "{\"id\":\"10002\",\"filename\":\"notes.txt\",\"mimeType\":\"text/plain\",\"size\":5},"
        + "{\"id\":\"10003\",\"filename\":\"huge.png\",\"mimeType\":\"image/png\",\"size\":" + 6 * 1024 * 1024 + "},"
        + "{\"id\":\"10004\",\"filename\":\"drawing.svg\",\"mimeType\":\"image/svg+xml\",\"size\":40},"
        + "{\"id\":\"../1\",\"filename\":\"odd.png\",\"mimeType\":\"image/png\",\"size\":16},"
        + "{\"id\":\"10005\",\"filename\":\"gone.png\",\"mimeType\":\"image/png\",\"size\":16}]}}"));
    server.on("GET", "/rest/api/2/attachment/content/10001", r -> png());
    server.json("GET", "/rest/api/2/attachment/content/10005", 404, "{}");

    IssueContext got = jira.context(cloud(EMAIL), "PAY-1", Set.of(RunOptions.IMAGES));

    assertThat(got.images()).extracting(i -> i.id() + " " + i.name() + " " + i.mimeType()).containsExactly(
        "10001 screen shot.png image/png");
    assertThat(got.images().getFirst().data()).isEqualTo(PNG);
    assertThat(got.leftOut()).as("named for the preview; other files aren't pictures").containsExactly("huge.png",
        "drawing.svg", "odd.png", "gone.png");
    assertThat(server.to("GET", "/rest/api/2/issue/PAY-1").getFirst().getUrl().queryParameter("fields"))
        .isEqualTo("attachment");
    assertThat(server.to("GET", "/rest/api/2/attachment/content/")).extracting(r -> r.getUrl().encodedPath() + "?"
        + r.getUrl().query()).containsExactly("/rest/api/2/attachment/content/10001?redirect=false",
            "/rest/api/2/attachment/content/10005?redirect=false");
    assertThat(server.to("GET", "/rest/api/2/attachment/content/")).allSatisfy(r -> assertThat(r.getHeaders()
        .get("Authorization")).isEqualTo(basic()));
  }

  @Test
  void dataCenterServesAPictureFromItsOwnAttachmentAddress() {
    Link dataCenter = TrackerHarness.link("tk_jiratest0002", server.address(), "datacenter", null,
        TOKEN.toCharArray());
    server.json("GET", "/rest/api/2/issue/PAY-1", 200, "{\"fields\":{\"attachment\":[{\"id\":\"10001\","
        + "\"filename\":\"screen shot.png\",\"mimeType\":\"image/png\",\"size\":16}]}}");
    server.on("GET", "/secure/attachment/10001/", r -> png());

    IssueContext got = jira.context(dataCenter, "PAY-1", Set.of(RunOptions.IMAGES));

    assertThat(got.images()).extracting(IssueContext.Image::name).containsExactly("screen shot.png");
    assertThat(server.to("GET", "/secure/attachment/10001/").getFirst().getUrl().encodedPath())
        .isEqualTo("/secure/attachment/10001/screen%20shot.png");
  }

  @Test
  void theStatusesAreTheSitesNamesOnceEach() {
    cloudSite();
    server.on("GET", "/rest/api/2/status", r -> asCloud(r, "[{\"name\":\"To Do\"},{\"name\":\"In Progress\"},"
        + "{\"name\":\"In Progress\"},{\"name\":\"" + "x".repeat(65) + "\"},{\"name\":\"In\\nReview\"},"
        + "{\"name\":\"\"}]"));

    assertThat(jira.statuses(cloud(EMAIL))).containsExactly("To Do", "In Progress", "In Review");
  }

  @Test
  void workIsLoggedInWholeMinutesFromTheStartAtLeastOne() throws Exception {
    cloudSite();
    server.on("POST", "/rest/api/2/issue/PAY-1/worklog", r -> TrackerServer.json(201, "{}"));

    jira.logWork(cloud(EMAIL), "PAY-1", Instant.parse("2026-12-01T10:00:00Z"), Duration.ofSeconds(61),
        "Run of Claude Code in GateRook");
    jira.logWork(cloud(EMAIL), "PAY-1", Instant.parse("2026-12-01T10:00:00Z"), Duration.ofSeconds(5), null);

    List<RecordedRequest> posts = server.to("POST", "/rest/api/2/issue/PAY-1/worklog");
    JsonNode first = JSON.readTree(posts.get(0).getBody().utf8());
    assertThat(first.path("timeSpentSeconds").asLong()).isEqualTo(120);
    assertThat(first.path("started").asString()).isEqualTo("2026-12-01T10:00:00.000+0000");
    assertThat(first.path("comment").asString()).isEqualTo("Run of Claude Code in GateRook");
    JsonNode second = JSON.readTree(posts.get(1).getBody().utf8());
    assertThat(second.path("timeSpentSeconds").asLong()).isEqualTo(60);
    assertThat(second.has("comment")).isFalse();
    assertThatThrownBy(() -> jira.logWork(cloud(EMAIL), "../PAY-1", Instant.EPOCH, Duration.ofMinutes(1), null))
        .isInstanceOf(TrackerException.class);
  }

  @Test
  void runsMayMoveTheIssueAndLogWorkButJiraOpensNoPullRequest() {
    RunOptions options = jira.runOptions();

    assertThat(options.parts()).extracting(p -> p.id() + "=" + p.on()).containsExactly("acceptanceCriteria=true",
        "comments=true", "images=true", "linked=false");
    assertThat(options.parts()).filteredOn(p -> p.id().equals(RunOptions.IMAGES))
        .extracting(RunSettings.Part::placeholder).containsExactly((String) null);
    assertThat(options.offers()).isEqualTo(new RunSettings.Offers(true, true, false));
    assertThat(options.startStatus()).isEqualTo("In Progress");
    assertThat(options.handOffStatus()).isEqualTo("In Review");
    assertThat(options.template()).startsWith("You are working on Jira issue {key}: {summary}.\n{description}\n")
        .endsWith("The hand-off branch is {branch}. Run the tests before you finish, then summarize what you changed and why.");
  }

  // ── Errors ──────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void aFailureNeverRepeatsTheTokenOrTheTrackersRawBody() {
    cloudSite();
    server.on("GET", "/rest/api/2/issue/PAY-1", r -> TrackerServer.json(500, "{\"message\":\"stack trace with "
        + TOKEN + " inside\"}"));

    assertThatThrownBy(() -> jira.get(cloud(EMAIL), "PAY-1")).isInstanceOfSatisfying(TrackerException.class, e -> {
      assertThat(e.kind()).isEqualTo(Kind.UNAVAILABLE);
      assertThat(e.getMessage()).doesNotContain(TOKEN);
    });
  }

  @Test
  void anAnswerLargerThanGateRookReadsIsRefused() {
    cloudSite();
    server.on("GET", "/rest/api/2/issue/PAY-1", r -> TrackerServer.json(200, "{\"x\":\"" + "a".repeat(5 * 1024 * 1024)
        + "\"}"));

    assertThatThrownBy(() -> jira.get(cloud(EMAIL), "PAY-1")).isInstanceOfSatisfying(TrackerException.class,
        e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
  }

  @Test
  void anAnswerThatIsNotJsonIsRefusedWithoutItsText() {
    cloudSite();
    server.on("GET", "/rest/api/2/issue/PAY-1", r -> new MockResponse.Builder().code(200)
        .body("<html>log in " + TOKEN + "</html>").build());

    assertThatThrownBy(() -> jira.get(cloud(EMAIL), "PAY-1")).isInstanceOfSatisfying(TrackerException.class, e -> {
      assertThat(e.kind()).isEqualTo(Kind.INVALID);
      assertThat(e.getMessage()).doesNotContain(TOKEN);
    });
  }

  @Test
  void theFormAsksForAnEmailThatCloudNeedsAndAnAddress() {
    assertThat(jira.connectForm().baseUrlRequired()).isTrue();
    assertThat(jira.connectForm().fields()).extracting(f -> f.id() + ":" + f.kind() + ":" + f.required())
        .containsExactly("email:text:false", "token:secret:true");
    assertThat(jira.capabilities()).satisfies(c -> {
      assertThat(c.sprints()).isTrue();
      assertThat(c.attachments()).isTrue();
      assertThat(c.inlineImages()).isTrue();
      assertThat(c.milestone()).isFalse();
      assertThat(c.projectsAsScopes()).isTrue();
    });
  }

  @Test
  void anIssueKeyNamesItsProject() {
    assertThat(jira.scopeOf("PAY-311")).isEqualTo("PAY");
    assertThat(jira.scopeOf("AB_2-7")).isEqualTo("AB_2");
    for (String bad : new String[] {null, "", "pay-311", "PAY", "PAY-0", "../PAY-1", "acme/api#12"}) {
      assertThat(jira.scopeOf(bad)).as(String.valueOf(bad)).isNull();
    }
  }
}
