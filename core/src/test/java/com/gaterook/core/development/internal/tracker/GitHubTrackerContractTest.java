package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.TrackerHarness;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.development.internal.tracker.github.GitHubTracker;
import com.gaterook.core.development.internal.tracker.github.GitHubIssueWorkflow;
import java.util.List;
import java.util.function.Supplier;
import mockwebserver3.MockResponse;
import mockwebserver3.RecordedRequest;

/** GitHub (a fine-grained token as Bearer, an Enterprise Server's {@code /api/v3} base) through the contract. */
class GitHubTrackerContractTest extends TrackerProviderContract {

  @Override
  protected IssueTracker tracker(TrackerHarness h) {
    return new GitHubTracker(h.http, h.cursors, JSON, org.mockito.Mockito.mock(GitHubIssueWorkflow.class));
  }

  @Override
  protected Link link(String connectionId, char[] token) {
    return TrackerHarness.link(connectionId, server.address() + "/api/v3", "server", null, token);
  }

  @Override
  protected List<String> firstPage() {
    return List.of("acme/api#1", "acme/api#2");
  }

  @Override
  protected List<String> secondPage() {
    return List.of("acme/api#4");
  }

  @Override
  protected String goodKey() {
    return "acme/api#1";
  }

  @Override
  protected String scope() {
    return "acme/api";
  }

  @Override
  protected String searchText() {
    return "checkout";
  }

  @Override
  protected List<String> badKeys() {
    return List.of("", "acme/api", "acme/api#0", "acme/api#1/../../x", "acme/api#1?x=1", "../api#1", "acme/../#1",
        "acme/..#1", "acme/.#1", "acme /api#1", "acme/api#1\n", "-acme/api#1", "acme/api#" + "9".repeat(11),
        "https://evil.example/acme/api#1", "acme%2Fapi#1");
  }

  @Override
  protected void script(TrackerServer s) {
    String api = s.address() + "/api/v3";
    s.on("GET", "/api/v3/user", r -> guarded(r, () -> {
      return r.getUrl().encodedPath().equals("/api/v3/user")
          ? TrackerServer.json(200, "{\"login\":\"ada\",\"id\":1,\"name\":\"Ada Lovelace\"}")
          : TrackerServer.json(200, "[{\"full_name\":\"acme/api\"}]");
    }));
    s.on("GET", "/api/v3/issues", r -> guarded(r, () -> {
      if ("2".equals(r.getUrl().queryParameter("page"))) {
        return TrackerServer.json(200, "[" + issue(api, 4, false) + "]");
      }
      // Pull requests are issues to this API: #3 must not be listed.
      return new MockResponse.Builder().code(200).addHeader("Content-Type", "application/json")
          .addHeader("Link", "<" + api + "/issues?filter=assigned&state=open&per_page=30&page=2>; rel=\"next\", <"
              + api + "/issues?page=9>; rel=\"last\"")
          .body("[" + issue(api, 1, false) + "," + issue(api, 2, false) + "," + pullRequest(api, 3) + "]").build();
    }));
    s.on("GET", "/api/v3/search/issues", r -> guarded(r, () -> TrackerServer.json(200,
        "{\"total_count\":1,\"items\":[" + (String.valueOf(r.getUrl().queryParameter("q")).contains("no:assignee")
            ? issue(api, 6, false).replace("\"assignee\":{\"login\":\"ada\"}", "\"assignee\":null")
            : issue(api, 5, false)) + "]}")));
    s.on("GET", "/api/v3/repos/acme/api/issues/", r -> guarded(r, () -> {
      String path = r.getUrl().encodedPath();
      return TrackerServer.json(200, issue(api, Integer.parseInt(path.substring(path.lastIndexOf('/') + 1)), true));
    }));
    s.on("POST", "/api/v3/repos/acme/api/issues", r -> guarded(r, () -> {
      String path = r.getUrl().encodedPath();
      if (path.endsWith("/comments") || path.endsWith("/labels")) {
        return TrackerServer.json(201, "{}");
      }
      return TrackerServer.json(201, issue(api, 9, true));
    }));
    s.on("PATCH", "/api/v3/repos/acme/api/issues/", r -> guarded(r, () -> TrackerServer.json(200, "{}")));
    s.on("GET", "/api/v3/repos/acme/api/labels", r -> guarded(r, () -> TrackerServer.json(200,
        "[{\"name\":\"bug\"},{\"name\":\"in-review\"}]")));
    s.on("GET", "/api/v3/repos/acme/api/milestones", r -> guarded(r, () -> TrackerServer.json(200,
        "[{\"number\":3,\"title\":\"2.1\"}]")));
    s.on("GET", "/api/v3/repos/acme/api/assignees", r -> guarded(r, () -> TrackerServer.json(200,
        "[{\"login\":\"ada\"}]")));
  }

  static MockResponse guarded(RecordedRequest r, Supplier<MockResponse> ok) {
    return ("Bearer " + TOKEN).equals(r.getHeaders().get("Authorization"))
        && "application/vnd.github+json".equals(r.getHeaders().get("Accept"))
        && "2022-11-28".equals(r.getHeaders().get("X-GitHub-Api-Version")) ? ok.get()
        : TrackerServer.json(401, "{\"message\":\"Bad credentials\"}");
  }

  static String issue(String api, int number, boolean withBody) {
    return "{\"number\":" + number + ",\"title\":\"Checkout fails " + number + "\",\"state\":\"open\","
        + "\"html_url\":\"https://github.example/acme/api/issues/" + number + "\",\"repository_url\":\"" + api
        + "/repos/acme/api\",\"updated_at\":\"2026-12-02T09:15:30Z\",\"assignee\":{\"login\":\"ada\"},"
        + "\"labels\":[],\"assignees\":[]" + (withBody ? ",\"body\":\"Pay twice.\"" : "") + "}";
  }

  static String pullRequest(String api, int number) {
    return issue(api, number, false).replaceFirst("\\{", "{\"pull_request\":{\"url\":\"x\"},");
  }
}
