package com.gaterook.core.development.internal.git;

import com.gaterook.core.development.internal.git.GitRunner.GitException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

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
  /** The longest compare address the desktop app opens. */
  static final int MAX_URL = 8192;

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
      throw new GitException("The GitHub CLI could not open the pull request: " + r.problem());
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
