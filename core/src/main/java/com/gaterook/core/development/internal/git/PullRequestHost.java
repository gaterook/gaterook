package com.gaterook.core.development.internal.git;

import com.gaterook.core.development.internal.git.GitRunner.GitException;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Pattern;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The ways to a pull request after a hand-off pushed a run's branch, after a GitHub connection of GateRook's own (which
 * the run service tries first): the person's own GitHub CLI, signed in with its own account, then the repository's
 * compare page, which the desktop app opens in the browser. Both only for a host known to be GitHub's. Addresses are
 * built from the origin's host, owner and repository and the run's checked branches, never from text an agent wrote;
 * no tracker token is ever given to {@code gh}.
 */
public final class PullRequestHost {

  /** How long {@code gh pr create} may take. */
  static final Duration TIMEOUT = Duration.ofMinutes(2);
  /** How long a read of a pull request or of CI may take. */
  static final Duration READ_TIMEOUT = Duration.ofSeconds(30);
  /** The longest compare address the desktop app opens. */
  static final int MAX_URL = 8192;
  /** A commit's full name, SHA-1 or SHA-256. */
  private static final Pattern SHA = Pattern.compile("[0-9a-f]{40}|[0-9a-f]{64}");
  private static final String VIEW_FIELDS = "number,url,state,mergedAt,baseRefName,headRefOid,mergeCommit,"
      + "statusCheckRollup";
  private static final String LIST_FIELDS = "number,url,state,mergedAt,baseRefName,headRefName,headRefOid,"
      + "mergeCommit,isCrossRepository,statusCheckRollup";
  private static final JsonMapper JSON = JsonMapper.builder().build();
  /** gh's exit code when it needs the person to sign in first ({@code gh help exit-codes}). */
  private static final int SIGNED_OUT = 4;
  /** How gh's {@code api} ends what the host refused (HTTP 403 or 404); a rate limit's 403 says so in its words. */
  private static final Pattern REFUSED = Pattern.compile("\\(HTTP 40[34]\\)");
  private static final Pattern RATE_LIMIT = Pattern.compile("(?i)rate limit");

  private final GitRunner gh;

  /** @param gh the GitHub CLI on this computer, or {@code null} when it isn't installed */
  public PullRequestHost(GitRunner gh) {
    this.gh = gh;
  }

  /** Whether the GitHub CLI is installed. */
  public boolean hasCli() {
    return gh != null;
  }

  /**
   * Opens the pull request with {@code gh pr create}; empty when the CLI isn't installed or {@code origin} isn't on a
   * GitHub host.
   *
   * @param bodyFile a private file with the description
   * @throws GitException when gh refused (not signed in, no rights) or answered without the pull request's address
   */
  public Optional<String> openWithCli(Path worktree, GitRemotes.Remote origin, Set<String> gitHubHosts, String head,
      String base, String title, Path bodyFile, boolean draft) throws GitException {
    if (gh == null || !gitHubHosts.contains(origin.host())) {
      return Optional.empty();
    }
    if (!Worktrees.validBranch(head) || !Worktrees.validBranch(base)) {
      throw new GitException("The branches " + head + " and " + base + " are not branch names gh takes.");
    }
    String repository = origin.host() + "/" + origin.owner() + "/" + origin.repo();
    List<String> args = new ArrayList<>(List.of("pr", "create", "--repo=" + repository, "--head=" + head,
        "--base=" + base, "--title=" + title, "--body-file=" + bodyFile));
    if (draft) {
      args.add("--draft");
    }
    GitRunner.Result r = gh.exec(worktree, TIMEOUT, Map.of(), args.toArray(String[]::new));
    if (!r.ok()) {
      throw new GitException("The GitHub CLI could not open the pull request: "
          + (r.exit() == SIGNED_OUT ? "it is signed out. Run gh auth login in a terminal." : r.problem()));
    }
    String prefix = "https://" + repository + "/pull/";
    for (String line : r.out().lines().toList().reversed()) {
      String url = line.strip();
      if (url.startsWith(prefix) && url.length() <= 2048 && url.substring(prefix.length()).matches("[0-9]{1,10}")) {
        return Optional.of(url);
      }
    }
    throw new GitException("The GitHub CLI answered without the pull request's address.");
  }

