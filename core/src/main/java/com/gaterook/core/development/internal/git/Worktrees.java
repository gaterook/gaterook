package com.gaterook.core.development.internal.git;

import com.gaterook.core.development.BranchTip;
import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.platform.Ids;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;
import java.util.function.BinaryOperator;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * The git worktree of a run: {@code <project>/.worktrees/<slug>-<suffix>} on a new branch from the
 * project's base branch, fetched from {@code origin} first. {@code .worktrees/} goes into the repository's own
 * {@code info/exclude}, never into a {@code .gitignore} the project shares. Nothing is made through a link: a
 * {@code .worktrees} that is a link is refused, and only a worktree under {@code .worktrees} whose {@code .git} file
 * points at this project's repository is ever removed.
 */
public final class Worktrees {

  /** The folder of the worktrees, in the project's top folder. */
  public static final String FOLDER = ".worktrees";
  /** The prefix of generated branch names. */
  public static final String BRANCH_PREFIX = "gaterook/";

  private static final Pattern BRANCH = Pattern.compile("[A-Za-z0-9._/-]{1,255}");
  private static final int MAX_SLUG = 60;
  private static final Pattern RUN_BRANCH = Pattern.compile(BRANCH_PREFIX + "([a-z0-9][a-z0-9-]{0,59})-[a-z0-9]{4}");

  /** A worktree made for a run, the commit it starts from and what the person should know. */
  public record Created(Path worktree, String branch, String baseBranch, String baseSha, List<String> warnings) {

    public Created {
      warnings = List.copyOf(warnings);
    }
  }

  private final GitRunner git;

  public Worktrees(GitRunner git) {
    this.git = git;
  }

