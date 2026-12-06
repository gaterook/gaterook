package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.Capabilities;
import com.gaterook.core.development.ConnectForm;
import com.gaterook.core.development.CreateMeta;
import com.gaterook.core.development.CreateRequest;
import com.gaterook.core.development.CreateResult;
import com.gaterook.core.development.HandOffMove;
import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssueContext;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.IssueSort;
import com.gaterook.core.development.IssueTransition;
import com.gaterook.core.development.TrackerScope;
import com.gaterook.core.development.internal.git.PullState;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.Set;

/**
 * An issue tracker, as the Development module sees it: one class per tracker, found by Spring (a bean of this type)
 * and kept by {@link TrackerRegistry}. Nothing outside this package and its subpackages for a tracker ({@code jira},
 * {@code github}) knows which trackers exist, so adding one needs no change to the runs, sessions or hand-off.
 *
 * <p>Every call takes the {@link Link} of the connection it is for: the address, the settings and the credential of
 * that connection only. A provider never stores a token; it opens the link's credential for the request it builds and
 * closes it. Keys are validated by the provider before they go into a URL, and what the renderer typed (text, cursors,
 * field values) is never trusted as markup, a URL or a query.
 */
public interface IssueTracker {

  /** {@code jira}, {@code github}: lower case, stored in {@code tracker_connection.kind}. */
  String kind();

  /** The name people read ({@code Jira}). */
  String label();

  Capabilities capabilities();

  ConnectForm connectForm();

  /** The address as stored: checked and normalized, or a {@link TrackerException}. {@code typed} may be blank. */
  String baseUrl(String typed, boolean loopbackAllowed);

  /**
   * The origin of the tracker's web pages for {@code baseUrl}, an address this tracker stored: what a browser's
   * {@code new URL(link).origin} gives for the links of its issues. A {@link TrackerException} when it isn't https.
   */
  default String webOrigin(String baseUrl) {
    return TrackerUrls.origin(baseUrl);
  }

  /** What a sign-in found out about its account. */
  record Identity(String accountId, String name, String deployment) {}

  /**
   * Tests the sign-in: the tracker's version, then the account behind the token. Called before anything is stored, with
   * the typed token, and again when the token is replaced.
   */
  Identity connect(Link link);

  /** The open issues assigned to the account, newest change first; {@code cursor} is a sealed one or {@code null}. */
  default IssuePage myIssues(Link link, String cursor) {
    return myIssues(link, cursor, IssueSort.UPDATED);
  }

  IssuePage myIssues(Link link, String cursor, IssueSort sort);

  /** Open issues matching {@code text} (may be blank). */
  default IssuePage search(Link link, String text, String cursor) {
    return search(link, text, cursor, IssueSort.UPDATED);
  }

  IssuePage search(Link link, String text, String cursor, IssueSort sort);

  /** Search only the named project or repository, including when paging through an earlier search. */
  default IssuePage searchScope(Link link, String scope, String text, String cursor) {
    throw new TrackerException(TrackerException.Kind.INVALID, label() + " can't search a single project.");
  }

  /**
   * Open issues nobody is assigned to, among those {@link #search} would list, matching {@code text} (may be blank),
   * newest change first; {@code cursor} is a sealed one of this list or {@code null}. A tracker that can't list them
   * says so.
   */
  default IssuePage unassigned(Link link, String text, String cursor) {
    return unassigned(link, text, cursor, IssueSort.UPDATED);
  }

  default IssuePage unassigned(Link link, String text, String cursor, IssueSort sort) {
    throw new TrackerException(TrackerException.Kind.INVALID, label() + " can't list unassigned issues.");
  }

  /** Trackers without a Released workflow status contribute no issues to this list. */
  default IssuePage released(Link link, String text, String cursor, IssueSort sort) {
    if (cursor != null) {
      throw new TrackerException(TrackerException.Kind.INVALID, "The released ticket list has no next page here.");
    }
    return new IssuePage(List.of(), null);
  }

  default void validateIssueFilter(Link link, String filter) {
    throw new TrackerException(TrackerException.Kind.INVALID, label() + " does not support JQL filters.");
  }

  Issue get(Link link, String key);