  /** Whether gh can read the pull requests of {@code origin}: it is installed and the host is known to be GitHub's. */
  public boolean canRead(GitRemotes.Remote origin, Set<String> gitHubHosts) {
    return gh != null && origin != null && gitHubHosts.contains(origin.host());
  }

  /**
   * The pull request {@code number} of {@code origin}, with CI on its head commit, as {@code gh pr view} reads it;
   * empty when gh can't read it ({@link #canRead}) or there is no number.
   *
   * @throws GitException when gh refused, or answered with another pull request or nothing GateRook can read
   */
  public Optional<PullState> viewWithCli(Path dir, GitRemotes.Remote origin, Set<String> gitHubHosts, int number)
      throws GitException {
    if (!canRead(origin, gitHubHosts) || number < 1) {
      return Optional.empty();
    }
    JsonNode pr = read(dir, "pr", "view", Integer.toString(number), "--repo=" + repository(origin),
        "--json=" + VIEW_FIELDS);
    return Optional.of(state(origin, pr));
  }

  /**
   * The newest pull request from the branch {@code head} of {@code origin} itself, never from a fork's branch of the
   * same name, as {@code gh pr list} finds it: the one the person opened from the compare page, or the agent opened.
   * Empty when there is none, or gh can't read the repository's ({@link #canRead}).
   *
   * @throws GitException when gh refused or answered with nothing GateRook can read
   */
  public Optional<PullState> findWithCli(Path dir, GitRemotes.Remote origin, Set<String> gitHubHosts, String head)
      throws GitException {
    if (!canRead(origin, gitHubHosts)) {
      return Optional.empty();
    }
    if (!Worktrees.validBranch(head)) {
      throw new GitException("The branch " + head + " is not a branch name gh takes.");
    }
    JsonNode list = read(dir, "pr", "list", "--repo=" + repository(origin), "--head=" + head, "--state=all",
        "--limit=10", "--json=" + LIST_FIELDS);
    for (JsonNode pr : list) {
      if (!pr.path("isCrossRepository").asBoolean(true) && head.equals(pr.path("headRefName").asString(""))) {
        return Optional.of(state(origin, pr));
      }
    }
    return Optional.empty();
  }

  /**
   * CI on the commit {@code sha} of {@code origin}, from its check runs and commit statuses ({@link PullState#ci});
   * empty when gh can't read it ({@link #canRead}).
   *
   * @throws GitException when {@code sha} isn't a commit's full name, or gh refused or answered with nothing GateRook
   *     can read
   */
  public Optional<String> checksWithCli(Path dir, GitRemotes.Remote origin, Set<String> gitHubHosts, String sha)
      throws GitException {
    if (!canRead(origin, gitHubHosts)) {
      return Optional.empty();
    }
    if (sha == null || !SHA.matcher(sha).matches()) {
      throw new GitException("GateRook reads CI only on a commit's full name.");
    }
    String commit = "repos/" + origin.owner() + "/" + origin.repo() + "/commits/" + sha;
    JsonNode runs = readChecks(dir, "api", "--hostname=" + origin.host(), commit + "/check-runs?per_page=100");
    JsonNode status = runs == null ? null : readChecks(dir, "api", "--hostname=" + origin.host(), commit + "/status");
    if (runs == null || status == null) {
      // A sign-in that may read the pull request but not its CI: CI GateRook can't read.
      return Optional.of(PullState.UNKNOWN);
    }
    List<String> conclusions = new ArrayList<>();
    runs.path("check_runs").forEach(r -> conclusions.add("completed".equals(r.path("status").asString(""))
        ? r.path("conclusion").asString("") : null));
    List<String> statuses = new ArrayList<>();
    status.path("statuses").forEach(s -> statuses.add(s.path("state").asString("")));
    return Optional.of(PullState.ci(conclusions, statuses));
  }

  private static String repository(GitRemotes.Remote origin) {
    return origin.host() + "/" + origin.owner() + "/" + origin.repo();
  }

