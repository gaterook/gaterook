package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.RunRepository;
import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.development.internal.git.Worktrees;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.tracker.TrackerScopes.Folder;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.json.JsonMapper;

/** A single worktree or a private directory containing the signed worktrees of this run. */
public final class RunWorkspace {

  private static final int MAX_NAME_ATTEMPTS = 99;
  private static final JsonMapper JSON = JsonMapper.builder().build();

  public record Created(List<RunRepository> repositories, List<String> warnings) {}

  private RunWorkspace() {}

  /** Claim the preview's branch in every repository, retrying the whole set if one name is already taken. */
  public static Created create(Worktrees git, List<Folder> folders, String proposedBranch) throws GitException {
    return create(git, folders, proposedBranch, null);
  }

  public static Created create(Worktrees git, List<Folder> folders, String proposedBranch, String customBranch)
      throws GitException {
    String slug = Worktrees.issueSlug(proposedBranch);
    if (customBranch != null && !Worktrees.validRunBranch(customBranch)) {
      throw new GitException("Choose a valid new Git branch name.");
    }
    for (int attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt++) {
      String branch = attempt == 0 ? proposedBranch : Worktrees.suggestBranch(slug);
      try {
        return createAt(git, folders, branch, customBranch);
      } catch (Worktrees.NameTaken taken) {
        if (customBranch != null && taken.isBranch()) {
          throw taken;
        }
        // Retry generated names only. createAt removed only what this attempt had already made.
      }
    }
    throw new GitException("GateRook could not find a free worktree name for " + slug + ".");
  }

  private static Created createAt(Worktrees git, List<Folder> folders, String proposedBranch, String customBranch)
      throws GitException {
    String branch = customBranch == null ? proposedBranch : customBranch;
    List<RunRepository> made = new ArrayList<>();
    List<String> warnings = new ArrayList<>();
    Map<Path, Integer> occurrences = new HashMap<>();
    Path workspace = null;
    try {
      for (Folder folder : folders) {
        Path project = git.recordedProject(Path.of(folder.path()));
        if (folders.size() > 1 && workspace == null) {
          workspace = git.workspace(project, proposedBranch);
        }
        Path name = project.getFileName();
        String member = (made.size() + 1) + "-" + Worktrees.slug(name == null ? "repository" : name.toString());
        Worktrees.Created tree;
        if (workspace == null) {
          tree = git.create(project, folder.baseBranch(), branch, proposedBranch);
        } else {
          int occurrence = occurrences.merge(git.commonDir(project), 1, Integer::sum);
          String memberBranch = branch;
          if (occurrence > 1) {
            memberBranch = customBranch == null ? Worktrees.memberBranch(proposedBranch, occurrence)
                : customBranch + "-" + occurrence;
          }
          tree = git.createIn(project, folder.baseBranch(), memberBranch, workspace, member);
        }
        made.add(new RunRepository(folder.id(), folder.path(), tree.worktree().toString(), tree.branch(),
            tree.baseBranch(), tree.baseSha()));
        for (String warning : tree.warnings()) {
          warnings.add(workspace == null ? warning : member + ": " + warning);
        }
      }
      return new Created(List.copyOf(made), List.copyOf(warnings));
    } catch (GitException | RuntimeException e) {
      try {
        remove(git, made, workspace);
      } catch (GitException cleanup) {
        throw new GitException(e.getMessage() + " Cleanup needs attention: " + cleanup.getMessage());
      }
      throw e;
    }
  }

  public static String encode(List<RunRepository> repositories) {
    return repositories.size() > 1 ? JSON.writeValueAsString(repositories) : null;
  }

  /** The caller verifies the row MAC before using any of these paths. */
  public static List<RunRepository> repositories(DevelopmentRunEntity row) {
    if (row.getRepositories() == null) {
      return List.of(new RunRepository(new Folder(row.getFolder(), row.getBaseBranch()).id(), row.getFolder(),
          row.getWorktree(), row.getBranch(), row.getBaseBranch(), row.getBaseSha()));
    }
    List<RunRepository> list = new ArrayList<>();
    JSON.readTree(row.getRepositories()).forEach(r -> list.add(new RunRepository(r.get("id").asString(),
        r.get("folder").asString(), r.get("worktree").asString(), r.get("branch").asString(),
        r.get("baseBranch").asString(), r.get("baseSha").asString())));
    return List.copyOf(list);
  }

  public static Path workingDirectory(List<RunRepository> list) {
    Path primary = Path.of(list.getFirst().worktree());
    return list.size() > 1 ? primary.getParent() : primary;
  }

  public static List<Path> roots(List<RunRepository> list) {
    return list.stream().map(r -> Path.of(r.worktree())).toList();
  }

  public enum Scope { RECORDED_REPOSITORIES, ENTIRE_WORKSPACE }