  /** Resolve a key for a run. An old key may now name an issue in a different project. */
  default Issue currentIssue(Link link, String key) {
    Issue issue = get(link, key);
    String scope = scopeOf(key);
    if (!link.connectionId().equals(issue.connectionId()) || scope == null || !scope.equalsIgnoreCase(issue.projectKey())
        || !key.equalsIgnoreCase(issue.key())) {
      throw new TrackerException(TrackerException.Kind.NOT_FOUND, "The issue no longer has that key in this project.");
    }
    return issue;
  }

  /** Projects or repositories the account can see. */
  List<TrackerScope> scopes(Link link);

  /**
   * The key of the project or repository an issue lives in ({@code PAY} for {@code PAY-311}, {@code acme/api} for
   * {@code acme/api#12}), or {@code null} when {@code key} is not an issue key of this tracker.
   */
  default String scopeOf(String key) {
    return null;
  }

  CreateMeta createMeta(Link link, String scopeKey);

  /**
   * Makes the issue. {@code request} has been masked; its pictures were checked. A provider that can't take pictures
   * is not given any: the facade refuses them first.
   */
  CreateResult create(Link link, CreateRequest request);

  void comment(Link link, String key, String markdown);

  /** Add a run's comment only to the issue that currently has the authorized key. */
  default void commentCurrent(Link link, String key, String markdown) {
    comment(link, currentIssue(link, key).key(), markdown);
  }

  /** The provider's verified write target and the transitions offered from its current status. */
  record StatusChoices(String target, String currentStatus, List<IssueTransition> transitions) {}

  default StatusChoices statusChoices(Link link, String key) {
    throw new TrackerException(TrackerException.Kind.INVALID, label() + " does not support changing status.");
  }

  /** Apply a transition selected from fresh choices to the target the provider verified for that request. */
  default void applyStatus(Link link, String target, IssueTransition transition) {
    throw new TrackerException(TrackerException.Kind.INVALID, label() + " does not support changing status.");
  }

  /** What a finished run may do to the issue; the first {@link HandOffMove#preferred() preferred} one is the default. */
  List<HandOffMove> handOffMoves(Link link, String key);

  void applyMove(Link link, String key, String moveId);

  /** What runs of this tracker's issues may get from an issue and write back to it, with the defaults. */
  default RunOptions runOptions() {
    return RunOptions.BASIC;
  }

  /**
   * The parts of an issue an agent may get besides its title and description: only those named in {@code parts} (ids
   * of {@link #runOptions()}'s parts) are read, so nothing asked for reads nothing.
   */
  default IssueContext context(Link link, String key, Set<String> parts) {
    return IssueContext.NONE;
  }

  /** The names of the statuses issues can have, to choose moves from; empty for a tracker without statuses. */
  default List<String> statuses(Link link) {
    return List.of();
  }

  /** Logs {@code spent} as work on the issue, begun at {@code started}. Only a tracker that offers work logs can. */
  default void logWork(Link link, String key, Instant started, Duration spent, String comment) {
    throw new TrackerException(TrackerException.Kind.INVALID, label() + " doesn't log work.");
  }

  /**
   * Opens a pull request of {@code head} into {@code base} in {@code repository} ({@code owner/repo}) and returns its
   * https address. Only a tracker that hosts the code can; the others refuse.
   */
  default String openPullRequest(Link link, String repository, String head, String base, String title, String body,
      boolean draft) {
    throw new TrackerException(TrackerException.Kind.INVALID, label() + " can't open pull requests.");
  }

  /**
   * The pull request {@code number} of {@code repository} ({@code owner/repo}), with CI on its head commit, for Close
   * to follow. Only a tracker that hosts the code can; the others refuse.
   */
  default PullState pullRequest(Link link, String repository, int number) {
    throw new TrackerException(TrackerException.Kind.INVALID, label() + " can't read pull requests.");
  }

  /**
   * The newest pull request from {@code head}, a branch of {@code repository} itself and never a fork's of the same
   * name; empty when there is none. Only a tracker that hosts the code can; the others refuse.
   */
  default Optional<PullState> pullRequestFrom(Link link, String repository, String head) {
    throw new TrackerException(TrackerException.Kind.INVALID, label() + " can't read pull requests.");
  }

  /** CI on the commit {@code sha} of {@code repository} ({@link PullState#ci}). Only a code host can. */
  default String commitChecks(Link link, String repository, String sha) {
    throw new TrackerException(TrackerException.Kind.INVALID, label() + " can't read CI.");
  }
}
