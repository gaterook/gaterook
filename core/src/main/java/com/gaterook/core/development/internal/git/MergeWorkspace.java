package com.gaterook.core.development.internal.git;

import com.gaterook.core.development.internal.git.GitRunner.GitException;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** One detached checkout of all the local merges approved for a single target. */
public final class MergeWorkspace implements AutoCloseable {

  public record Source(String issue, String branch, String sha) {}

  private final GitRunner git;
  private final Worktrees trees;
  private final Changes changes;
  private final Path project;
  private final String target;
  private final String targetSha;
  private final List<Source> sources;
  private final Path path;
  private final Object identity;
  private final String sha;
  private boolean closed;

  /** Build the merge commits among Git's objects. Never stage intermediate results in a task or target checkout. */
  public static MergeWorkspace prepare(GitRunner git, Path project, Path scratch, String target, String targetSha,
      List<Source> sources) throws GitException {
    try {
      return new MergeWorkspace(git, project, scratch, target, targetSha, List.copyOf(sources));
    } catch (IOException e) {
      throw new GitException("Could not prepare the merge checkout: " + e.getMessage());
    }
  }

  private MergeWorkspace(GitRunner git, Path project, Path scratch, String target, String targetSha,
      List<Source> sources) throws GitException, IOException {
    this.git = git;
    this.trees = new Worktrees(git);
    this.changes = new Changes(git);
    this.project = trees.recordedProject(project);
    this.target = target;
    this.targetSha = targetSha;
    this.sources = sources;
    Worktrees.canonicalDirectory(scratch);
    if (scratch.startsWith(project) || sources.isEmpty() || !Worktrees.validRunBranch(target)) {
      throw new GitException("Choose task branches and a local target with a scratchpad outside the project.");
    }
    Set<String> branches = new HashSet<>();
    branches.add(target);
    for (Source source : sources) {
      if (!Worktrees.validRunBranch(source.branch()) || !branches.add(source.branch()) || source.issue() == null
          || source.issue().chars().anyMatch(Character::isISOControl)) {
        throw new GitException("The merge needs distinct task branches and a valid issue for each one.");
      }
    }
    Path common = trees.commonDir(project);
    Worktrees.checkMetadataPath(common, "worktrees");
    Path noHooks = common.resolve("HEAD");
    if (!Files.isRegularFile(noHooks, LinkOption.NOFOLLOW_LINKS)) {
      throw new GitException("The Git repository has no regular HEAD file.");
    }
    changes.checkNativeGit(project, List.of(project.resolve(Worktrees.FOLDER), scratch));
    if (!ready()) throw changed();
    String previous = targetSha;
    for (Source source : sources) {
      if (changes.contains(project, previous, source.sha())) continue;
      String tree = changes.plannedMerge(project, previous, source.sha(), source.branch());
      previous = changes.mergeCommit(project, tree, previous, source.sha(),
          "Merge branch '" + source.branch() + "' into " + target + " (" + source.issue() + ")");
    }
    if (previous.equals(targetSha)) throw new GitException(target + " already contains the selected changes.");
    sha = previous;
    path = Files.createTempDirectory(scratch, "merge-");
    identity = identity(path);
    try {
      GitRunner.Result added = git.run(project, GitRunner.FETCH_TIMEOUT, Worktrees.REAL_HISTORY, "--no-replace-objects",
          "-c", "core.hooksPath=" + noHooks, "worktree", "add", "--detach", path.toString(), sha);
      if (!added.ok()) throw new GitException("Git could not check out the combined merge: " + added.problem());
      if (!current()) throw changed();
    } catch (GitException | RuntimeException e) {
      try {
        if (Files.exists(path.resolve(".git"), LinkOption.NOFOLLOW_LINKS)) close();
        else if (Files.exists(path, LinkOption.NOFOLLOW_LINKS) && identity.equals(identity(path))) {
          Files.delete(path); // Git may leave the reserved empty folder on failure.
        }
      } catch (GitException | IOException cleanup) {
        e.addSuppressed(cleanup);
      }
      throw e;
    }
  }

