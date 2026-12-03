package com.gaterook.core.development.internal.tracker;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.CreateMeta;
import com.gaterook.core.development.CreateRequest;
import com.gaterook.core.development.CreateResult;
import com.gaterook.core.development.HandOffMove;
import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.TrackerHarness;
import com.gaterook.core.development.TrackerServer;
import com.gaterook.core.development.internal.tracker.TrackerException.Kind;
import java.util.List;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

/**
 * What every tracker must do, whatever it is: sign in, list in pages by sealed cursors that belong to one connection and
 * one search, read an issue, refuse keys and fields before anything is sent, create, comment and hand off. A subclass
 * supplies its tracker, its scripted server and the keys it uses; a new tracker passes the same suite or it is not
 * ready. Run against Jira, GitHub and a fake third tracker defined in test code.
 */
abstract class TrackerProviderContract {

  protected static final String TOKEN = "tok-3f9c1a77e0b54d2c9a61";
  protected static final JsonMapper JSON = TrackerHarness.JSON;

  protected TrackerHarness harness;
  protected TrackerServer server;
  protected IssueTracker tracker;

  @BeforeEach
  void start() {
    harness = new TrackerHarness();
    server = new TrackerServer();
    script(server);
    tracker = tracker(harness);
  }

  @AfterEach
  void stop() {
    server.close();
    harness.close();
  }

  protected abstract IssueTracker tracker(TrackerHarness harness);

  /** Routes the tracker's API on {@code server}; every route refuses a token other than {@link #TOKEN} with 401. */
  protected abstract void script(TrackerServer server);

  /** A link to the scripted tracker, signed in with {@code token}. */
  protected abstract Link link(String connectionId, char[] token);

  /** The keys of the first page of "mine" and of the second; the first page has a next cursor, the second has none. */
  protected abstract List<String> firstPage();

  protected abstract List<String> secondPage();

  protected abstract String goodKey();

  protected abstract String scope();

  protected abstract String searchText();

  protected abstract List<String> badKeys();

  protected Link link() {
    return link("tk_contract0001", TOKEN.toCharArray());
  }

  protected CreateRequest request(String summary, tools.jackson.databind.JsonNode fields, List<CreateRequest.Image> images) {
    String type = tracker.capabilities().projectsAsScopes() ? "10001" : "issue";
    return new CreateRequest(scope(), type, summary, "What happened.", images, fields);
  }

  protected static CreateRequest.Image png() {
    return new CreateRequest.Image("screenshot-1.png", "image/png", new byte[] {(byte) 0x89, 'P', 'N', 'G', 13, 10, 26,
        10, 0});
  }

  // ── Sign-in ─────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void signingInFindsTheAccountBehindTheToken() {
    IssueTracker.Identity who = tracker.connect(link());