  /** Diff reads use only the recorded repositories. Workspace operations also check for loose files. */
  public static void checkLayout(List<RunRepository> list, Scope scope) throws GitException {
    if (list.size() > 1) {
      checkWorkspace(list, workingDirectory(list), scope);
    }
  }

  private static void checkWorkspace(List<RunRepository> list, Path workspace, Scope scope) throws GitException {
    Worktrees.canonicalDirectory(workspace);
    if (!list.isEmpty() && !workspace.getParent().equals(Path.of(list.getFirst().folder()).resolve(Worktrees.FOLDER))) {
      throw new GitException("The run workspace is outside the project's worktrees folder.");
    }
    Set<Path> known = new HashSet<>();
    for (RunRepository r : list) {
      Path tree = Path.of(r.worktree());
      if (!workspace.equals(tree.getParent()) || !known.add(tree)) {
        throw new GitException("A repository no longer belongs to this run workspace.");
      }
    }
    if (scope == Scope.RECORDED_REPOSITORIES) {
      return;
    }
    boolean loose;
    try (var children = Files.list(workspace)) {
      loose = children.anyMatch(child -> !known.contains(child) && !noFiles(child));
    } catch (IOException | UncheckedIOException e) {
      throw new GitException("Could not check the folders of the run workspace.");
    }
    if (loose) {
      throw new GitException("The workspace contains files outside its repository folders. Move those files "
          + "into a repository or out of the workspace before continuing.");
    }
  }

  /**
   * Folders without a single file or link, however deep, such as the empty {@code .claude/.cc-writes} that Claude
   * Code (2.1.250 and later) makes in its working directory for its own writes: nothing there is lost or unreviewed.
   */
  private static boolean noFiles(Path folder) {
    try (var all = Files.walk(folder)) {
      return all.allMatch(p -> Files.isDirectory(p, LinkOption.NOFOLLOW_LINKS));
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  public enum Checkout { REGISTERED, RUN_BRANCH }

  public static void check(Worktrees git, RunRepository repo, Path workspace, Checkout checkout) throws GitException {
    Path project = git.recordedProject(Path.of(repo.folder()));
    Path folder = workspace == null ? project.resolve(Worktrees.FOLDER) : workspace;
    Path tree = Path.of(repo.worktree());
    git.checkIn(project, tree, folder, checkout == Checkout.RUN_BRANCH ? repo.branch() : null);
  }

  /** Check every surviving member before removing any. A partial discard can be retried. */
  public static void remove(Worktrees git, List<RunRepository> list, Path workspace) throws GitException {
    if (workspace != null) {
      boolean alreadyRemoved = Files.notExists(workspace, LinkOption.NOFOLLOW_LINKS);
      if (!alreadyRemoved) {
        checkWorkspace(list, workspace, Scope.ENTIRE_WORKSPACE);
      }
      for (RunRepository repo : list) {
        if (alreadyRemoved || Files.notExists(Path.of(repo.worktree()), LinkOption.NOFOLLOW_LINKS)) {
          checkBranchGone(git, repo);
        } else {
          check(git, repo, workspace, Checkout.RUN_BRANCH);
        }
      }
      if (alreadyRemoved) {
        return;
      }
    }
    for (RunRepository repo : list.reversed()) {
      Path project = Path.of(repo.folder());
      if (workspace == null && Files.notExists(project, LinkOption.NOFOLLOW_LINKS)) {
        continue;
      }
      Path tree = Path.of(repo.worktree());
      if (Files.notExists(tree, LinkOption.NOFOLLOW_LINKS)) {
        checkBranchGone(git, repo);
        continue;
      }
      git.discard(project, tree, workspace == null ? project.resolve(Worktrees.FOLDER) : workspace, repo.branch());
    }
    if (workspace != null) {
      // Only the file-less folders checked above are left; a file found now stops the removal instead.
      try (var left = Files.walk(workspace)) {
        for (Path p : left.sorted(Comparator.reverseOrder()).toList()) {
          if (!Files.isDirectory(p, LinkOption.NOFOLLOW_LINKS)) {
            throw new IOException(p + " is not a folder");
          }
          Files.delete(p);
        }
      } catch (IOException | UncheckedIOException e) {
        throw new GitException("Could not remove the workspace " + workspace + ". Check it and retry.");
      }
    }
  }

  private static void checkBranchGone(Worktrees git, RunRepository repo) throws GitException {
    Path project = git.recordedProject(Path.of(repo.folder()));
    if (git.branchExists(project, repo.branch())) {
      throw new GitException("The worktree " + repo.worktree() + " is missing, but " + repo.branch()
          + " still exists in " + project + ". Inspect and preserve or remove that branch before retrying.");
    }
  }
}
