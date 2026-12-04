package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.internal.broker.PathPolicy;
import com.gaterook.core.development.internal.git.GitRunner;
import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.development.internal.session.AgentSession;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/**
 * What the protected places of a worktree ({@link AgentSession#PROTECTED}) hold where they differ from its last
 * commit, ignored files included: one {@code git status} limited to them and a hash of each file it lists. Taken
 * before and after a turn of an agent whose changes GateRook doesn't see each of (Codex or Claude Code in its
 * sandbox, any agent with Bypass permissions), it shows what changed there in the turn. Names match as
 * {@link PathPolicy#guarded} matches them: in any case, trailing dots and spaces dropped.
 */
public final class ProtectedPlaces {

  /** Files larger than this are compared by size and time, not read. */
  private static final long MAX_READ = 16L * 1024 * 1024;

  private ProtectedPlaces() {}

  /**
   * Each protected file that differs from the last commit, by its path from the worktree's top, with what it holds
   * now: a hash of its content, its link's target, or {@code gone}.
   */
  public static Map<String, String> snapshot(GitRunner git, Path worktree) throws GitException {
    // No optional lock, no file system monitor: status writes nothing and runs nothing of the repository's.
    List<String> args = new ArrayList<>(List.of("-c", "core.fsmonitor=false", "status", "--porcelain", "-z",
        "--untracked-files=all", "--ignored=traditional", "--no-renames", "--"));
    for (String p : AgentSession.PROTECTED) {
      if (!p.equals(".git")) {
        // Any case, and names with what Windows drops after them; guarded() keeps only the real matches.
        args.add(":(top,icase)" + p.replace("/", "*/") + "*");
      }
    }
    GitRunner.Result r = git.run(worktree, GitRunner.TIMEOUT, Map.of("GIT_OPTIONAL_LOCKS", "0"),
        args.toArray(String[]::new));
    if (!r.ok()) {
      throw new GitException("git could not list the protected places: " + r.problem());
    }
    Map<String, String> held = new TreeMap<>();
    for (String entry : r.out().split("\0")) {
      if (entry.length() > 3 && guarded(entry.substring(3))) {
        held.put(entry.substring(3), what(worktree.resolve(entry.substring(3))));
      }
    }
    return held;
  }

  /** The paths whose content differs in {@code after} from {@code before}: new or changed again since. */
  public static List<String> changed(Map<String, String> before, Map<String, String> after) {
    return after.entrySet().stream().filter(e -> !e.getValue().equals(before.get(e.getKey())))
        .map(Map.Entry::getKey).toList();
  }

  private static boolean guarded(String path) {
    try {
      return PathPolicy.guarded(Path.of(path));
    } catch (InvalidPathException e) {
      return true;
    }
  }

  /** What a file holds, never following a link. */
  private static String what(Path file) {
    try {
      BasicFileAttributes a = Files.readAttributes(file, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
      if (a.isSymbolicLink()) {
        return "link " + Files.readSymbolicLink(file);
      }
      if (!a.isRegularFile()) {
        return "other";
      }
      if (a.size() > MAX_READ) {
        return "large " + a.size() + " " + a.lastModifiedTime().toMillis();
      }
      MessageDigest digest = MessageDigest.getInstance("SHA-256");
      try (InputStream in = Files.newInputStream(file, LinkOption.NOFOLLOW_LINKS)) {
        byte[] buf = new byte[8192];
        for (int n = in.read(buf); n >= 0; n = in.read(buf)) {
          digest.update(buf, 0, n);
        }
      }
      return HexFormat.of().formatHex(digest.digest());
    } catch (NoSuchFileException e) {
      return "gone";
    } catch (IOException | NoSuchAlgorithmException e) {
      return "unread";
    }
  }
}
