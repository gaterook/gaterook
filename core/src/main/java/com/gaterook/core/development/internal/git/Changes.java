package com.gaterook.core.development.internal.git;

import com.gaterook.core.development.internal.git.GitRunner.GitException;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * What a run changed in its worktree, and the commit and push of a hand-off. A review is the worktree as
 * {@code git add -A} would commit it, worked out in a private copy of the index so that the worktree and the person's
 * own staging stay as they are: the tree it would commit, each file changed since the run's base and the unified diff.
 * A hand-off pushes that tree only, as one commit on the last one GateRook pushed (or the run's base): the agent's own
 * commits never leave the computer, and a branch that moved since the review is left alone. Diffs never run external
 * diff or text conversion programs, and a review runs no git hooks. Hooks inside the worktree, which the agent could
 * have changed, never run: the hand-off's git then uses the repository's own hooks folder.
 */
public final class Changes {

  /** Bytes of the unified diff kept for the person; the rest is cut. */
  public static final int MAX_DIFF = 1024 * 1024;
  /** How long a push may take: the project's own hooks run in it. */
  public static final Duration HOOK_TIMEOUT = Duration.ofMinutes(5);

  private static final Pattern SHA = Pattern.compile("[0-9a-f]{40,64}");
  /** Git keeps this ref local to the linked worktree, including when its HEAD is detached. */
  private static final String HANDOFF_REF = "refs/worktree/gaterook-handoff";
  private static final Pattern SINGLE_PARENT = Pattern.compile("tree " + SHA + "\nparent (" + SHA + ")\n(?!parent )");

  /**
   * A changed file.
   *
   * @param from   the old path of a renamed or copied file, else {@code null}
   * @param status {@code added}, {@code modified}, {@code deleted}, {@code renamed}, {@code copied} or {@code type}
   */
  public record File(String path, String from, String status, int insertions, int deletions, boolean binary) {}

  /** Git's bounded patch, before the caller masks it for display. */
  public record Patch(String text, boolean truncated) {}

  /**
   * What the worktree holds now against the run's base.
   *
   * @param treeSha      the tree a commit of everything would have
   * @param headTreeSha  the tree of the last commit: equal to {@code treeSha} when there is nothing to commit
   * @param commitsAhead commits on the branch since the base (the agent's own, an earlier hand-off's)
   * @param hooks        the folder of the project's git hooks when it is inside the worktree, else {@code null}
   */
  public record Review(String baseSha, String headRef, String headSha, String treeSha, String headTreeSha, List<File> files, int insertions,
      int deletions, String diff, boolean truncated, int commitsAhead, Path hooks) {

    public Review {
      files = List.copyOf(files);
    }

    /** Whether the worktree differs from its last commit. */
    public boolean uncommitted() {
      return !treeSha.equals(headTreeSha);
    }
  }

  /** The worktree no longer makes the tree the person reviewed. */
  public static final class Stale extends Exception {

    public Stale() {
      super("The worktree changed since you reviewed it. Review the changes again.");
    }
  }

  private final GitRunner git;

  public Changes(GitRunner git) {
    this.git = git;
  }

  /**
   * Reviews the worktree against {@code baseSha}.
   *
   * @param scratch a private folder of the run's for the index copy, removed after
   */
  public Review review(Path worktree, String baseSha, Path scratch) throws GitException {
    return review(worktree, baseSha, scratch, null);
  }

  /** When a path is selected, read just its change against the same private tree, with its own output limit. */
  public Review review(Path worktree, String baseSha, Path scratch, String selectedPath) throws GitException {
    String headRef = headRef(worktree);
    String head = sha(worktree, "HEAD");
    String headTree = sha(worktree, head + "^{tree}");
    String tree = tree(worktree, scratch);
    String base = baseSha != null && SHA.matcher(baseSha).matches() ? baseSha : head;
    List<File> files = files(worktree, base, tree);
    File selected = null;
    if (selectedPath != null) {
      selected = selectedFile(files, selectedPath);
      if (selected == null) {
        return new Review(base, headRef, head, tree, headTree, List.of(), 0, 0, "", false, 0, null);
      }
      files = List.of(selected);
    }
    Patch patch = patch(worktree, base, tree, selected);
    GitRunner.Result ahead = git.run(worktree, "rev-list", "--count", base + "..HEAD");
    int commits = ahead.ok() ? Integer.parseInt(ahead.line()) : 0;
    return new Review(base, headRef, head, tree, headTree, files, files.stream().mapToInt(File::insertions).sum(),
        files.stream().mapToInt(File::deletions).sum(), patch.text(), patch.truncated(), commits, hooks(worktree));
  }

  /** A displayed name must identify exactly one reviewed entry, including for non-UTF-8 git paths. */
  public static File selectedFile(List<File> files, String path) throws GitException {
    File found = null;
    for (File file : files) {
      if (file.path().equals(path)) {
        if (found != null) {
          throw new GitException("Git reported more than one change with this file name.");
        }
        found = file;
      }
    }
    return found;
  }

  /** Read the exact reviewed objects. A renderer-supplied revision must never reach this method. */
  public Patch patch(Path worktree, String base, String tree, File selected) throws GitException {
    if (!SHA.matcher(base).matches() || !SHA.matcher(tree).matches()) {
      throw new GitException("The reviewed Git objects are unavailable. Refresh the changes.");
    }
    List<String> args = new ArrayList<>(List.of("--no-replace-objects", "diff", "--no-color", "--no-ext-diff", "--no-textconv"));
    if (selected == null) {
      args.addAll(List.of("-M", base, tree));
    } else if (selected.from() == null) {
      // A file can replace a directory or vice versa: exclude children from the literal pathspec.
      args.addAll(List.of("--no-renames", "--submodule=short", base, tree, "--", ":(top,literal)" + selected.path(),
          ":(exclude,top,literal)" + selected.path() + "/"));
    } else {
      // Rename pairing depends on other files in both trees. Start at the same pair the full review found.
      args.addAll(List.of("-M", "--diff-filter=RC", "--skip-to=" + selected.path(), "--submodule=short", base, tree));
    }
    GitRunner.Result result = git.run(worktree, args.toArray(String[]::new));
    if (!result.ok()) {
      throw new GitException("git could not compare the changes: " + result.problem());
    }
    String diff = result.out();
    boolean truncated = result.cut() || diff.length() > MAX_DIFF;
    if (diff.length() > MAX_DIFF) {
      diff = diff.substring(0, MAX_DIFF);
    }
    if (selected != null) {
      // A partial last line could also hold part of a secret that the masker would no longer recognize.
      if (truncated && !diff.endsWith("\n")) {
        diff = diff.substring(0, diff.lastIndexOf('\n') + 1);
      }
      int next = diff.indexOf("\ndiff --git ");
      if (selected.from() != null && next >= 0) {
        diff = diff.substring(0, next + 1);
        truncated = false;
      }
    }
    return new Patch(diff, truncated);
  }

  /**
   * Publishes the reviewed snapshot as one commit on the recorded parent. Only a review made on the run branch
   * updates that local branch and its index. Other branches and detached checkouts keep their own HEAD and staging.
   *
   * @param baseSha      the run's recorded base commit
   * @param parent       the last commit GateRook pushed for the run, else its base commit
   * @param messageFile  a private file with the message, cleaned up as {@link #message} does
   * @return the new commit
   * @throws Stale when the branch moved since the review; nothing was changed or pushed
   */
  public String handOff(Path worktree, String branch, Review review, String baseSha, String parent,
      Path messageFile) throws GitException, Stale {
    String commit = commit(worktree, branch, review, parent, messageFile);
    push(worktree, branch, commit, baseSha);
    return commit;
  }

  /** Makes the reviewed commit locally so the caller can record it before any network write. */
  public String commit(Path worktree, String branch, Review review, String parent,
      Path messageFile) throws GitException, Stale {
    if (!Worktrees.validBranch(branch)) {
      throw new GitException("The branch " + branch + " is not a branch name git takes.");
    }
    for (String sha : new String[] {review.treeSha(), parent, review.headSha()}) {
      if (sha == null || !SHA.matcher(sha).matches()) {
        throw new GitException("The hand-off names " + sha + ", which is not a commit or tree git takes.");
      }
    }
    List<String> args = new ArrayList<>(ownHooks(worktree));
    args.addAll(List.of("--no-replace-objects", "commit-tree", review.treeSha(), "-p", parent, "-F", messageFile.toString()));
    GitRunner.Result sign = git.run(worktree, "config", "--type=bool", "--get", "commit.gpgSign");
    if (sign.ok() && sign.line().equals("true")) {
      args.add("-S");
    }
    GitRunner.Result made = git.run(worktree, HOOK_TIMEOUT, args.toArray(String[]::new));
    if (!made.ok() || !SHA.matcher(made.line()).matches()) {
      throw new GitException("git could not commit: " + made.problem());
    }
    String commit = made.line();
    String ref = "refs/heads/" + branch;
    checkHead(worktree, review);
    if (ref.equals(review.headRef())) {
      advanceCheckout(worktree, ref, review, commit);
    } else if (!withOwnHooks(worktree, "update-ref", "--no-deref", "-m", "GateRook hand-off", HANDOFF_REF, commit).ok()) {
      throw new GitException("Git could not retain the reviewed commit for this worktree.");
    }
    return commit;
  }

  private void checkHead(Path worktree, Review review) throws GitException, Stale {
    if (!headRef(worktree).equals(review.headRef()) || !sha(worktree, "HEAD").equals(review.headSha())) {
      throw new Stale();
    }
  }

  /** Hold Git's index lock across the checkout check, branch CAS and index installation. A concurrent switch waits
   * or fails without changing which branch receives the reviewed index. */
  private void advanceCheckout(Path worktree, String ref, Review review, String commit) throws GitException, Stale {
    GitRunner.Result path = git.run(worktree, "rev-parse", "--path-format=absolute", "--git-path", "index");
    if (!path.ok() || path.cut()) throw new GitException("Git could not locate the worktree index.");
    Path index = Path.of(path.line());
    Path lock = index.resolveSibling(index.getFileName() + ".lock");
    try {
      Files.createFile(lock);
      boolean installed = false;
      try {
        checkHead(worktree, review);
        if (!Files.isRegularFile(index, LinkOption.NOFOLLOW_LINKS)) {
          throw new GitException("Git could not verify the worktree's index file.");
        }
        try (OutputStream out = Files.newOutputStream(lock)) {
          Files.copy(index, out);
        }
        List<String> reset = new ArrayList<>(ownHooks(worktree));
        reset.addAll(List.of("reset", "-q", commit, "--", "."));
        GitRunner.Result staged = git.run(worktree, GitRunner.TIMEOUT, Map.of("GIT_INDEX_FILE", lock.toString()),
            reset.toArray(String[]::new));
        if (!staged.ok()) throw new GitException("Git could not prepare the reviewed index: " + staged.problem());
        checkHead(worktree, review);
        if (!withOwnHooks(worktree, "update-ref", "--no-deref", "-m", "GateRook hand-off", ref, commit,
            review.headSha()).ok()) throw new Stale();
        try {
          Files.move(lock, index, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
          installed = true;
        } catch (IOException e) {
          if (!withOwnHooks(worktree, "update-ref", "--no-deref", ref, review.headSha(), commit).ok()) {
            throw new GitException("Git could not install the reviewed index or restore the previous branch tip.");
          }
          throw e;
        }
      } finally {
        if (!installed) Files.deleteIfExists(lock);
      }
    } catch (FileAlreadyExistsException e) {
      throw new GitException("Another Git operation holds the worktree index lock. Retry after it finishes.");
    } catch (IOException e) {
      throw new GitException("Git could not update the worktree's index: " + e.getMessage());
    }
  }

  /** Creates the remote branch or advances it from the run's last pushed commit. A retry may already be at commit. */
  public void push(Path worktree, String branch, String commit, String baseSha) throws GitException, Stale {
    String ref = "refs/heads/" + branch;
    if (!Worktrees.validBranch(branch) || commit == null || !SHA.matcher(commit).matches()
        || baseSha == null || !SHA.matcher(baseSha).matches()) {
      throw new Stale();
    }
    boolean pinned = pointsAt(worktree, HANDOFF_REF, commit);
    if (!pinned && !pointsAt(worktree, ref, commit)) throw new Stale();
    // The recorded commit binds its single parent even across a restart. Read the raw object so local replace
    // refs and grafts cannot change the expected remote tip. The first hand-off must create a new branch.
    GitRunner.Result object = git.run(worktree, "--no-replace-objects", "cat-file", "commit", commit);
    var header = SINGLE_PARENT.matcher(object.out());
    if (!object.ok() || !header.lookingAt()) {
      throw new GitException("Could not verify the parent of the prepared hand-off commit.");
    }
    String parent = header.group(1);
    String expected = parent.equals(baseSha) ? "" : parent;
    List<String> push = new ArrayList<>(ownHooks(worktree));
    push.addAll(List.of("push", "--porcelain", "--force-with-lease=" + ref + ":" + expected, "origin",
        commit + ":" + ref));
    GitRunner.Result pushed = git.run(worktree, HOOK_TIMEOUT, Map.of("LC_ALL", "C"), push.toArray(String[]::new));
    if (!pushed.ok()) {
      if (pushed.out().lines().anyMatch(line -> line.startsWith("!\t") && line.endsWith("[rejected] (stale info)"))) {
        throw new GitException("git could not push " + branch + (expected.isEmpty()
            ? ": the remote branch already exists. Start a run with another branch name or hand off manually."
            : ": the remote branch changed since the last hand-off. Check it before retrying."));
      }
      throw new GitException("git could not push " + branch + ": " + pushed.problem());
    }
    // Only configure tracking for the run branch that GateRook updated in this checkout.
    if (pinned || !ref.equals(headRef(worktree)) || !pointsAt(worktree, ref, commit)) return;
    GitRunner.Result upstream = git.run(worktree, "branch", "--set-upstream-to=origin/" + branch, "--", branch);
    if (!upstream.ok()) {
      throw new GitException("The commit was pushed but git could not set the branch's upstream: " + upstream.problem());
    }
  }

  private String headRef(Path worktree) throws GitException {
    GitRunner.Result result = git.run(worktree, "symbolic-ref", "--quiet", "--no-recurse", "HEAD");
    if (result.exit() == 1) return "";
    if (!result.ok() || result.cut()) throw new GitException("Git could not identify the worktree's checkout.");
    return result.line();
  }

  private boolean pointsAt(Path worktree, String ref, String commit) throws GitException {
    GitRunner.Result result = git.run(worktree, "rev-parse", "--verify", "--quiet", ref);
    return result.ok() && result.line().equals(commit);
  }

  /** Whether {@code commit} already has {@code tree}: a hand-off would add nothing to it. */
  public boolean sameTree(Path worktree, String commit, String tree) throws GitException {
    if (commit == null || !SHA.matcher(commit).matches()) {
      throw new GitException("git could not read the commit " + commit + ".");
    }
    return sha(worktree, commit + "^{tree}").equals(tree);
  }

  /**
   * A commit message as {@code git commit} cleans it up: trailing white space and leading and trailing blank lines
   * dropped, runs of blank lines made one, ending with a line break.
   */
  public static String message(String text) {
    StringBuilder out = new StringBuilder();
    boolean blank = false;
    for (String line : text.replace("\r\n", "\n").split("\n", -1)) {
      String l = line.stripTrailing();
      if (l.isEmpty()) {
        blank = !out.isEmpty();
        continue;
      }
      out.append(blank ? "\n" : "").append(l).append('\n');
      blank = false;
    }
    return out.toString();
  }

  /** The commit or tree {@code rev} names in the worktree. */
  public String sha(Path worktree, String rev) throws GitException {
    GitRunner.Result r = git.run(worktree, "rev-parse", "--verify", "--quiet", rev);
    if (!r.ok() || !SHA.matcher(r.line()).matches()) {
      throw new GitException("git could not read " + rev + " in the worktree.");
    }
    return r.line();
  }

  /**
   * The tree {@code git add -A} would make, staged in a private copy of the worktree's index. No hook runs: the
   * hooks folder is one that doesn't exist.
   */
  private String tree(Path worktree, Path scratch) throws GitException {
    Path index = scratch.resolve("review.index");
    String noHooks = "core.hooksPath=" + scratch.resolve("no-hooks");
    try {
      Files.deleteIfExists(index);
      GitRunner.Result real = git.run(worktree, "rev-parse", "--path-format=absolute", "--git-path", "index");
      Path from = real.ok() ? Path.of(real.line()) : null;
      if (from != null && Files.isRegularFile(from, LinkOption.NOFOLLOW_LINKS)) {
        Files.copy(from, index, StandardCopyOption.REPLACE_EXISTING);
      }
      Map<String, String> env = Map.of("GIT_INDEX_FILE", index.toString());
      if (!Files.exists(index)
          && !git.run(worktree, GitRunner.TIMEOUT, env, "-c", noHooks, "read-tree", "HEAD").ok()) {
        throw new GitException("git could not read the worktree's last commit.");
      }
      GitRunner.Result added = git.run(worktree, GitRunner.TIMEOUT, env, "-c", noHooks, "add", "-A");
      if (!added.ok()) {
        throw new GitException("git could not stage the changes: " + added.problem());
      }
      GitRunner.Result tree = git.run(worktree, GitRunner.TIMEOUT, env, "-c", noHooks, "write-tree");
      if (!tree.ok() || !SHA.matcher(tree.line()).matches()) {
        throw new GitException("git could not write the changes' tree: " + tree.problem());
      }
      return tree.line();
    } catch (IOException e) {
      throw new GitException("GateRook could not copy the worktree's index: " + e.getMessage());
    } finally {
      try {
        Files.deleteIfExists(index);
      } catch (IOException e) {
        // A copy left in the run's private folder is replaced next time.
      }
    }
  }

  /** The files {@code tree} changes against {@code base}, renames found, with their line counts. */
  private List<File> files(Path worktree, String base, String tree) throws GitException {
    GitRunner.Result names = git.run(worktree, "--no-replace-objects", "diff", "--no-ext-diff", "--no-textconv", "-M", "-z",
        "--name-status", base, tree);
    GitRunner.Result counts = git.run(worktree, "--no-replace-objects", "diff", "--no-ext-diff", "--no-textconv", "-M", "-z", "--numstat",
        base, tree);
    if (!names.ok() || !counts.ok()) {
      throw new GitException("git could not list the changed files: " + (names.ok() ? counts : names).problem());
    }
    if (names.cut() || counts.cut()) {
      throw new GitException("Too many changed files to review: their list is longer than GateRook reads. If the "
          + "agent made generated folders such as node_modules or build output, add them to .gitignore, then review "
          + "again.");
    }
    String[] n = names.out().split("\0", -1);
    String[] c = counts.out().split("\0", -1);
    List<File> files = new ArrayList<>();
    int i = 0;
    int j = 0;
    while (i < n.length && !n[i].isEmpty()) {
      String code = n[i++];
      boolean pair = code.startsWith("R") || code.startsWith("C");
      if (i + (pair ? 1 : 0) >= n.length) {
        throw new GitException("git listed the changed files in a form GateRook doesn't read.");
      }
      String from = pair ? n[i++] : null;
      String path = n[i++];
      // numstat: "added\tdeleted\tpath" or, for a pair, "added\tdeleted\t" then the old and new paths.
      String[] stat = j < c.length ? c[j++].split("\t", -1) : new String[] {"0", "0", ""};
      if (pair) {
        j += 2;
      }
      boolean binary = stat.length > 1 && stat[0].equals("-");
      files.add(new File(path, from, status(code), binary ? 0 : number(stat[0]), binary || stat.length < 2 ? 0
          : number(stat[1]), binary));
    }
    return files;
  }

  /**
   * The folder git takes the project's hooks from when it is inside the worktree, where the agent could have changed
   * them, else {@code null}.
   */
  private Path hooks(Path worktree) throws GitException {
    GitRunner.Result r = git.run(worktree, "rev-parse", "--path-format=absolute", "--git-path", "hooks");
    if (!r.ok() || r.line().isEmpty()) {
      throw new GitException("git could not say where the project's hooks are: " + r.problem());
    }
    try {
      Path p = Path.of(r.line()).normalize();
      return p.startsWith(worktree) || real(p).startsWith(real(worktree)) ? p : null;
    } catch (RuntimeException e) {
      throw new GitException("git named the project's hooks folder in a form GateRook doesn't read.");
    }
  }

  /**
   * The options that make git take hooks from the repository's own folder ({@code <common dir>/hooks}) when the
   * project's hooks are inside the worktree; none when they come from elsewhere.
   */
  private List<String> ownHooks(Path worktree) throws GitException {
    if (hooks(worktree) == null) {
      return List.of();
    }
    GitRunner.Result common = git.run(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (!common.ok() || common.line().isEmpty()) {
      throw new GitException("git could not find the repository of the worktree: " + common.problem());
    }
    return List.of("-c", "core.hooksPath=" + Path.of(common.line()).resolve("hooks"));
  }

  private GitRunner.Result withOwnHooks(Path worktree, String... args) throws GitException {
    List<String> all = new ArrayList<>(ownHooks(worktree));
    all.addAll(List.of(args));
    return git.run(worktree, all.toArray(String[]::new));
  }

  /** The real path of {@code p}: its deepest part that exists resolved, the rest appended. */
  private static Path real(Path p) {
    Path rest = null;
    for (Path at = p; at != null; at = at.getParent()) {
      try {
        Path r = at.toRealPath();
        return rest == null ? r : r.resolve(rest);
      } catch (IOException | RuntimeException e) {
        Path name = at.getFileName();
        rest = name == null ? rest : rest == null ? name : name.resolve(rest);
      }
    }
    return p;
  }

  private static String status(String code) {
    return switch (code.isEmpty() ? ' ' : code.charAt(0)) {
      case 'A' -> "added";
      case 'D' -> "deleted";
      case 'R' -> "renamed";
      case 'C' -> "copied";
      case 'T' -> "type";
      default -> "modified";
    };
  }

  private static int number(String s) {
    try {
      return Integer.parseInt(s);
    } catch (NumberFormatException e) {
      return 0;
    }
  }
}