  /** What gh printed of CI, read as JSON, or {@code null} when the host refused it, rate limits aside. */
  private JsonNode readChecks(Path dir, String... args) throws GitException {
    GitRunner.Result r = gh.exec(dir, READ_TIMEOUT, Map.of(), args);
    boolean refused = !r.ok() && r.exit() != SIGNED_OUT && REFUSED.matcher(r.err()).find()
        && !RATE_LIMIT.matcher(r.err()).find();
    return refused ? null : parsed(r);
  }

  /** What gh printed, read as JSON. */
  private JsonNode read(Path dir, String... args) throws GitException {
    return parsed(gh.exec(dir, READ_TIMEOUT, Map.of(), args));
  }

  private static JsonNode parsed(GitRunner.Result r) throws GitException {
    if (!r.ok()) {
      throw new GitException("The GitHub CLI could not read the pull request: " + (r.exit() == SIGNED_OUT
          ? "it is signed out. Run gh auth login in a terminal, and GateRook reads it again." : r.problem()));
    }
    if (r.cut()) {
      throw new GitException("The GitHub CLI's answer was too long for GateRook to read.");
    }
    try {
      return JSON.readTree(r.out());
    } catch (JacksonException e) {
      throw new GitException("The GitHub CLI answered with something GateRook can't read.");
    }
  }

  /** A pull request as gh's JSON has it; its address must be one of {@code origin}'s own pull requests. */
  private static PullState state(GitRemotes.Remote origin, JsonNode pr) throws GitException {
    String prefix = "https://" + repository(origin) + "/pull/";
    String url = pr.path("url").asString("");
    int number = pr.path("number").asInt(0);
    if (number < 1 || url.length() > 2048 || !url.regionMatches(true, 0, prefix, 0, prefix.length())
        || !url.substring(prefix.length()).equals(Integer.toString(number))) {
      throw new GitException("The GitHub CLI answered with another pull request.");
    }
    String state = switch (pr.path("state").asString("").toUpperCase(Locale.ROOT)) {
      case "OPEN" -> PullState.OPEN;
      case "MERGED" -> PullState.MERGED;
      case "CLOSED" -> PullState.CLOSED;
      default -> throw new GitException("The GitHub CLI answered without the pull request's state.");
    };
    List<String> conclusions = new ArrayList<>();
    List<String> statuses = new ArrayList<>();
    for (JsonNode c : pr.path("statusCheckRollup")) {
      if ("StatusContext".equals(c.path("__typename").asString(""))) {
        statuses.add(c.path("state").asString(""));
      } else {
        conclusions.add("COMPLETED".equalsIgnoreCase(c.path("status").asString(""))
            ? c.path("conclusion").asString("") : null);
      }
    }
    String base = pr.path("baseRefName").asString("");
    return new PullState(url, number, state, instant(pr.path("mergedAt").asString("")),
        Worktrees.validBranch(base) ? base : null, sha(pr.path("headRefOid").asString("")),
        sha(pr.path("mergeCommit").path("oid").asString("")), PullState.ci(conclusions, statuses));
  }

  /** A commit's full name, else {@code null}. */
  private static String sha(String text) {
    return SHA.matcher(text).matches() ? text : null;
  }

  /** A time gh printed; {@code null} for none, or the zero time it prints for none. */
  private static Instant instant(String text) {
    try {
      Instant at = Instant.parse(text);
      return at.isAfter(Instant.EPOCH) ? at : null;
    } catch (DateTimeParseException e) {
      return null;
    }
  }

  /**
   * GitHub's compare page, which offers to open the pull request of {@code head} into {@code base}; {@code null} for
   * a host not known to be GitHub's.
   */
  public static String compareUrl(GitRemotes.Remote origin, Set<String> gitHubHosts, String base, String head) {
    if (origin == null || !gitHubHosts.contains(origin.host()) || !Worktrees.validBranch(base)
        || !Worktrees.validBranch(head)) {
      return null;
    }
    String url = "https://" + origin.host() + "/" + origin.owner() + "/" + origin.repo() + "/compare/" + base + "..."
        + head + "?expand=1";
    return url.length() <= MAX_URL ? url : null;
  }
}
