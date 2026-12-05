package com.gaterook.core.development.internal.broker;

import com.gaterook.core.development.internal.session.AgentSession;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Where a path an agent names really is: inside the run's worktree or its scratchpad, in a protected place of the
 * worktree, inside a folder the person attached (read only), or outside all of them. The scratchpad, a folder of the
 * run's own in the system's temporary folder, counts as the worktree: the run's mode decides its reads and changes.
 * A path is resolved the way the system will: relative to the worktree, links followed as far as something exists,
 * so a link out of the worktree, a dangling link and {@code ..} after a missing folder are all outside, and a link
 * into a protected place is protected. The protected places are {@link AgentSession#PROTECTED}: the worktree's
 * {@code .git} file (changing it would point git at another repository), what configures the agents, the editors,
 * git hooks and CI; their names match in any case, as on a file system that ignores case.
 */
public final class PathPolicy {

  /** Where a path is. */
  public enum Place { WORKTREE, PROTECTED, READ_ONLY, OUTSIDE }

  private final Path worktree;
  private final List<Path> readOnly;
  private final List<Path> repositories;
  private final Path scratch;

  /**
   * @param worktree the run's worktree, a real path
   * @param readOnly the folders the person attached, real paths
   */
  public PathPolicy(Path worktree, List<Path> readOnly) {
    this(worktree, readOnly, List.of(worktree));
  }

  public PathPolicy(Path worktree, List<Path> readOnly, List<Path> repositories) {
    this(worktree, readOnly, repositories, null);
  }

  /** @param scratch the run's scratchpad, a real path; {@code null} when it has none */
  public PathPolicy(Path worktree, List<Path> readOnly, List<Path> repositories, Path scratch) {
    this.worktree = worktree;
    this.repositories = List.copyOf(repositories);
    this.readOnly = new CopyOnWriteArrayList<>(readOnly);
    this.scratch = scratch;
  }

  public Path worktree() {
    return worktree;
  }

  /** The run's repositories: the worktree itself, or the repositories of a workspace, which is then the worktree. */
  public List<Path> repositories() {
    return repositories;
  }

  /** The run's scratchpad in the system's temporary folder, a real path; {@code null} when it has none. */
  public Path scratch() {
    return scratch;
  }

  /** A folder the person attached while the run works: the agent may read it from now on. */
  public void attach(Path folder) {
    if (!readOnly.contains(folder)) {
      readOnly.add(folder);
    }
  }

  /** The folders the agent may read, in the order they were attached. */
  public List<Path> readOnly() {
    return List.copyOf(readOnly);
  }

  public Place place(String path) {
    Path resolved = resolve(path);
    if (resolved == null) {
      return Place.OUTSIDE;
    }
    for (Path repository : repositories) {
      if (resolved.startsWith(repository)) {
        return guarded(repository.relativize(resolved)) ? Place.PROTECTED : Place.WORKTREE;
      }
    }
    if (scratch != null && resolved.startsWith(scratch)) {
      return Place.WORKTREE;
    }
    if (resolved.startsWith(worktree)) {
      // The shared directory is only a container. Only the checked-out repositories are editable.
      return Place.READ_ONLY;
    }
    for (Path folder : readOnly) {
      if (resolved.startsWith(folder)) {
        return Place.READ_ONLY;
      }
    }
    return Place.OUTSIDE;
  }

  /** Every path is in one of {@code allowed}; {@code false} for no paths. */
  public boolean allIn(List<String> paths, Place... allowed) {
    if (paths.isEmpty()) {
      return false;
    }
    for (String p : paths) {
      Place place = place(p);
      boolean ok = false;
      for (Place a : allowed) {
        ok |= a == place;
      }
      if (!ok) {
        return false;
      }
    }
    return true;
  }

  /** Some path is in {@code place}. */
  public boolean anyIn(List<String> paths, Place place) {
    return paths.stream().anyMatch(p -> place(p) == place);
  }

  /**
   * Whether {@code inside}, a path from the worktree's top folder, is or is under one of
   * {@link AgentSession#PROTECTED}. Names compare without case and without trailing dots and spaces, which Windows
   * drops.
   */
  public static boolean guarded(Path inside) {
    for (String p : AgentSession.PROTECTED) {
      String[] parts = p.split("/");
      boolean match = inside.getNameCount() >= parts.length;
      for (int i = 0; match && i < parts.length; i++) {
        match = inside.getName(i).toString().toLowerCase(Locale.ROOT).replaceAll("[. ]+$", "")
            .equals(parts[i].toLowerCase(Locale.ROOT));
      }
      if (match) {
        return true;
      }
    }
    return false;
  }

  /**
   * The real path {@code text} names: the deepest part that exists (a link must lead somewhere), real, and the rest
   * appended; {@code null} when it can't be known.
   */
  public Path resolve(String text) {
    return resolve(text, worktree);
  }

  /** {@link #resolve(String)}, a relative path read from {@code base}. */
  public Path resolve(String text, Path base) {
    if (text == null || text.isBlank() || text.indexOf('\0') >= 0) {
      return null;
    }
    Path p;
    try {
      p = Path.of(text.startsWith("~/") ? System.getProperty("user.home") + text.substring(1) : text);
    } catch (InvalidPathException e) {
      return null;
    }
    if (!p.isAbsolute()) {
      p = base.resolve(p);
    }
    Path existing = p;
    while (existing != null && !Files.exists(existing, LinkOption.NOFOLLOW_LINKS)) {
      existing = existing.getParent();
    }
    if (existing == null) {
      return null;
    }
    Path rest = existing.relativize(p);
    for (Path part : rest) {
      if (part.toString().equals("..")) {
        return null;
      }
    }
    try {
      if (Files.isSymbolicLink(existing) && !Files.exists(existing)) {
        return null;
      }
      return existing.toRealPath().resolve(rest).normalize();
    } catch (IOException e) {
      return null;
    }
  }
}