  public Path path() { return path; }
  public String sha() { return sha; }

  /** A prepared result remains usable only on the reviewed inputs and a clean, detached test checkout. */
  public synchronized boolean current() throws GitException {
    if (closed) return false;
    verifyCheckout();
    return git.run(path, "symbolic-ref", "--quiet", "HEAD").exit() == 1
        && sha.equals(changes.sha(path, "HEAD")) && clean(path) && ready();
  }

  public boolean landed() throws GitException {
    return trees.containsOnTaskBranch(trees.recordedProject(project), target, sha);
  }

  /** The coordinator calls this only on successful checks of this exact commit. Never rebuild on a moved tip. */
  public synchronized void land() throws GitException {
    if (!current()) throw changed();
    try {
      changes.moveMerge(project, target, targetSha, sha, path.getParent());
    } catch (Changes.Stale e) {
      throw changed();
    }
  }

  private boolean ready() throws GitException {
    Map<String, String> tips = trees.localReviewBranches(project, null);
    if (targetSha == null || !targetSha.equals(tips.get(target))) return false;
    for (Source source : sources) {
      if (source.sha() == null || !source.sha().equals(tips.get(source.branch()))) return false;
    }
    Path checkout = trees.checkedOut(project, target);
    if (checkout == null) return true;
    if (!trees.commonDir(project).equals(trees.commonDir(trees.recordedProject(checkout)))) return false;
    GitRunner.Result branch = git.run(checkout, "symbolic-ref", "--quiet", "--no-recurse", "HEAD");
    return branch.ok() && branch.line().equals("refs/heads/" + target) && clean(checkout);
  }

  private GitException changed() {
    return new GitException("Check the reviewed branches and finish any pending changes or Git operation in "
        + target + " before merging.");
  }

  /** Ignore untracked build output. A staged change is dirty even if the file on disk matches HEAD. */
  private boolean clean(Path checkout) throws GitException {
    if (operationPending(git, checkout)) return false;
    GitRunner.Result status = git.run(checkout, "--no-replace-objects", "--no-optional-locks", "-c",
        "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=none");
    return status.ok() && !status.cut() && status.out().isEmpty();
  }

  public static boolean operationPending(GitRunner git, Path checkout) throws GitException {
    GitRunner.Result dir = git.run(checkout, "rev-parse", "--absolute-git-dir");
    if (!dir.ok() || dir.cut() || dir.line().isEmpty()) return true;
    for (String marker : List.of("MERGE_HEAD", "MERGE_AUTOSTASH", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply",
        "rebase-merge", "sequencer", "BISECT_START", "index.lock")) {
      if (!Files.notExists(Path.of(dir.line()).resolve(marker), LinkOption.NOFOLLOW_LINKS)) return true;
    }
    return false;
  }

  private void verifyCheckout() throws GitException {
    trees.checkIn(trees.recordedProject(project), path, path.getParent(), null);
    if (!identity.equals(identity(path))) throw new GitException("The temporary merge checkout was replaced.");
  }

  private static Object identity(Path path) throws GitException {
    try {
      BasicFileAttributes attrs = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
      return attrs.fileKey() != null ? attrs.fileKey() : attrs.creationTime();
    } catch (IOException e) {
      throw new GitException("Could not verify the temporary merge checkout.");
    }
  }

  @Override
  public synchronized void close() throws GitException {
    if (closed) return;
    // An interrupted wait for the agent must not prevent Git from removing this group's index.
    boolean interrupted = Thread.interrupted();
    try {
      verifyCheckout();
      trees.removeIn(project, path, path.getParent());
      closed = true;
    } finally {
      if (interrupted) Thread.currentThread().interrupt();
    }
  }
}
