package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.Capabilities;
import com.gaterook.core.development.ConnectForm;
import com.gaterook.core.development.CreateMeta;
import com.gaterook.core.development.CreateRequest;
import com.gaterook.core.development.CreateResult;
import com.gaterook.core.development.HandOffMove;
import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.IssueSort;
import com.gaterook.core.development.IssueRef;
import com.gaterook.core.development.TrackerHarness;
import com.gaterook.core.development.TrackerScope;
import com.gaterook.core.development.internal.tracker.TrackerException.Kind;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * A third tracker in test code, in memory, with no network and no run, session or hand-off code of its own: the proof
 * that adding a tracker takes one class implementing {@link IssueTracker}, and that it passes the same contract.
 */
public final class FakeTracker implements IssueTracker {

  public static final String TOKEN = "tok-3f9c1a77e0b54d2c9a61";
  private static final Pattern KEY = Pattern.compile("FAKE-[1-9][0-9]{0,5}");

  private final TrackerCursors cursors;
  private final Map<String, String> comments = new ConcurrentHashMap<>();

  public FakeTracker(TrackerCursors cursors) {
    this.cursors = cursors;
  }

  @Override
  public String kind() {
    return "fake";
  }

  @Override
  public String label() {
    return "Fake";
  }

  @Override
  public Capabilities capabilities() {
    return new Capabilities(false, false, false, true, false, false, false, false, false, false, true, false);
  }

  @Override
  public ConnectForm connectForm() {
    return new ConnectForm("", false, List.of(new ConnectForm.Field("token", "Token", "secret", "", true)));
  }

  @Override
  public String baseUrl(String typed, boolean loopbackAllowed) {
    return "https://fake.example";
  }

  private static void signedIn(Link link) {
    try (Credential.Held held = link.credential().open()) {
      if (!TOKEN.equals(new String(held.chars()))) {
        throw new TrackerException(Kind.REJECTED, "The fake ticket system did not accept the token.");
      }
    }
  }

  @Override
  public Identity connect(Link link) {
    signedIn(link);
    return new Identity("fake-user", "Fake User", "local");
  }

  @Override
  public IssuePage myIssues(Link link, String cursor, IssueSort sort) {
    signedIn(link);
    int from = 0;
    if (cursor != null) {
      from = cursors.open("fake-mine", link.connectionId(), "mine", cursor).path("n").asInt(0);
    }
    List<Issue> items = new ArrayList<>();
    for (int n = from + 1; n <= Math.min(from + 2, 3); n++) {
      items.add(issue(link, "FAKE-" + n, false));
    }
    return new IssuePage(items, from + 2 < 3
        ? cursors.seal("fake-mine", link.connectionId(), "mine", TrackerHarness.JSON.createObjectNode().put("n", from + 2))
        : null);
  }

  @Override
  public IssuePage search(Link link, String text, String cursor, IssueSort sort) {
    signedIn(link);
    if (cursor != null) {
      cursors.open("fake-search", link.connectionId(), "all:" + text, cursor);
    }
    return new IssuePage(List.of(issue(link, "FAKE-1", false)), null);
  }

  @Override
  public IssuePage unassigned(Link link, String text, String cursor, IssueSort sort) {
    signedIn(link);
    if (cursor != null) {
      cursors.open("fake-unassigned", link.connectionId(), "unassigned:" + text, cursor);
    }
    Issue i = issue(link, "FAKE-5", false);
    return new IssuePage(List.of(new Issue(i.connectionId(), i.key(), i.title(), i.status(), null, null, i.url(),
        i.updatedAt(), null, i.projectKey(), i.projectName(), null, "new")), null);
  }

  @Override
  public Issue get(Link link, String key) {
    signedIn(link);
    return issue(link, checked(key), true);
  }

  @Override
  public List<TrackerScope> scopes(Link link) {
    signedIn(link);
    return List.of(new TrackerScope("FAKE", "The fake project"));
  }

  @Override
  public CreateMeta createMeta(Link link, String scopeKey) {
    signedIn(link);
    return new CreateMeta(scopeKey, List.of(new CreateMeta.IssueType("issue", "Issue", List.of())), List.of(),
        List.of());
  }

  @Override
  public CreateResult create(Link link, CreateRequest request) {
    signedIn(link);
    if (request.hasImages() || (request.fields() != null && !request.fields().isNull() && !request.fields().isEmpty())) {
      throw new TrackerException(Kind.INVALID, "The fake ticket system takes a summary and a description only.");
    }
    String summary = request.summary() == null ? "" : request.summary().strip();
    if (summary.isEmpty() || summary.length() > 255) {
      throw new TrackerException(Kind.INVALID, "The summary must be 1 to 255 characters.");
    }
    return new CreateResult(new IssueRef(link.connectionId(), "FAKE-9"), "https://fake.example/FAKE-9", List.of());
  }

  @Override
  public void comment(Link link, String key, String markdown) {
    signedIn(link);
    if (markdown == null || markdown.isBlank()) {
      throw new TrackerException(Kind.INVALID, "The comment needs text.");
    }
    comments.put(checked(key), markdown);
  }

  @Override
  public List<HandOffMove> handOffMoves(Link link, String key) {
    checked(key);
    return List.of(new HandOffMove("leave", "Leave it", true), new HandOffMove("done", "Done", false));
  }

  @Override
  public void applyMove(Link link, String key, String moveId) {
    checked(key);
    if (!"leave".equals(moveId) && !"done".equals(moveId)) {
      throw new TrackerException(Kind.INVALID, "That is not a move of this issue.");
    }
  }

  private static String checked(String key) {
    if (key == null || !KEY.matcher(key).matches()) {
      throw new TrackerException(Kind.INVALID, "That is not a fake key.");
    }
    return key;
  }

  private static Issue issue(Link link, String key, boolean withDescription) {
    return new Issue(link.connectionId(), key, "Fake " + key, "Open", null, null, "https://fake.example/" + key,
        Instant.parse("2026-12-02T09:00:00Z"), withDescription ? "A fake issue." : null, "FAKE", "The fake project",
        null, "new");
  }
}