  /** {@code pay-311} for {@code PAY-311}, {@code acme-api-12} for {@code acme/api#12}: a folder and branch name. */
  public static String slug(String issueKey) {
    String s = (issueKey == null ? "" : issueKey).toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]+", "-")
        .replaceAll("^-+|-+$", "");
    if (s.length() > MAX_SLUG) {
      s = s.substring(0, MAX_SLUG).replaceAll("-+$", "");
    }
    return s.isEmpty() ? "issue" : s;
  }

  /** The branch shown in the preview, with a new four-character suffix for each run. */
  public static String suggestBranch(String issueKey) {
    String random = Ids.next("wt_");
    return BRANCH_PREFIX + slug(issueKey) + "-" + random.substring(random.length() - 4);
  }

  /** A branch name git takes, within a plain character set, that can't be read as an option. */
  public static boolean validBranch(String name) {
    return name != null && BRANCH.matcher(name).matches() && !name.startsWith("-") && !name.startsWith("/")
        && !name.endsWith("/") && !name.endsWith(".") && !name.endsWith(".lock") && !name.contains("..")
        && !name.contains("//") && !name.contains("/.") && !name.contains(".lock/") && !name.startsWith(".");
  }

  /** A short branch name for a new worktree, distinct from HEAD and a fully qualified reference. */
  public static boolean validRunBranch(String name) {
    return validBranch(name) && !name.equalsIgnoreCase("HEAD") && !name.regionMatches(true, 0, "refs/", 0, 5);
  }

  /**
   * The project's folder as git knows it: its real path, which must be the top folder of a repository.
   *
   * @throws GitException when it isn't a folder, a repository, or its top folder
   */
  public Path project(Path folder) throws GitException {
    Path real;
    try {
      real = folder.toRealPath();
    } catch (IOException e) {
      throw new GitException(folder + " is not there any more. Choose the project's folder again.");
    }
    if (!Files.isDirectory(real)) {
      throw new GitException(real + " is not a folder.");
    }
    GitRunner.Result top = git.run(real, "rev-parse", "--show-toplevel");
    if (!top.ok()) {
      throw new GitException(real + " is not a git repository.");
    }
    Path root;
    try {
      root = Path.of(top.line()).toRealPath();
    } catch (IOException | RuntimeException e) {
      throw new GitException(real + " is not a git repository.");
    }
    if (!root.equals(real)) {
      throw new GitException(real + " is inside the repository " + root + ": choose its top folder for the project.");
    }
    return real;
  }

  /** Verify a saved canonical path before inspecting git metadata or preparing a worktree there. */
  public Path recordedProject(Path folder) throws GitException {
    try {
      if (!folder.toRealPath().equals(folder)) {
        throw new GitException("The project folder now resolves elsewhere. Choose the folder again.");
      }
    } catch (IOException e) {
      throw new GitException("The project folder is no longer available. Choose the folder again.");
    }
    return project(folder);
  }

  /**
   * The branch work starts from when none is set, as {@link #branches} proposes it; {@code main} in a repository
   * without branches.
   */
  public String defaultBranch(Path project) throws GitException {
    return Objects.requireNonNullElse(branches(project).defaultBranch(), "main");
  }

  /** The branch {@code ref} names, without {@code prefix}; empty when it names none git takes. */
  private String symbolic(Path root, String ref, String prefix) throws GitException {
    GitRunner.Result r = git.run(root, "symbolic-ref", "--quiet", "--short", ref);
    String name = r.ok() && r.line().startsWith(prefix) ? r.line().substring(prefix.length()) : "";
    return validBranch(name) ? name : "";
  }

  /** The local and origin-tracking branches a run can start from, without contacting the remote. */
  public record Branches(List<String> branches, String defaultBranch) {}

  /** Offer just the preferred origin-tracking tip for new PRs, independently of the local task base. */
  public Map<String, String> reviewBranches(Path worktree, String runBranch) throws GitException {
    String prefix = "refs/remotes/origin/";
    Map<String, String> tips = reviewBranches(worktree, runBranch, prefix, List.of("main", "master"));
    if (tips.size() < 2) return tips;
    GitRunner.Result head = git.run(worktree, "symbolic-ref", "--quiet", "--no-recurse", prefix + "HEAD");
    String branch = head.ok() && head.line().equals(prefix + "master") ? "master" : "main";
    return Map.of(branch, tips.get(branch));
  }

  /** Exact local tips the person can select for a merge, including branches checked out in another worktree. */
  public Map<String, String> localReviewBranches(Path worktree, String runBranch) throws GitException {
    return reviewBranches(worktree, runBranch, "refs/heads/", List.of());
  }

  static final String BASE_REF = "refs/worktree/gaterook-base";
  /** History as its commits record it: no graft file makes one up. Replace refs need --no-replace-objects too. */
  static final Map<String, String> REAL_HISTORY = Map.of("GIT_GRAFT_FILE",
      java.io.File.separatorChar == '\\' ? "NUL" : "/dev/null");
  private record Tracking(String name, String head) {}

  private Tracking localTracking(Path tree, String branch) throws GitException {
    String ref = "refs/heads/" + branch;
    String format = "%(refname)%09%(HEAD)%09%(objectname)%09%(objecttype)%09%(symref)%09"
        + "%(upstream:remotename)%09%(upstream)";
    GitRunner.Result task = git.run(tree, "--no-replace-objects", "for-each-ref", "--format=" + format, ref);
    if (!task.ok() || task.cut()) throw new GitException("Could not read the task branch's upstream.");
    String[] fields = task.out().lines().findFirst().orElse("").split("\t", -1);
    if (fields.length != 7 || !fields[0].equals(ref) || !fields[1].equals("*") || !fields[3].equals("commit")
        || !fields[4].isEmpty()) return null;
    GitRunner.Result marker = git.run(tree, "symbolic-ref", "--quiet", "--no-recurse", BASE_REF);
    String target;
    if (marker.ok()) {
      target = marker.line();
    } else {
      if (marker.exit() != 1 || !marker.err().isBlank()) throw new GitException("Could not verify the worktree base ref.");
      if (!fields[5].equals(".") || !fields[6].startsWith("refs/heads/")) return null;
      // A direct object in the marker is invalid. Only a missing marker falls back to the branch's local upstream.
      GitRunner.Result direct = git.run(tree, "show-ref", "--verify", "--quiet", BASE_REF);
      if (direct.exit() != 1 || !direct.err().isBlank()) return null;
      target = fields[6];
    }
    if (!target.startsWith("refs/heads/")) return null;
    String name = target.substring("refs/heads/".length());
    return validRunBranch(name) && !name.equals(branch) ? new Tracking(name, fields[2]) : null;
  }

  /** A manual merge from another source preserves the base explicitly named in the task's Git configuration. */
  public boolean tracksAnotherBase(Path tree, String branch, String source) throws GitException {
    Tracking tracking = localTracking(tree, branch);
    return tracking != null && !tracking.name().equals(source);
  }

  /** The task branch's explicitly configured local upstream, once this checkout contains its commit. */
  public BranchTip appliedLocalUpstream(Path tree, String branch) throws GitException {
    Tracking tracking = localTracking(tree, branch);
    if (tracking == null) return null;
    String ref = "refs/heads/" + tracking.name();
    GitRunner.Result base = git.run(tree, GitRunner.TIMEOUT, REAL_HISTORY, "--no-replace-objects", "for-each-ref", "--merged=" + tracking.head(),
        "--format=%(refname)%09%(objectname)%09%(objecttype)%09%(symref)", ref);
    if (!base.ok() || base.cut()) throw new GitException("Could not verify the local upstream against the task commit.");
    String[] found = base.out().lines().findFirst().orElse("").split("\t", -1);
    return found.length == 4 && found[0].equals(ref) && found[2].equals("commit") && found[3].isEmpty()
        ? new BranchTip(tracking.name(), found[1]) : null;
  }

  /** Whether the named task branch holds a previously recorded commit, irrespective of the current checkout. */
  public boolean containsOnTaskBranch(Path tree, String branch, String sha) throws GitException {
    String ref = "refs/heads/" + branch;
    GitRunner.Result r = git.run(tree, GitRunner.TIMEOUT, REAL_HISTORY, "--no-replace-objects", "for-each-ref", "--contains=" + sha,
        "--format=%(objecttype) %(symref) %(refname)", ref);
    if (!r.ok() || r.cut()) throw new GitException("Could not verify the task branch's merge.");
    return r.out().lines().anyMatch(line -> line.equals("commit  " + ref));
  }

  private Map<String, String> reviewBranches(Path worktree, String runBranch, String prefix, List<String> names)
      throws GitException {
    List<String> args = new ArrayList<>(List.of("--no-replace-objects", "for-each-ref", "--sort=refname",
        "--sort=-committerdate", "--format=%(refname) %(objecttype) %(objectname) %(symref)"));
    if (names.isEmpty()) args.add(prefix);
    else names.forEach(name -> args.add(prefix + name));
    GitRunner.Result refs = git.run(worktree, args.toArray(String[]::new));
    if (!refs.ok() || refs.cut()) {
      throw new GitException("Could not list the target branches for review.");
    }
    Map<String, String> branches = new LinkedHashMap<>();
    Map<String, String> prefixed = new LinkedHashMap<>();
    for (String line : refs.out().lines().toList()) {
      String[] fields = line.split(" ", -1);
      if (fields.length != 4 || !fields[0].startsWith(prefix) || !fields[1].equals("commit")
          || !fields[3].isEmpty()) continue;
      String name = fields[0].substring(prefix.length());
      // for-each-ref also returns descendants of a requested ref, e.g. main/next.
      if (!names.isEmpty() && !names.contains(name)) continue;
      if (!validRunBranch(name) || name.equals(runBranch)) continue;
      (name.contains("/") ? prefixed : branches).put(name, fields[2]);
    }
    branches.putAll(prefixed);
    return branches;
  }

  public Branches branches(Path folder) throws GitException {
    Path root = recordedProject(folder);
    var days = branchDays(root);
    if (days.isEmpty()) return new Branches(List.of(), null);
    // git-flow's develop first: there work starts from it, and main only takes releases, so it lags develop.
    List<String> primary = List.of("develop", symbolic(root, "refs/remotes/origin/HEAD", "origin/"), "main", "master");
    // Resolve the default before ranking the menu: its last fallback is still the first name alphabetically.
    String preferred = Stream.concat(primary.stream(), Stream.of(symbolic(root, "HEAD", "")))
        .filter(days::containsKey).findFirst().orElse(days.firstKey());

    List<String> choices = new ArrayList<>(days.size());
    for (String name : primary) {
      if (!name.startsWith("dependabot/") && !name.startsWith("renovate/") && days.remove(name) != null) {
        choices.add(name);
      }
    }
    // Stable sorting keeps the map's alphabetical order for names of equal length on the same day.
    days.entrySet().stream()
        .sorted(Map.Entry.<String, String>comparingByValue().reversed().thenComparingInt(e -> e.getKey().length()))
        .map(Map.Entry::getKey).forEachOrdered(choices::add);
    return new Branches(List.copyOf(choices), preferred);
  }

  /** Latest local calendar day of either tip for each branch, in Git's sortable YYYY-MM-DD format. */
  private TreeMap<String, String> branchDays(Path root) throws GitException {
    String format = "--format=%(refname)%09%(symref)";
    GitRunner.Result refs = git.run(root, GitRunner.TIMEOUT, Map.of("GIT_NO_LAZY_FETCH", "1"), "--no-replace-objects",
        "for-each-ref", format + "%09%(committerdate:short-local)", "refs/heads/", "refs/remotes/origin/");
    if (!refs.ok() || refs.cut()) {
      // Missing commit objects or the extra date bytes must not make an otherwise readable list unavailable.
      refs = git.run(root, "for-each-ref", format, "refs/heads/", "refs/remotes/origin/");
    }
    if (!refs.ok() || refs.cut()) {
      throw new GitException("Could not list the repository's branches: " + (refs.cut() ? "too many references."
          : refs.problem()));
    }
    TreeMap<String, String> days = new TreeMap<>();
    for (String line : refs.out().lines().toList()) {
      // Direct refs have an empty symref field. In particular origin/HEAD is an alias, not a branch.
      String[] fields = line.split("\t", -1);
      if (fields.length < 2 || !fields[1].isEmpty()) continue;
      String ref = fields[0];
      String name = ref.startsWith("refs/heads/") ? ref.substring("refs/heads/".length())
          : ref.substring("refs/remotes/origin/".length());
      if (validBranch(name)) {
        days.merge(name, fields.length > 2 ? fields[2] : "", BinaryOperator.maxBy(Comparator.naturalOrder()));
      }
    }
    return days;
  }

  /** A directory or branch was taken before the run could claim it. */
  public static final class NameTaken extends GitException {
    private final boolean branch;

    private NameTaken(String name, boolean branch) {
      super((branch ? "The branch " : "The worktree directory ") + name + " is already in use.");
      this.branch = branch;
    }

    public boolean isBranch() {
      return branch;
    }
  }

  /** The issue-key portion of a proposed branch, after checking the complete name. */
  public static String issueSlug(String branch) throws GitException {
    Matcher proposal = RUN_BRANCH.matcher(branch == null ? "" : branch);
    if (!proposal.matches()) {
      throw new GitException("The proposed run branch " + branch + " is invalid.");
    }
    return proposal.group(1);
  }

  /** A second checkout of the same git repository needs its own ref while retaining the task's suffix. */
  public static String memberBranch(String branch, int occurrence) throws GitException {
    String slug = issueSlug(branch);
    String index = "-" + occurrence;
    String stem = slug.substring(0, Math.min(slug.length(), MAX_SLUG - index.length())).replaceAll("-+$", "");
    return BRANCH_PREFIX + stem + index + branch.substring(branch.lastIndexOf('-'));
  }

  /** Create a single repository's worktree at the exact proposed branch and directory. */
  public Created create(Path project, String baseBranch, String branch) throws GitException {
    return create(project, baseBranch, branch, branch);
  }

  public Created create(Path project, String baseBranch, String branch, String proposedBranch) throws GitException {
    issueSlug(proposedBranch);
    Path root = project(project);
    return createIn(root, baseBranch, branch, worktreesFolder(root), proposedBranch.substring(BRANCH_PREFIX.length()));
  }

  /** An empty, exclusive workspace under the first repository's ignored worktrees folder. */
  public Path workspace(Path primary, String branch) throws GitException {
    issueSlug(branch);
    Path parent = worktreesFolder(recordedProject(primary));
    return reserve(parent.resolve(branch.substring(BRANCH_PREFIX.length())));
  }

  // Git accepts an existing empty directory, so claim the directory before invoking it.
  private static Path reserve(Path path) throws GitException {
    try {
      return Files.createDirectory(path);
    } catch (FileAlreadyExistsException e) {
      throw new NameTaken(path.toString(), false);
    } catch (IOException e) {
      throw new GitException("GateRook could not create " + path + ": " + e.getMessage());
    }
  }

  /** Create a worktree at a server-generated directory name, independently of its Git branch name. */
  public Created createIn(Path root, String baseBranch, String branch, Path folder, String directory) throws GitException {
    recordedProject(root);
    if (!validRunBranch(branch)) {
      throw new GitException("Choose a valid new Git branch name.");
    }
    if (directory == null || !directory.matches("[a-z0-9][a-z0-9-]{0,79}")) {
      throw new GitException("Invalid repository folder in the run workspace.");
    }
    canonicalDirectory(folder);
    if (!validBranch(baseBranch)) {
      throw new GitException("The base branch " + baseBranch + " is not a branch name git takes.");
    }
    List<String> warnings = new ArrayList<>();
    Path common = commonDir(root);
    checkMetadataPath(common, "worktrees");
    checkMetadataPath(common, "logs/HEAD");
    checkMetadataPath(common, "refs/heads/" + branch);
    checkMetadataPath(common, "logs/refs/heads/" + branch);
    checkMetadataPath(common, "refs/remotes/origin/" + baseBranch);
    checkMetadataPath(common, "logs/refs/remotes/origin/" + baseBranch);
    if (folder.startsWith(root.resolve(FOLDER))) {
      exclude(common, warnings);
    }
    if (branch.equals(baseBranch) || branchExists(root, branch) || refExists(root, "refs/remotes/origin/" + branch)) {
      throw new NameTaken(branch, true);
    }
    // A regular file cannot contain executable hooks. Preparing a task must not run a project checkout hook.
    Path noHooks = common.resolve("HEAD");
    if (!Files.isRegularFile(noHooks, LinkOption.NOFOLLOW_LINKS)) {
      throw new GitException("The Git repository has no regular HEAD file.");
    }
    String start = startPoint(root, baseBranch, warnings);
    Path worktree = reserve(folder.resolve(directory));
    GitRunner.Result added = git.run(root, GitRunner.FETCH_TIMEOUT, Map.of("LC_ALL", "C"),
        "-c", "core.hooksPath=" + noHooks, "worktree", "add",
        "--no-track", "-b", branch, worktree.toString(), start);
    if (!added.ok()) {
      if (Files.isDirectory(worktree, LinkOption.NOFOLLOW_LINKS)) {
        try {
          Files.delete(worktree);
        } catch (IOException ignored) {
          // Git can leave a partial checkout on failure. Keep those files available for inspection.
        }
      }
      if (added.problem().equals("fatal: a branch named '" + branch + "' already exists")
          || added.problem().equals("fatal: cannot lock ref 'refs/heads/" + branch + "': reference already exists")) {
        throw new NameTaken(branch, true);
      }
      throw new GitException("git could not make the worktree: " + added.problem());
    }
    Path real;
    try {
      real = worktree.toRealPath();
    } catch (IOException e) {
      throw new GitException("The worktree " + worktree + " is not there after git made it.");
    }
    if (!real.equals(worktree)) {
      throw new GitException("The worktree " + worktree + " resolves elsewhere; it is not used.");
    }
    GitRunner.Result sha = git.run(real, "rev-parse", "HEAD");
    if (!sha.ok()) {
      throw new GitException("The worktree has no commit: " + sha.problem());
    }
    return new Created(real, branch, baseBranch, sha.line(), warnings);
  }

  /** Never advance a branch checked out twice. Updating one checkout would leave the other's index behind. */
  public Path checkedOut(Path worktree, String branch) throws GitException {
    GitRunner.Result list = git.run(worktree, "worktree", "list", "--porcelain", "-z");
    if (!list.ok() || list.cut()) {
      throw new GitException("Git could not list the repository's worktrees: " + list.problem());
    }
    String path = null;
    Path found = null;
    for (String line : list.out().split("\0", -1)) {
      if (line.startsWith("worktree ")) {
        path = line.substring("worktree ".length());
      } else if (path != null && line.equals("branch refs/heads/" + branch)) {
        if (found != null) {
          throw new GitException(branch + " is checked out in multiple worktrees. Release the extra checkouts "
              + "before merging so every index stays in sync.");
        }
        found = Path.of(path);
      }
    }
    // A rebase temporarily detaches HEAD. Git then omits the branch from both this list and %(worktreepath).
    if (list.out().contains("\0detached\0")) {
      Path common = commonDir(worktree);
      checkDetachedOperation(common, branch);
      Path records = common.resolve("worktrees");
      if (Files.isDirectory(records, LinkOption.NOFOLLOW_LINKS)) {
        try (var dirs = Files.newDirectoryStream(records)) {
          for (Path dir : dirs) {
            if (Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)) checkDetachedOperation(dir, branch);
          }
        } catch (IOException e) {
          throw new GitException("Could not check worktrees for a pending operation on " + branch + ".");
        }
      }
    }
    return found;
  }

  private static void checkDetachedOperation(Path dir, String branch) throws GitException {
    String ref = "refs/heads/" + branch;
    if (ref.equals(oneLine(dir.resolve("rebase-merge/head-name")))
        || ref.equals(oneLine(dir.resolve("rebase-apply/head-name")))
        || branch.equals(oneLine(dir.resolve("BISECT_START")))) {
      throw new GitException("Finish the rebase or bisect of " + branch + " before merging.");
    }
  }

  /**
   * Removes the worktree of a run with whatever changes it has: only {@code <project>/.worktrees/<name>}, not a link,
   * whose {@code .git} file points at a worktree record of this project's repository.
   */
  public void remove(Path project, Path worktree) throws GitException {
    Path root = project(project);
    removeIn(root, worktree, root.resolve(FOLDER));
  }

  public void removeIn(Path root, Path worktree, Path folder) throws GitException {
    if (Files.isSymbolicLink(folder)) {
      throw new GitException(folder + " is a link; GateRook removes nothing through it.");
    }
    Path w = worktree.toAbsolutePath().normalize();
    if (w.getParent() == null || !w.getParent().equals(folder)) {
      throw new GitException(worktree + " is not a worktree in " + folder + "; GateRook leaves it alone.");
    }
    if (!Files.exists(w, LinkOption.NOFOLLOW_LINKS)) {
      if (!folder.equals(root.resolve(FOLDER))) {
        throw new GitException("The worktree " + w + " disappeared before removal. Check it and retry.");
      }
      git.run(root, "worktree", "prune");
      return;
    }
    if (Files.isSymbolicLink(w) || !Files.isDirectory(w, LinkOption.NOFOLLOW_LINKS)) {
      throw new GitException(w + " is not a worktree folder; GateRook leaves it alone.");
    }
    if (!pointsAt(w, commonDir(root))) {
      throw new GitException(w + " is not a worktree of " + root + "; GateRook leaves it alone.");
    }
    GitRunner.Result removed = git.run(root, "worktree", "remove", "--force", w.toString());
    if (!removed.ok()) {
      throw new GitException("git could not remove the worktree: " + removed.problem());
    }
  }

  /** Remove the recorded worktree and its checked-out branch together, after verifying both still belong to the run. */
  public void discard(Path root, Path worktree, Path folder, String branch) throws GitException {
    if (!validRunBranch(branch)) {
      throw new GitException(branch + " is not a branch GateRook made; GateRook leaves it alone.");
    }
    recordedProject(root);
    checkIn(root, worktree, folder, branch);
    removeIn(root, worktree, folder);
    GitRunner.Result deleted = git.run(root, "branch", "-D", "--", branch);
    if (!deleted.ok()) {
      throw new GitException("git could not delete the branch " + branch + ": " + deleted.problem());
    }
  }

  public boolean branchExists(Path root, String branch) throws GitException {
    return refExists(root, "refs/heads/" + branch);
  }

  private boolean refExists(Path root, String name) throws GitException {
    GitRunner.Result ref = git.run(root, "show-ref", "--verify", "--quiet", name);
    if (ref.exit() == 1) {
      return false;
    }
    if (!ref.ok()) {
      throw new GitException("Could not check " + name + ": " + ref.problem());
    }
    return true;
  }

  /**
   * Checks, before GateRook writes with git in a run's worktree or the desktop app opens it, that it is still the
   * run's: a real folder {@code <project>/.worktrees/<name>}, with no link on the way and at the path GateRook
   * recorded, whose {@code .git} file names a worktree record of the project's repository,
   * a record whose {@code commondir} is that repository and whose {@code gitdir} is this worktree, and, when
   * {@code branch} is given, checked out on that branch. Anything that writes in the worktree (the agent included)
   * could have changed these, and git would then write somewhere else.
   *
   * @throws GitException saying what changed
   */
  public void check(Path project, Path worktree, String branch) throws GitException {
    Path root = project(project);
    checkIn(root, worktree, root.resolve(FOLDER), branch);
  }

  public void checkIn(Path root, Path worktree, Path folder, String branch) throws GitException {
    Path w = worktree.toAbsolutePath().normalize();
    if (Files.isSymbolicLink(folder) || w.getParent() == null || !w.getParent().equals(folder)
        || Files.isSymbolicLink(w) || !Files.isDirectory(w, LinkOption.NOFOLLOW_LINKS)) {
      throw new GitException("The worktree " + w + " is no longer a folder in " + folder + ".");
    }
    try {
      if (!w.toRealPath().equals(w)) {
        throw new GitException("The worktree " + w + " resolves to another folder now; GateRook doesn't use it.");
      }
    } catch (IOException e) {
      throw new GitException("The worktree " + w + " is not there any more.");
    }
    Path common = commonDir(root);
    Path record = record(w);
    if (record == null) {
      throw new GitException(w.resolve(".git") + " is no longer the file git made for this worktree.");
    }
    if (!common.resolve("worktrees").equals(record.getParent())) {
      throw new GitException(w.resolve(".git") + " now points at " + record + ", not at a worktree of " + root + ".");
    }
    Path named = named(record, record.resolve("commondir"));
    if (!common.equals(named)) {
      throw new GitException("The worktree record " + record + " now names " + (named == null ? "nothing"
          : named.toString()) + " as its repository, not " + common + ".");
    }
    Path back = named(record, record.resolve("gitdir"));
    if (back == null || !back.equals(w.resolve(".git"))) {
      throw new GitException("The worktree record " + record + " belongs to " + (back == null ? "no worktree"
          : back.getParent().toString()) + ", not to " + w + ".");
    }
    if (branch != null) {
      GitRunner.Result head = git.run(w, "symbolic-ref", "--quiet", "HEAD");
      if (!head.ok() || !head.line().equals("refs/heads/" + branch)) {
        throw new GitException("The worktree is on " + (head.ok() ? head.line().replaceFirst("^refs/heads/", "")
            : "a detached commit") + " now, not on the run's branch " + branch + ". Switch it back to " + branch
            + " first.");
      }
    }
  }

  public static void canonicalDirectory(Path folder) throws GitException {
    try {
      if (Files.isDirectory(folder, LinkOption.NOFOLLOW_LINKS) && folder.equals(folder.toRealPath())) {
        return;
      }
    } catch (IOException ignored) {
      // Missing, inaccessible, or redirected.
    }
    throw new GitException("The run workspace " + folder + " no longer identifies its original folder.");
  }

  /** Whether {@code <worktree>/.git} is a plain file naming a worktree record of the repository at {@code common}. */
  static boolean pointsAt(Path worktree, Path common) {
    Path record = record(worktree);
    return record != null && common.resolve("worktrees").equals(record.getParent());
  }

  /** The worktree record {@code <worktree>/.git} names, real, or {@code null} when it isn't a plain gitdir file. */
  private static Path record(Path worktree) {
    String text = oneLine(worktree.resolve(".git"));
    return text == null || !text.startsWith("gitdir:") ? null
        : real(worktree, text.substring("gitdir:".length()).strip());
  }

  /** The real path a one-line file names, relative to {@code base}; {@code null} when it can't be read or isn't. */
  private static Path named(Path base, Path file) {
    String text = oneLine(file);
    return text == null ? null : real(base, text);
  }

  /** The text of a small plain file of one line, stripped; {@code null} for anything else. */
  private static String oneLine(Path file) {
    try {
      if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS) || Files.size(file) > 4096) {
        return null;
      }
      String text = Files.readString(file, StandardCharsets.UTF_8).strip();
      return text.isEmpty() || text.contains("\n") ? null : text;
    } catch (IOException | RuntimeException e) {
      return null;
    }
  }

  private static Path real(Path base, String path) {
    try {
      return base.resolve(path).normalize().toRealPath();
    } catch (IOException | RuntimeException e) {
      return null;
    }
  }

  /** Do not create refs, reflogs or linked worktrees through repository-controlled symbolic links. */
  static void checkMetadataPath(Path common, String relative) throws GitException {
    Path current = common;
    for (Path component : Path.of(relative)) {
      current = current.resolve(component);
      if (Files.isSymbolicLink(current)) {
        throw new GitException("The Git metadata path " + current + " is a symbolic link.");
      }
    }
  }

  /** The repository's own folder ({@code .git} of the main worktree), real. */
  public Path commonDir(Path root) throws GitException {
    Path dotGit = root.resolve(".git");
    if (Files.isSymbolicLink(dotGit) || Files.isDirectory(dotGit, LinkOption.NOFOLLOW_LINKS)
        && Files.exists(dotGit.resolve("commondir"), LinkOption.NOFOLLOW_LINKS)) {
      throw new GitException("The project Git directory redirects to another repository. Check its metadata before starting a task.");
    }
    GitRunner.Result r = git.run(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (!r.ok()) {
      throw new GitException("git could not find the repository of " + root + ": " + r.problem());
    }
    try {
      return Path.of(r.line()).toRealPath();
    } catch (IOException | RuntimeException e) {
      throw new GitException("git could not find the repository of " + root + ".");
    }
  }

  /** {@code <root>/.worktrees}, made when missing; never a link or a file. */
  private static Path worktreesFolder(Path root) throws GitException {
    Path folder = root.resolve(FOLDER);
    if (Files.isSymbolicLink(folder)) {
      throw new GitException(folder + " is a link. GateRook makes worktrees only in a real folder there: remove the "
          + "link first.");
    }
    try {
      Files.createDirectories(folder);
      if (!folder.toRealPath().equals(folder)) {
        throw new GitException(folder + " resolves elsewhere; GateRook makes no worktree through it.");
      }
    } catch (IOException e) {
      throw new GitException("GateRook could not make " + folder + ": " + e.getMessage());
    }
    return folder;
  }

  /** Adds {@code .worktrees/} to {@code info/exclude} once; a linked file is left alone, with a warning. */
  private static void exclude(Path common, List<String> warnings) {
    Path info = common.resolve("info");
    Path file = info.resolve("exclude");
    try {
      if (Files.isSymbolicLink(info) || Files.isSymbolicLink(file)) {
        warnings.add("GateRook did not add .worktrees/ to " + file + " because it is a link: git may list the "
            + "worktrees as untracked files.");
        return;
      }
      Files.createDirectories(info);
      String text = Files.exists(file) ? Files.readString(file, StandardCharsets.UTF_8) : "";
      for (String line : text.split("\n")) {
        String l = line.strip();
        if (l.equals(".worktrees/") || l.equals("/.worktrees/") || l.equals(".worktrees") || l.equals("/.worktrees")) {
          return;
        }
      }
      String add = (text.isEmpty() || text.endsWith("\n") ? "" : "\n") + FOLDER + "/\n";
      try (OutputStream out = Files.newOutputStream(file, StandardOpenOption.CREATE, StandardOpenOption.APPEND,
          LinkOption.NOFOLLOW_LINKS)) {
        out.write(add.getBytes(StandardCharsets.UTF_8));
      }
    } catch (IOException e) {
      warnings.add("GateRook could not add .worktrees/ to " + file + ": git may list the worktrees as untracked "
          + "files.");
    }
  }

  /** The local base as it stands, unpushed commits included; origin's only when no local branch has that name. */
  private String startPoint(Path root, String base, List<String> warnings) throws GitException {
    String local = "refs/heads/" + base;
    if (commit(root, local)) {
      return local;
    }
    String remote = "refs/remotes/origin/" + base;
    if (git.run(root, "remote", "get-url", "origin").ok()) {
      GitRunner.Result fetched = git.run(root, GitRunner.FETCH_TIMEOUT, "fetch", "--no-tags", "origin",
          "+" + local + ":" + remote);
      if (!fetched.ok() && commit(root, remote)) {
        warnings.add("GateRook could not fetch " + base + " from origin (" + fetched.problem() + "), so the "
            + "worktree starts from origin/" + base + " as last fetched.");
      }
    }
    if (!commit(root, remote)) {
      throw new GitException("There is no branch " + base + " in " + root + " or on its origin.");
    }
    return remote;
  }

  private boolean commit(Path root, String ref) throws GitException {
    return git.run(root, "rev-parse", "--verify", "--quiet", ref + "^{commit}").ok();
  }
}
