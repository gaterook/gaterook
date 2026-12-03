package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.TrackerHarness;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.development.internal.tracker.jira.JiraTracker;
import java.util.List;
import java.util.function.Supplier;
import mockwebserver3.MockResponse;
import mockwebserver3.RecordedRequest;

/** Jira Data Center (a personal access token as Bearer) through the contract. */
public class JiraTrackerContractTest extends TrackerProviderContract {

  @Override
  protected IssueTracker tracker(TrackerHarness h) {
    return new JiraTracker(h.http, h.cursors, JSON);
  }

  @Override
  protected Link link(String connectionId, char[] token) {
    return TrackerHarness.link(connectionId, server.address(), "datacenter", null, token);
  }

  @Override
  protected List<String> firstPage() {
    return List.of("PAY-1", "PAY-2");
  }

  @Override
  protected List<String> secondPage() {
    return List.of("PAY-3");
  }

  @Override
  protected String goodKey() {
    return "PAY-1";
  }

  @Override
  protected String scope() {
    return "PAY";
  }

  @Override
  protected String searchText() {
    return "checkout";
  }

  @Override
  protected List<String> badKeys() {
    return List.of("", "pay-1", "PAY-0", "PAY-1/../../x", "PAY-1?expand=names", "../PAY-1", "PAY 1", "PAY-1\n",
        "%50AY-1", "P-1", "PAY-" + "9".repeat(11), "PAY-1#x");
  }

  /** A Data Center site: the page by {@code startAt}, the token as Bearer, every route but serverInfo guarded. */
  @Override
  protected void script(TrackerServer s) {
    s.json("GET", "/rest/api/2/serverInfo", 200, "{\"deploymentType\":\"Server\",\"version\":\"9.12.1\"}");
    s.on("GET", "/rest/api/2/myself", r -> guarded(r, () -> TrackerServer.json(200,
        "{\"key\":\"JIRAUSER10000\",\"name\":\"ada\",\"displayName\":\"Ada Lovelace\"}")));
    s.on("GET", "/rest/api/2/search", r -> guarded(r, () -> {
      String start = r.getUrl().queryParameter("startAt");
      if (String.valueOf(r.getUrl().queryParameter("jql")).startsWith("assignee is EMPTY")) {
        return TrackerServer.json(200, "{\"startAt\":0,\"total\":1,\"issues\":[" + unassigned("PAY-4") + "]}");
      }
      return TrackerServer.json(200, "2".equals(start)
          ? "{\"startAt\":2,\"total\":3,\"issues\":[" + issue("PAY-3", false) + "]}"
          : "{\"startAt\":0,\"total\":3,\"issues\":[" + issue("PAY-1", false) + "," + issue("PAY-2", false) + "]}");
    }));
    s.on("GET", "/rest/api/2/issue/PAY-", r -> guarded(r, () -> {
      String path = r.getUrl().encodedPath();
      if (path.endsWith("/transitions")) {
        return TrackerServer.json(200, "{\"transitions\":[{\"id\":\"21\",\"name\":\"Done\",\"to\":{\"name\":\"Done\"}}]}");
      }
      return TrackerServer.json(200, issue(path.substring("/rest/api/2/issue/".length()), true));
    }));
    s.on("POST", "/rest/api/2/issue/PAY-", r -> guarded(r, () -> TrackerServer.json(201, "{}")));
    s.on("POST", "/rest/api/2/issue", r -> r.getUrl().encodedPath().equals("/rest/api/2/issue")
        ? guarded(r, () -> TrackerServer.json(201, "{\"id\":\"1\",\"key\":\"PAY-9\"}")) : TrackerServer.empty(404));
    s.on("GET", "/rest/api/2/project", r -> guarded(r, () -> TrackerServer.json(200,
        "[{\"key\":\"PAY\",\"name\":\"Payments\"}]")));
    s.on("GET", "/rest/api/2/issue/createmeta/PAY/issuetypes", r -> guarded(r, () -> TrackerServer.json(200,
        "{\"values\":[{\"id\":\"10001\",\"name\":\"Task\"}]}")));
    s.on("GET", "/rest/api/2/issue/createmeta/PAY/issuetypes/10001", r -> guarded(r, () -> TrackerServer.json(200,
        "{\"values\":[{\"fieldId\":\"priority\",\"name\":\"Priority\",\"required\":false,\"schema\":{\"type\":"
            + "\"priority\"},\"allowedValues\":[{\"id\":\"3\",\"name\":\"Medium\"}]}]}")));
    s.on("GET", "/rest/api/2/user/assignable/search", r -> guarded(r, () -> TrackerServer.json(200,
        "[{\"name\":\"ada\",\"displayName\":\"Ada Lovelace\"}]")));
    s.on("GET", "/rest/api/2/field", r -> guarded(r, () -> TrackerServer.json(200, "[]")));
  }

  static MockResponse guarded(RecordedRequest r, Supplier<MockResponse> ok) {
    return ("Bearer " + TOKEN).equals(r.getHeaders().get("Authorization")) ? ok.get()
        : TrackerServer.json(401, "{\"errorMessages\":[\"You are not authenticated.\"]}");
  }

  public static String issue(String key, boolean withDescription) {
    return "{\"key\":\"" + key + "\",\"fields\":{\"summary\":\"Checkout fails for " + key + "\","
        + "\"status\":{\"name\":\"In Progress\",\"statusCategory\":{\"key\":\"indeterminate\",\"name\":"
        + "\"In Progress\"}},\"priority\":{\"name\":\"High\"},\"project\":{\"key\":\"PAY\",\"name\":"
        + "\"Payments\"},\"issuetype\":{\"name\":\"Bug\"},"
        + "\"assignee\":{\"displayName\":\"Ada Lovelace\"},\"updated\":\"2026-12-02T10:15:30.000+0100\""
        + (withDescription ? ",\"description\":\"h2. Steps\\nPay twice.\"" : "") + "}}";
  }

  /** An open issue nobody is assigned to: Jira leaves the assignee out. */
  public static String unassigned(String key) {
    return issue(key, false).replace("\"assignee\":{\"displayName\":\"Ada Lovelace\"},", "")
        .replace("\"key\":\"indeterminate\",\"name\":\"In Progress\"", "\"key\":\"new\",\"name\":\"To Do\"");
  }
}
