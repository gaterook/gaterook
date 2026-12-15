package com.gaterook.core.development.internal.git;

import com.gaterook.core.development.internal.git.GitRemotes.Remote;
import com.gaterook.core.development.internal.git.GitRunner.GitException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Pull requests on a verified GitHub origin, using the person's GitHub CLI sign-in. Each call names the repository
 * explicitly. Neither a link from the conversation nor a tracker token is passed to the CLI.
 */
public final class PullRequestHost {

  /** Only these fields, together with the run's head branch, identify the person's selection. */
  public record Target(String url, int number, String base, String headSha) {}

  public record Pull(Target target, String state, boolean draft, String title, int additions, int deletions) {}

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final Pattern SHA = Pattern.compile("[0-9a-f]{40}|[0-9a-f]{64}");
  private static final String FIELDS = "number,url,state,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository,"
      + "title,additions,deletions";

  private final GitRunner gh;

  public PullRequestHost(GitRunner gh) {
    this.gh = gh;
  }

  public static String repository(Remote origin) {
    return origin.host() + "/" + origin.owner() + "/" + origin.repo();
  }

  /** Open pull requests first, preferring the task base. Only show history if none remain open. */
  public List<Pull> find(Path dir, Remote origin, String head, String base) throws GitException {
    if (!Worktrees.validBranch(head)) throw new GitException("Check the task branch name.");
    // The agent may have published directly to any target, independently of the task's local base.
    JsonNode list = call(dir, "pr", "list", "--repo=" + repository(origin), "--head=" + head,
        "--state=all", "--limit=100", "--json=" + FIELDS);
    if (!list.isArray()) throw invalid();
    List<Pull> open = new ArrayList<>();
    Pull latest = null;
    for (JsonNode item : list) {
      Pull pull = read(item, origin, head);
      if (pull == null) continue;
      if (PullState.OPEN.equals(pull.state())) open.add(pull);
      else if (latest == null || pull.target().number() > latest.target().number()) latest = pull;
    }
    if (open.isEmpty() && latest != null) return List.of(latest);
    open.sort(Comparator.comparing((Pull p) -> !p.target().base().equals(base))
        .thenComparingInt(p -> -p.target().number()));
    return List.copyOf(open);
  }

  /** A fork can use the same branch name. Its pull request never belongs to this worktree. */
  private static Pull read(JsonNode item, Remote origin, String head) throws GitException {
    if (item.path("isCrossRepository").booleanValue(true) || !head.equals(item.path("headRefName").stringValue(""))) {
      return null;
    }
    int number = item.path("number").intValue(0);
    String url = "https://" + repository(origin) + "/pull/" + number;
    String base = item.path("baseRefName").stringValue("");
    String sha = item.path("headRefOid").stringValue("");
    if (number < 1 || !item.path("number").isInt() || !url.equalsIgnoreCase(item.path("url").stringValue(""))
        || base.isEmpty() || head.equals(base) || !SHA.matcher(sha).matches()
        || !item.path("isDraft").isBoolean() || !item.path("title").isString()
        || !item.path("additions").isInt() || item.path("additions").intValue() < 0
        || !item.path("deletions").isInt() || item.path("deletions").intValue() < 0) throw invalid();
    String state = switch (item.path("state").stringValue("")) {
      case "OPEN" -> PullState.OPEN;
      case "MERGED" -> PullState.MERGED;
      case "CLOSED" -> PullState.CLOSED;
      default -> throw invalid();
    };
    // GitHub allows a wider range of branch names. Skip just that PR in lists, and let checked reject it by number.
    if (!Worktrees.validBranch(base)) return null;
    return new Pull(new Target(url, number, base, sha), state, item.path("isDraft").booleanValue(),
        item.path("title").stringValue(), item.path("additions").intValue(), item.path("deletions").intValue());
  }

