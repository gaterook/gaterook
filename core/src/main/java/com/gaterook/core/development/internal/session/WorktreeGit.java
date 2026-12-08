package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.git.Worktrees;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.regex.Pattern;

/** One literal Git invocation in a recorded worktree. Its target is a local branch, if the command needs one. */
public record WorktreeGit(Path tree, String command, String target) {
  // Paths must also be literals in Claude's permission pattern language and in the shell.
  private static final Pattern PATH = Pattern.compile("[\\p{L}\\p{N}_./+@ -]+");

  public boolean recordsBase() {
    return command.contains(" branch --set-upstream-to=") || command.contains(" symbolic-ref refs/worktree/gaterook-base ");
  }

  /** Match only the registered invocation or its literal rendering by the Codex login shell. */
  public boolean matches(String offered) {
    return command.equals(offered) || command.indexOf('\'') < 0 && ("/bin/bash -lc '" + command + "'").equals(offered);
  }

  public static List<WorktreeGit> commands(Path tree, Collection<String> branches) {
    String path = tree.toString();
    if (!tree.isAbsolute() || !PATH.matcher(path).matches()) return List.of();
    List<String> spellings = new ArrayList<>();
    if (!path.contains(" ")) spellings.add(path);
    spellings.add("'" + path + "'");
    spellings.add("\"" + path + "\"");
    List<WorktreeGit> commands = new ArrayList<>();
    for (String spelling : spellings) {
      String prefix = "git -C " + spelling + " ";
      commands.add(new WorktreeGit(tree, prefix + "add -- .", null));
      commands.add(new WorktreeGit(tree, prefix + "add -u", null));
      commands.add(new WorktreeGit(tree, prefix + "commit -m 'Update task work'", null));
      for (String branch : branches) {
        if (!Worktrees.validRunBranch(branch)) continue;
        commands.add(new WorktreeGit(tree, prefix + "merge --ff-only refs/heads/" + branch, branch));
        commands.add(new WorktreeGit(tree, prefix + "merge --no-edit refs/heads/" + branch, branch));
        commands.add(new WorktreeGit(tree, prefix + "branch --set-upstream-to=" + branch, branch));
        commands.add(new WorktreeGit(tree, prefix + "symbolic-ref refs/worktree/gaterook-base refs/heads/" + branch, branch));
      }
    }
    return List.copyOf(commands);
  }
}
