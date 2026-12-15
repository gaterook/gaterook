package com.gaterook.core.development.internal.git;

import com.gaterook.core.development.internal.git.GitRemotes.Remote;
import com.gaterook.core.development.internal.git.GitRunner.GitException;
import java.nio.file.Path;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Pattern;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Pull requests on a verified GitHub origin, using the person's GitHub CLI sign-in. Each call names the repository
 * explicitly. Neither a link from the conversation nor a tracker token is passed to the CLI.
 */
public final class PullRequestHost {

  public record Pull(String url, int number, String state, String base, String headSha, boolean draft) {}

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final Pattern SHA = Pattern.compile("[0-9a-f]{40}|[0-9a-f]{64}");
  private static final String FIELDS = "number,url,state,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository";

  private final GitRunner gh;

  public PullRequestHost(GitRunner gh) {
    this.gh = gh;
  }

  /** Prefer an open pull request to an earlier handoff of the branch. Ignore namesakes in forks. */
  public Optional<Pull> find(Path dir, Remote origin, String head, String base) throws GitException {
    if (!Worktrees.validBranch(head) || !Worktrees.validBranch(base) || base.equals(head)) {
      throw new GitException("Check the task and target branch names.");
    }
    String repository = origin.host() + "/" + origin.owner() + "/" + origin.repo();
    JsonNode list = call(dir, "pr", "list", "--repo=" + repository, "--head=" + head, "--base=" + base,
        "--state=all", "--limit=30", "--json=" + FIELDS);
    if (!list.isArray()) throw invalid();
    Pull latest = null;
    for (JsonNode item : list) {
      if (item.path("isCrossRepository").booleanValue(true) || !head.equals(item.path("headRefName").stringValue(""))) {
        continue;
      }
      int number = item.path("number").intValue(0);
      String url = "https://" + repository + "/pull/" + number;
      if (!base.equals(item.path("baseRefName").stringValue(""))) continue;
      String sha = item.path("headRefOid").stringValue("");
      if (number < 1 || !item.path("number").isInt() || !url.equalsIgnoreCase(item.path("url").stringValue(""))
          || !item.path("isDraft").isBoolean() || !SHA.matcher(sha).matches()) throw invalid();
      String state = switch (item.path("state").stringValue("")) {
        case "OPEN" -> PullState.OPEN;
        case "MERGED" -> PullState.MERGED;
        case "CLOSED" -> PullState.CLOSED;
        default -> throw invalid();
      };
      Pull pull = new Pull(url, number, state, base, sha, item.path("isDraft").booleanValue());
      if (PullState.OPEN.equals(state)) return Optional.of(pull);
      if (latest == null || number > latest.number()) latest = pull;
    }
    return Optional.ofNullable(latest);
  }

  /** Re-read the confirmed pull and make GitHub reject a head that changes between the read and the merge. */
  public void merge(Path dir, Remote origin, String head, Pull expected) throws GitException {
    Pull pull = find(dir, origin, head, expected.base()).orElse(null);
    if (pull == null || !pull.equals(expected) || pull.draft() || !PullState.OPEN.equals(pull.state())) {
      throw new GitException("The pull request changed or is no longer ready. Refresh it before merging.");
    }
    JsonNode result = call(dir, "api", "--hostname=" + origin.host(),
        "repos/" + origin.owner() + "/" + origin.repo() + "/pulls/" + pull.number() + "/merge",
        "--method=PUT", "-f", "sha=" + pull.headSha());
    if (!result.path("merged").booleanValue(false)) {
      throw new GitException("GitHub did not confirm the merge. Refresh the pull request and check its requirements.");
    }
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

  private JsonNode call(Path dir, String... args) throws GitException {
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