  /** Re-read the exact pull by number. A changed title or updated diff counts never authorize a new revision. */
  private Pull checked(Path dir, Remote origin, String head, Target expected, boolean draft) throws GitException {
    JsonNode item = call(dir, "pr", "view", Integer.toString(expected.number()), "--repo=" + repository(origin),
        "--json=" + FIELDS);
    Pull pull = read(item, origin, head);
    if (pull == null || !pull.target().equals(expected) || pull.draft() != draft || !PullState.OPEN.equals(pull.state())) {
      throw new GitException("The pull request changed or is no longer ready. Refresh it to check its status.");
    }
    return pull;
  }

  /** GitHub also checks the confirmed commit if the head moves between the read and the merge. */
  public Pull merge(Path dir, Remote origin, String head, Target expected) throws GitException {
    Pull pull = checked(dir, origin, head, expected, false);
    JsonNode result = call(dir, "api", "--hostname=" + origin.host(),
        "repos/" + origin.owner() + "/" + origin.repo() + "/pulls/" + expected.number() + "/merge",
        "--method=PUT", "-f", "sha=" + expected.headSha());
    if (!result.path("merged").booleanValue(false)) {
      throw new GitException("GitHub did not confirm the merge. Refresh the pull request and check its requirements.");
    }
    return new Pull(expected, PullState.MERGED, false, pull.title(), pull.additions(), pull.deletions());
  }

  /** gh pr ready prints a human-readable message. Verify the resulting draft on GitHub before reporting success. */
  public Pull draft(Path dir, Remote origin, String head, Target expected) throws GitException {
    checked(dir, origin, head, expected, false);
    run(dir, "pr", "ready", "--undo", "--repo=" + repository(origin), Integer.toString(expected.number()));
    return checked(dir, origin, head, expected, true);
  }

  /** Only open the browser form once the reviewed commit is on this repository's task branch. */
  public String compare(Path dir, Remote origin, String head, String base, String headSha) throws GitException {
    if (!Worktrees.validBranch(head) || !Worktrees.validBranch(base) || head.equals(base)
        || headSha == null || !SHA.matcher(headSha).matches()) {
      throw new GitException("Check the task branch, target branch and commit.");
    }
    // validBranch admits only unreserved URL characters and slashes, as in release/next.
    String repository = origin.owner() + "/" + origin.repo();
    JsonNode ref = call(dir, "api", "--hostname=" + origin.host(), "repos/" + repository + "/git/ref/heads/" + head);
    if (!("refs/heads/" + head).equals(ref.path("ref").stringValue(""))
        || !"commit".equals(ref.at("/object/type").stringValue(""))
        || !headSha.equals(ref.at("/object/sha").stringValue(""))) {
      throw new GitException("The published branch differs from the reviewed commit. Check the push and try again.");
    }
    return "https://" + origin.host() + "/" + repository + "/compare/" + base + "..." + head + "?expand=1";
  }

  private GitRunner.Result run(Path dir, String... args) throws GitException {
    if (gh == null) throw new GitException("Install the GitHub CLI and sign in with gh auth login.");
    // Neither process errors with local paths nor CLI diagnostics with untrusted server output reach the renderer.
    GitRunner.Result result;
    try {
      result = gh.exec(dir, GitRunner.TIMEOUT, Map.of(), args);
    } catch (GitException e) {
      throw new GitException("The GitHub CLI could not complete the request. Check the installation and refresh.");
    }
    if (result.exit() == 4) throw new GitException("Sign in to the GitHub CLI with gh auth login.");
    if (!result.ok()) {
      throw new GitException("GitHub refused the request. Check repository access and pull request requirements.");
    }
    return result;
  }

  private JsonNode call(Path dir, String... args) throws GitException {
    GitRunner.Result result = run(dir, args);
    if (result.cut()) throw invalid();
    try {
      return JSON.readTree(result.out());
    } catch (JacksonException e) {
      throw invalid();
    }
  }

  private static GitException invalid() {
    return new GitException("The GitHub CLI returned an unexpected response. Refresh the pull request.");
  }
}