    assertThat(who.accountId()).isNotBlank();
    assertThat(who.name()).isNotBlank();
  }

  @Test
  void aWrongTokenIsRefusedWithoutEchoingIt() {
    assertThatThrownBy(() -> tracker.connect(link("tk_contract0001", "wrong-token-0000".toCharArray())))
        .isInstanceOfSatisfying(TrackerException.class, e -> {
          assertThat(e.kind()).isEqualTo(Kind.REJECTED);
          assertThat(e.getMessage()).doesNotContain("wrong-token-0000").doesNotContain(TOKEN);
        });
  }

  @Test
  void theFormAsksForOneRequiredSecretNamedToken() {
    var secrets = tracker.connectForm().fields().stream().filter(f -> f.kind().equals("secret")).toList();

    assertThat(secrets).singleElement().satisfies(f -> {
      assertThat(f.id()).isEqualTo("token");
      assertThat(f.required()).isTrue();
    });
    assertThat(tracker.kind()).matches("[a-z][a-z0-9-]{1,15}");
    assertThat(tracker.label()).isNotBlank();
  }

  // ── Lists ───────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void myIssuesComeInPagesLinkedByASealedCursor() {
    IssuePage first = tracker.myIssues(link(), null);

    assertThat(first.items()).extracting(Issue::key).containsExactlyElementsOf(firstPage());
    assertThat(first.items()).allSatisfy(i -> {
      assertThat(i.connectionId()).isEqualTo("tk_contract0001");
      assertThat(i.title()).isNotBlank();
      assertThat(i.url()).isNotBlank();
    });
    assertThat(first.next()).isNotBlank().startsWith("dv1.");

    IssuePage second = tracker.myIssues(link(), first.next());

    assertThat(second.items()).extracting(Issue::key).containsExactlyElementsOf(secondPage());
    assertThat(second.next()).isNull();
  }

  @Test
  void aCursorBelongsToItsConnectionItsSearchAndItsBytes() {
    String cursor = tracker.myIssues(link(), null).next();
    Link other = link("tk_contract0002", TOKEN.toCharArray());

    for (var attempt : List.<java.util.function.Supplier<IssuePage>>of(
        () -> tracker.myIssues(other, cursor),
        () -> tracker.search(link(), searchText(), cursor),
        () -> tracker.myIssues(link(), tampered(cursor)),
        () -> tracker.myIssues(link(), "dv1.forged"),
        () -> tracker.myIssues(link(), "https://evil.example/next"),
        () -> tracker.myIssues(link(), "dv1." + "A".repeat(9_000)))) {
      assertThatThrownBy(attempt::get).isInstanceOfSatisfying(TrackerException.class,
          e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
    }
  }

  /**
   * The cursor with one character of its sealed bytes changed. Not one of the last two: the decoder ignores the spare
   * bits of the last, so a change there can leave the bytes as they were and the cursor still open.
   */
  private static String tampered(String cursor) {
    int i = cursor.length() - 10;
    return cursor.substring(0, i) + (cursor.charAt(i) == 'A' ? 'B' : 'A') + cursor.substring(i + 1);
  }

  @Test
  void anIssueSaysItsProjectAndTheCategoryOfItsStatus() {
    List<Issue> listed = tracker.myIssues(link(), null).items();

    assertThat(listed).isNotEmpty().allSatisfy(i -> {
      assertThat(i.projectKey()).as(i.key()).isNotBlank();
      if (tracker.scopeOf(i.key()) != null) {
        assertThat(i.projectKey()).as(i.key()).isEqualTo(tracker.scopeOf(i.key()));
      }
      assertThat(i.projectName()).as(i.key()).isNotBlank();
      assertThat(i.statusCategory()).as(i.key()).isIn("new", "indeterminate", "done");
    });
    assertThat(tracker.get(link(), goodKey()).projectKey()).isEqualTo(scope());
  }

  @Test
  void unassignedIssuesAreAListOfTheirOwnWithTheirOwnCursors() {
    IssuePage open = tracker.unassigned(link(), "", null);

    assertThat(open.items()).isNotEmpty().allSatisfy(i -> {
      assertThat(i.connectionId()).isEqualTo("tk_contract0001");
      assertThat(i.assignee()).as(i.key()).isNull();
      assertThat(i.statusCategory()).as(i.key()).isNotEqualTo("done");
    });
    // A cursor of "mine" doesn't page the unassigned list.
    String mine = tracker.myIssues(link(), null).next();
    assertThatThrownBy(() -> tracker.unassigned(link(), "", mine)).isInstanceOfSatisfying(TrackerException.class,
        e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
  }

  @Test
  void searchFindsIssuesByText() {
    IssuePage found = tracker.search(link(), searchText(), null);

    assertThat(found.items()).isNotEmpty();
    assertThat(found.items()).allSatisfy(i -> assertThat(i.connectionId()).isEqualTo("tk_contract0001"));
  }

  @Test
  void anIssueIsReadByItsKey() {
    Issue issue = tracker.get(link(), goodKey());

    assertThat(issue.key()).isEqualTo(goodKey());
    assertThat(issue.connectionId()).isEqualTo("tk_contract0001");
    assertThat(issue.description()).isNotNull();
  }

  @Test
  void keysThatCouldReshapeAnAddressNeverReachTheTracker() {
    int before = server.requests().size();

    for (String key : badKeys()) {
      assertThatThrownBy(() -> tracker.get(link(), key)).as("get " + key).isInstanceOfSatisfying(
          TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
      assertThatThrownBy(() -> tracker.comment(link(), key, "text")).as("comment " + key)
          .isInstanceOf(TrackerException.class);
      assertThatThrownBy(() -> tracker.applyMove(link(), key, "leave")).as("move " + key)
          .isInstanceOf(TrackerException.class);
    }
    assertThat(server.requests()).hasSize(before);
  }

  @Test
  void projectsOrRepositoriesAreListed() {
    assertThat(tracker.scopes(link())).isNotEmpty().allSatisfy(s -> {
      assertThat(s.key()).isNotBlank();
      assertThat(s.name()).isNotBlank();
    });
  }

  // ── Create ──────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void whatANewIssueCanSayIsListedForAScope() {
    CreateMeta meta = tracker.createMeta(link(), scope());

    assertThat(meta.scope()).isEqualTo(scope());
    assertThat(meta.types()).isNotEmpty();
  }

  @Test
  void aNewIssueBelongsToTheConnectionThatMadeIt() {
    CreateResult made = tracker.create(link(), request("Checkout fails", null, List.of()));

    assertThat(made.ref().connectionId()).isEqualTo("tk_contract0001");
    assertThat(made.url()).isNotBlank();
    assertThat(tracker.get(link(), made.ref().key()).key()).isEqualTo(made.ref().key());
  }

  @Test
  void fieldsThatTheTrackerDoesNotKnowAreRefusedBeforeAnythingIsSent() {
    var fields = JSON.createObjectNode().put("password", "hunter2");
    int posts = server.requests().stream().filter(r -> r.getMethod().equals("POST")).toList().size();

    assertThatThrownBy(() -> tracker.create(link(), request("Checkout fails", fields, List.of())))
        .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
    assertThat(server.requests().stream().filter(r -> r.getMethod().equals("POST")).toList()).hasSize(posts);
  }

  @Test
  void anIssueNeedsASummaryOfOneLine() {
    for (String summary : new String[] {"", "   ", "x".repeat(300), null}) {
      assertThatThrownBy(() -> tracker.create(link(), request(summary, null, List.of()))).as("summary " + summary)
          .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
    }
  }

  @Test
  void aTrackerWithoutAttachmentsRefusesPictures() {
    if (tracker.capabilities().attachments()) {
      return;
    }
    assertThat(tracker.capabilities().inlineImages()).isFalse();
    assertThatThrownBy(() -> tracker.create(link(), request("Checkout fails", null, List.of(png()))))
        .isInstanceOfSatisfying(TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
  }

  // ── Hand-off ────────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void aCommentIsAddedToTheIssue() {
    tracker.comment(link(), goodKey(), "Done in pull request.");

    assertThatThrownBy(() -> tracker.comment(link(), goodKey(), "  ")).isInstanceOf(TrackerException.class);
  }

  @Test
  void aHandOffHasOnePreferredMoveAndRefusesOthers() {
    List<HandOffMove> moves = tracker.handOffMoves(link(), goodKey());

    assertThat(moves).isNotEmpty();
    assertThat(moves.stream().filter(HandOffMove::preferred)).hasSize(1);
    tracker.applyMove(link(), goodKey(), moves.stream().filter(HandOffMove::preferred).findFirst().orElseThrow().id());
    assertThatThrownBy(() -> tracker.applyMove(link(), goodKey(), "no-such-move")).isInstanceOfSatisfying(
        TrackerException.class, e -> assertThat(e.kind()).isEqualTo(Kind.INVALID));
  }

  // ── The registry ────────────────────────────────────────────────────────────────────────────────────────────

  @Test
  void theRegistryFindsATrackerByItsKind() {
    TrackerRegistry registry = new TrackerRegistry(List.of(tracker));

    assertThat(registry.get(tracker.kind())).isSameAs(tracker);
    assertThatThrownBy(() -> registry.get("nope")).isInstanceOf(com.gaterook.core.platform.ProblemException.class);
  }
}
