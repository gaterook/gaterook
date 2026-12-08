package com.gaterook.core.development.internal.git;

import com.gaterook.core.development.RunRepository;
import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.platform.Ids;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/** Worker checkouts derived exclusively from a signed parent repository and server-issued run and job IDs. */
public final class TurboWorktrees {

  public record Created(String branch, Path worktree, String baseSha) {}
  public record Checkpoint(String branch, Path worktree, String baseSha, String headSha, String diff,
      boolean truncated) {}

  private record Location(Path source, Path common, Path folder, Path tree, String branch, String namespace) {
    String ref() { return "refs/heads/" + branch; }
    String base() { return namespace + "/base"; }
    String result() { return namespace + "/result"; }
    String ownerPrefix() { return namespace + "/owner/"; }
  }

  private static final LinkOption NOFOLLOW = LinkOption.NOFOLLOW_LINKS;
  private static final String NULL_DEVICE = java.io.File.separatorChar == '\\' ? "NUL" : "/dev/null";
  private static final Map<String, String> ENV = Map.of("GIT_CONFIG_NOSYSTEM", "1", "GIT_CONFIG_GLOBAL", NULL_DEVICE,
      "GIT_GRAFT_FILE", NULL_DEVICE, "GIT_NO_LAZY_FETCH", "1", "LC_ALL", "C");
  private static final List<String> GIT_OPTIONS = List.of("--no-replace-objects", "-c", "core.hooksPath=" + NULL_DEVICE,
      "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "submodule.recurse=false",
      "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "protocol.allow=never");
  private final GitRunner git;
  private final Worktrees trees;

  public TurboWorktrees(GitRunner git) {
    this.git = git;
    this.trees = new Worktrees(git);
  }

  /** Start at the coordinator's committed HEAD. Uncommitted coordinator files stay in its own checkout. */
  public Created provision(String runId, String jobId, RunRepository repo) throws GitException {
    Location loc = location(runId, jobId, repo);
    return provision(loc, commitAt(loc.source(), "refs/heads/" + repo.branch()));
  }

  public String coordinatorHead(String runId, String jobId, RunRepository repo) throws GitException {
    Location loc = location(runId, jobId, repo);
    return commitAt(loc.source(), "refs/heads/" + repo.branch());
  }

  /** A queued assignment stays at the recorded commit even if other assignments have since been integrated. */
  public Created provisionAtCoordinatorCommit(String runId, String jobId, RunRepository repo, String assignedSha)
      throws GitException {
    Location loc = location(runId, jobId, repo);
    String head = commitAt(loc.source(), "refs/heads/" + repo.branch());
    if (!containsCommit(loc, head, assignedSha)) {
      throw new GitException("The assigned commit no longer belongs to the coordinator branch.");
    }
    return provision(loc, assignedSha);
  }

  /** Use the exact retained result from another worker in this run and repository, before integration. */
  public Created provisionFromCheckpoint(String runId, String jobId, RunRepository repo, String prerequisiteJobId,
      String expectedHead) throws GitException {
    Location loc = location(runId, jobId, repo);
    Location source = location(runId, prerequisiteJobId, repo);
    if (loc.equals(source)) throw invalid();
    verifyCheckout(source);
    String checkpoint = commitAt(source.source(), source.result());
    if (!checkpoint.equals(expectedHead) || !checkpoint.equals(commitAt(source.source(), source.ref()))) {
      throw new GitException("The prerequisite worker's retained checkpoint changed. Read its current result.");
    }
    return provision(loc, checkpoint);
  }

  private Created provision(Location loc, String base) throws GitException {
    if (Files.exists(loc.tree(), NOFOLLOW) || refExists(loc, loc.ref()) || refExists(loc, loc.base())
        || refExists(loc, loc.result()) || ownerRef(loc) != null) {
      throw new GitException("The TurboCode job already has a checkout or Git references. Inspect its recorded job.");
    }
    try {
      Files.createDirectory(loc.tree());
    } catch (IOException e) {
      throw new GitException("Could not reserve the TurboCode checkout: " + e.getMessage());
    }
    require(loc.source(), "update-ref", "--no-deref", loc.base(), base, "0".repeat(base.length()));
    require(loc.source(), "worktree", "add", "--no-track", "-b", loc.branch(), loc.tree().toString(), base);
    trees.checkIn(loc.source(), loc.tree(), loc.folder(), loc.branch());
    String owner = loc.ownerPrefix() + identity(loc.tree());
    noLink(loc.common(), owner);
    noLink(loc.common(), "logs/" + owner);
    require(loc.source(), "update-ref", "--no-deref", owner, base, "0".repeat(base.length()));
    verifyCheckout(loc);
    return new Created(loc.branch(), loc.tree(), base);
  }

  /** Also recovers an intact checkout if the host stopped before persisting its creation result. */
  public Created inspect(String runId, String jobId, RunRepository repo) throws GitException {
    Location loc = location(runId, jobId, repo);
    verifyCheckout(loc);
    return new Created(loc.branch(), loc.tree(), commitAt(loc.source(), loc.base()));
  }

  public Created inspectIfPresent(String runId, String jobId, RunRepository repo) throws GitException {
    Location loc = location(runId, jobId, repo);
    if (absent(loc)) return null;
    verifyCheckout(loc);
    return new Created(loc.branch(), loc.tree(), commitAt(loc.source(), loc.base()));
  }

  private boolean absent(Location loc) throws GitException {
    return Files.notExists(loc.tree(), NOFOLLOW) && !refExists(loc, loc.ref())
        && !refExists(loc, loc.base()) && !refExists(loc, loc.result()) && ownerRef(loc) == null
        && trees.checkedOut(loc.source(), loc.branch()) == null;
  }

  /** Called after the provider exits. The returned branch includes new, changed and deleted nonignored files. */
  public Checkpoint checkpoint(String runId, String jobId, RunRepository repo, String baseSha) throws GitException {
    Location loc = location(runId, jobId, repo);
    verifyCheckout(loc);
    String base = commitAt(loc.source(), loc.base());
    if (!base.equals(baseSha)) throw new GitException("The recorded TurboCode base no longer matches the job.");
    String head = commitAt(loc.source(), loc.ref());
    if (!command(loc.source(), "merge-base", "--is-ancestor", base, head).ok()) {
      throw new GitException("The worker branch no longer contains its assigned commit. Its checkout was preserved.");
    }
    verifyIndex(loc);
    require(loc.tree(), "add", "-A", "--", ".");
    GitRunner.Result staged = command(loc.tree(), "diff", "--cached", "--quiet", "--no-ext-diff", "--");
    if (staged.exit() == 1) {
      require(loc.tree(), "-c", "user.name=GateRook TurboCode", "-c", "user.email=turbocode@localhost",
          "commit", "--no-gpg-sign", "--no-verify", "-m", "Checkpoint TurboCode worker changes");
    } else if (!staged.ok()) throw problem(staged);
    verifyCheckout(loc);
    String checkpoint = commitAt(loc.source(), loc.ref());
    if (!command(loc.source(), "merge-base", "--is-ancestor", head, checkpoint).ok() || !clean(loc.tree())) {
      throw new GitException("The worker checkout changed while it was checkpointed. Inspect it before retrying.");
    }
    String prior = refExists(loc, loc.result()) ? commitAt(loc.source(), loc.result()) : "0".repeat(base.length());
    require(loc.source(), "update-ref", "--no-deref", loc.result(), checkpoint, prior);
    return diff(loc, base, checkpoint);
  }

  /** The signed original baseline includes earlier unintegrated changes in a sequence of focused corrections. */
  public Checkpoint reviewRange(String runId, String jobId, RunRepository repo, String originalBaseSha, String headSha)
      throws GitException {
    Location loc = location(runId, jobId, repo);
    verifyCheckout(loc);
    String saved = commitAt(loc.source(), loc.result());
    String assigned = commitAt(loc.source(), loc.base());
    if (!saved.equals(headSha) || !saved.equals(commitAt(loc.source(), loc.ref()))
        || !containsCommit(loc, assigned, originalBaseSha) || !containsCommit(loc, saved, assigned)) {
      throw new GitException("The review range does not match the retained worker checkpoint and original baseline.");
    }
    return diff(loc, originalBaseSha, saved);
  }

  private boolean containsCommit(Location loc, String head, String sha) throws GitException {
    return sha != null && sha.length() == head.length() && sha.matches("[0-9a-f]+")
        && command(loc.source(), "cat-file", "-t", sha).line().equals("commit")
        && command(loc.source(), "merge-base", "--is-ancestor", sha, head).ok();
  }

  private Checkpoint diff(Location loc, String base, String checkpoint) throws GitException {
    GitRunner.Result diff = command(loc.tree(), "diff", "--no-ext-diff", "--no-textconv", "--no-color",
        "--submodule=short", base, checkpoint, "--");
    if (!diff.ok()) throw problem(diff);
    return new Checkpoint(loc.branch(), loc.tree(), base, checkpoint, diff.out(), diff.cut());
  }

  /** Read-only roles may leave artifacts in their private temp directory. The reviewed checkout must stay exact. */
  public Checkpoint checkpointReadOnly(String runId, String jobId, RunRepository repo, String baseSha) throws GitException {
    Location loc = location(runId, jobId, repo);
    verifyCheckout(loc);
    verifyIndex(loc);
    String base = commitAt(loc.source(), loc.base());
    if (!base.equals(baseSha) || !base.equals(commitAt(loc.source(), loc.ref()))
        || !require(loc.tree(), "status", "--porcelain=v1", "-z", "--untracked-files=all",
            "--ignored=matching", "--ignore-submodules=none").out().isEmpty()) {
      throw new GitException("The read-only worker checkout changed. Its files were preserved for inspection.");
    }
    if (refExists(loc, loc.result())) {
      if (!base.equals(commitAt(loc.source(), loc.result()))) throw invalid();
    } else {
      require(loc.source(), "update-ref", "--no-deref", loc.result(), base, "0".repeat(base.length()));
    }
    return new Checkpoint(loc.branch(), loc.tree(), base, base, "", false);
  }

  /** An integrated disposition requires the exact worker checkpoint to be in the selected task branch's history. */
  public void requireIntegrated(String runId, String jobId, RunRepository repo, String headSha) throws GitException {
    Location loc = location(runId, jobId, repo);
    verifyCheckout(loc);
    String saved = commitAt(loc.source(), loc.result());
    if (!saved.equals(headSha) || !saved.equals(commitAt(loc.source(), loc.ref()))) {
      throw new GitException("Read the current worker checkpoint before marking it integrated.");
    }
    String parent = commitAt(loc.source(), "refs/heads/" + repo.branch());
    GitRunner.Result integrated = command(loc.source(), "merge-base", "--is-ancestor", saved, parent);
    if (integrated.exit() == 1) {
      throw new GitException("Merge the exact worker checkpoint into the task branch before marking it integrated.");
    }
    if (!integrated.ok()) throw problem(integrated);
  }

  /** Whole-run discard explicitly includes uncommitted files in the verified worker checkout. */
  public void discard(String runId, String jobId, RunRepository repo, String expectedBase, String expectedHead)
      throws GitException {
    Location loc = location(runId, jobId, repo);
    if (absent(loc)) return;
    String saved = refExists(loc, loc.result()) ? commitAt(loc.source(), loc.result()) : null;
    if (expectedHead != null && !expectedHead.equals(saved)) throw invalid();
    String base = refExists(loc, loc.base()) ? commitAt(loc.source(), loc.base()) : null;
    if (base != null && expectedBase != null && !expectedBase.equals(base)) throw invalid();
    if (Files.exists(loc.tree(), NOFOLLOW)) {
      verifyCheckout(loc);
      String head = commitAt(loc.source(), loc.ref());
      if (base == null || !containsCommit(loc, head, base) || saved != null && !saved.equals(head)) throw invalid();
      checkDiscardContents(loc);
      if (saved == null) {
        // Preserve the verified tip across a crash between checkout removal and compare-and-delete of its refs.
        require(loc.source(), "update-ref", "--no-deref", loc.result(), head, "0".repeat(head.length()));
        saved = head;
      }
      require(loc.source(), "worktree", "remove", "--force", loc.tree().toString());
    }
    if (saved == null) throw invalid();
    if (refExists(loc, loc.ref())) {
      String owner = ownerRef(loc);
      if (base == null || owner == null || !base.equals(commitAt(loc.source(), owner))
          || !saved.equals(commitAt(loc.source(), loc.ref()))) throw invalid();
    }
    dispose(runId, jobId, repo, saved);
  }

  private void checkDiscardContents(Location loc) throws GitException {
    Path tree = loc.tree();
    for (String field : require(loc.source(), "worktree", "list", "--porcelain", "-z").out().split("\\x00")) {
      if (!field.startsWith("worktree ")) continue;
      Path registered = Path.of(field.substring("worktree ".length())).normalize();
      if (!registered.equals(tree) && registered.startsWith(tree)) {
        throw new GitException("Another registered worktree is inside the worker checkout. Move it before discarding.");
      }
    }
    try {
      var store = Files.getFileStore(tree);
      Files.walkFileTree(tree, new SimpleFileVisitor<>() {
        @Override public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) throws IOException {
          if (!tree.equals(dir) && (".git".equalsIgnoreCase(dir.getFileName().toString()) || !store.equals(Files.getFileStore(dir)))) {
            throw new IOException("The worker checkout contains another repository or mounted filesystem.");
          }
          return FileVisitResult.CONTINUE;
        }

        @Override public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
          if (".git".equalsIgnoreCase(file.getFileName().toString()) && !file.equals(tree.resolve(".git"))) {
            throw new IOException("The worker checkout contains another Git checkout.");
          }
          Path parent = file.getParent();
          if ("HEAD".equals(file.getFileName().toString()) && Files.isDirectory(parent.resolve("objects"), NOFOLLOW)
              && Files.isDirectory(parent.resolve("refs"), NOFOLLOW)) {
            throw new IOException("The worker checkout contains a nested Git repository.");
          }
          return FileVisitResult.CONTINUE;
        }
      });
    } catch (IOException e) {
      throw new GitException("Inspect the worker checkout before discarding it: " + e.getMessage());
    }
  }

  /** Explicit coordinator acknowledgment authorizes removal only of this job at its reviewed, still-clean tip. */
  public void dispose(String runId, String jobId, RunRepository repo, String checkpointSha) throws GitException {
    Location loc = location(runId, jobId, repo);
    if (absent(loc)) return;
    String saved = commitAt(loc.source(), loc.result());
    if (!saved.equals(checkpointSha)) throw new GitException("Acknowledge the current TurboCode checkpoint first.");
    if (Files.exists(loc.tree(), NOFOLLOW)) {
      verifyCheckout(loc);
      verifyIndex(loc);
      if (!saved.equals(commitAt(loc.source(), loc.ref())) || !clean(loc.tree())) {
        throw new GitException("The worker changed after its checkpoint. Its worktree was preserved.");
      }
      // Git checks the checkout again and refuses dirty worktrees, locked worktrees and initialized submodules.
      require(loc.source(), "worktree", "remove", loc.tree().toString());
    }
    if (trees.checkedOut(loc.source(), loc.branch()) != null) {
      throw new GitException("Another checkout still uses the worker branch. Its references were preserved.");
    }
    if (refExists(loc, loc.ref())) require(loc.source(), "update-ref", "--no-deref", "-d", loc.ref(), saved);
    String owner = ownerRef(loc);
    if (owner != null) require(loc.source(), "update-ref", "--no-deref", "-d", owner, commitAt(loc.source(), owner));
    if (refExists(loc, loc.base())) {
      String base = commitAt(loc.source(), loc.base());
      require(loc.source(), "update-ref", "--no-deref", "-d", loc.base(), base);
    }
    require(loc.source(), "update-ref", "--no-deref", "-d", loc.result(), saved);
  }

  private Location location(String runId, String jobId, RunRepository repo) throws GitException {
    if (!Ids.matches("dr_", runId) || jobId == null || !jobId.matches("[0-9a-f-]{36}")) throw invalid();
    try {
      if (!UUID.fromString(jobId).toString().equals(jobId)) throw invalid();
    } catch (IllegalArgumentException e) {
      throw invalid();
    }
    if (repo == null || !Worktrees.validRunBranch(repo.branch())) throw invalid();
    Path parent = Path.of(repo.worktree());
    Path folder = parent.getParent();
    if (folder == null || folder.getFileName() == null) throw invalid();
    Path container = folder.getFileName().toString().equals(Worktrees.FOLDER) ? folder : folder.getParent();
    if (container == null || container.getFileName() == null
        || !container.getFileName().toString().equals(Worktrees.FOLDER)) throw invalid();
    Path source = trees.recordedProject(Path.of(repo.folder()));
    trees.checkIn(source, parent, folder, repo.branch());
    Worktrees.canonicalDirectory(container);
    Path common = trees.commonDir(source);
    String key = runId + "/" + jobId;
    String branch = "gaterook/turbo/" + key;
    String refs = "refs/gaterook/turbo/" + key;
    Path tree = container.resolve("turbo-" + runId + "-" + jobId);
    Location loc = new Location(source, common, container, tree, branch, refs);
    for (String ref : List.of(loc.ref(), loc.base(), loc.result(), loc.ownerPrefix(), "refs/heads/" + repo.branch())) {
      noLink(common, ref);
      noLink(common, "logs/" + ref);
    }
    for (String path : List.of("worktrees", "logs/HEAD", "HEAD", "packed-refs", "objects", "config")) noLink(common, path);
    checkFilters(source);
    return loc;
  }

  private void checkFilters(Path checkout) throws GitException {
    // A host checkout or git add must never invoke a project-configured clean, smudge or process executable.
    GitRunner.Result filters = command(checkout, "config", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$");
    if (filters.exit() != 1) {
      throw new GitException("Check the repository's external Git filters before running TurboCode workers.");
    }
  }

  private void verifyCheckout(Location loc) throws GitException {
    trees.checkIn(loc.source(), loc.tree(), loc.folder(), loc.branch());
    String owner = ownerRef(loc);
    if (!(loc.ownerPrefix() + identity(loc.tree())).equals(owner)
        || !commitAt(loc.source(), loc.base()).equals(commitAt(loc.source(), owner))) throw invalid();
    String symbolic = require(loc.tree(), "symbolic-ref", "--quiet", "--no-recurse", "HEAD").line();
    if (!loc.ref().equals(symbolic) || !loc.tree().equals(trees.checkedOut(loc.source(), loc.branch()))) throw invalid();
    Path record = Path.of(require(loc.tree(), "rev-parse", "--absolute-git-dir").line());
    Worktrees.canonicalDirectory(record);
    if (!loc.common().resolve("worktrees").equals(record.getParent())) throw invalid();
    for (String path : List.of("HEAD", "index", "logs/HEAD", "config.worktree", "commondir", "gitdir")) noLink(record, path);
    String top = require(loc.tree(), "rev-parse", "--show-toplevel").line();
    if (!loc.tree().equals(Path.of(top))) throw invalid();
    checkFilters(loc.tree());
    commitAt(loc.source(), loc.ref());
  }

  /** A copied gitfile and an unrelated replacement folder must never authorize removing that folder. */
  private static String identity(Path tree) throws GitException {
    try {
      MessageDigest hash = MessageDigest.getInstance("SHA-256");
      for (Path path : List.of(tree, tree.resolve(".git"))) {
        var attrs = Files.readAttributes(path, BasicFileAttributes.class, NOFOLLOW);
        // Some filesystems synthesize creationTime from mtime. Prefer the stable filesystem identity when provided.
        Object key = attrs.fileKey() != null ? attrs.fileKey() : attrs.creationTime();
        hash.update((path + "\n" + key + "\n").getBytes(StandardCharsets.UTF_8));
      }
      return HexFormat.of().formatHex(hash.digest());
    } catch (IOException | NoSuchAlgorithmException e) {
      throw new GitException("Could not verify the TurboCode checkout's filesystem identity.");
    }
  }

  private String ownerRef(Location loc) throws GitException {
    List<String> found = require(loc.source(), "for-each-ref", "--format=%(refname)", loc.ownerPrefix()).out().lines().toList();
    if (found.isEmpty()) return null;
    String ref = found.getFirst();
    if (found.size() != 1 || !ref.startsWith(loc.ownerPrefix())
        || !ref.substring(loc.ownerPrefix().length()).matches("[0-9a-f]{64}")) throw invalid();
    noLink(loc.common(), ref);
    noLink(loc.common(), "logs/" + ref);
    return ref;
  }

  private static void noLink(Path root, String relative) throws GitException {
    Path current = root;
    for (Path component : Path.of(relative)) {
      current = current.resolve(component);
      if (Files.isSymbolicLink(current)) throw new GitException("TurboCode found a redirected Git metadata path: " + current);
    }
  }

  private void verifyIndex(Location loc) throws GitException {
    Path dir = Path.of(require(loc.tree(), "rev-parse", "--absolute-git-dir").line());
    for (String state : List.of("MERGE_HEAD", "MERGE_AUTOSTASH", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply",
        "rebase-merge", "sequencer", "BISECT_START", "index.lock")) {
      if (Files.exists(dir.resolve(state), NOFOLLOW)) throw new GitException("Finish the pending worker Git operation before checkpointing.");
    }
    if (!require(loc.tree(), "ls-files", "--unmerged", "-z").out().isEmpty()) throw new GitException("Resolve worker merge conflicts first.");
    var hidden = new AtomicBoolean();
    var listed = git.execLines(loc.tree(), GitRunner.TIMEOUT, ENV, 64 * 1024, 128 * 1024 * 1024, line -> {
      if (!line.isEmpty() && (line.charAt(0) == 'S' || Character.isLowerCase(line.charAt(0)))) hidden.set(true);
    }, argv("ls-files", "-v"));
    if (!listed.ok() || listed.cut()) throw problem(listed);
    if (hidden.get()) throw new GitException("The worker index hides working files. Restore their index flags before checkpointing.");
    Set<String> staged = paths(loc.tree(), "--cached");
    if (!staged.isEmpty() && paths(loc.tree()).stream().anyMatch(staged::contains)) {
      throw new GitException("The worker has partially staged changes. Reconcile them before checkpointing.");
    }
  }

  private Set<String> paths(Path tree, String... options) throws GitException {
    List<String> args = new ArrayList<>(List.of("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z"));
    args.addAll(List.of(options));
    args.add("--");
    String paths = require(tree, args.toArray(String[]::new)).out();
    return paths.isEmpty() ? Set.of() : new HashSet<>(Arrays.asList(paths.split("\\x00")));
  }

  private boolean clean(Path tree) throws GitException {
    return require(tree, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none").out().isEmpty();
  }

  /** Only a direct, exact local commit ref may supply a base, worker head or recorded result. */
  private String commitAt(Path source, String ref) throws GitException {
    String expected = ref + " ";
    String found = require(source, "for-each-ref", "--format=%(refname) %(objecttype) %(objectname) %(symref)", ref).out();
    if (!found.startsWith(expected + "commit ") || !found.endsWith(" \n")) throw invalid();
    String sha = found.substring(expected.length() + "commit ".length(), found.length() - 2);
    if (!sha.matches("[0-9a-f]{40}|[0-9a-f]{64}")) throw invalid();
    return sha;
  }

  private boolean refExists(Location loc, String ref) throws GitException {
    GitRunner.Result result = command(loc.source(), "show-ref", "--verify", "--quiet", ref);
    if (result.exit() == 1) {
      if (Files.exists(loc.common().resolve(ref), NOFOLLOW)) throw invalid();
      return false;
    }
    if (!result.ok()) throw problem(result);
    return true;
  }

  private GitRunner.Result command(Path dir, String... args) throws GitException {
    return git.run(dir, GitRunner.TIMEOUT, ENV, argv(args));
  }

  private static String[] argv(String... args) {
    List<String> all = new ArrayList<>(GIT_OPTIONS);
    all.addAll(List.of(args));
    return all.toArray(String[]::new);
  }

  private GitRunner.Result require(Path dir, String... args) throws GitException {
    GitRunner.Result result = command(dir, args);
    if (!result.ok() || result.cut()) throw problem(result);
    return result;
  }

  private static GitException invalid() {
    return new GitException("The TurboCode job does not identify its recorded repository, checkout or Git references.");
  }

  private static GitException problem(GitRunner.Result result) {
    return new GitException(result.cut() ? "The worker Git command exceeded the output limit." : "Worker Git failed: " + result.problem());
  }
}
