package com.gaterook.core.development.internal.git;

import static org.assertj.core.api.Assertions.assertThat;

import java.nio.file.Files;
import java.nio.file.Path;

/** Real git repositories in a test's folder, committed without the user's identity, signing or hooks. */
public final class TestRepos {

  public static final GitRunner GIT = GitRunner.forThisComputer().orElseThrow();

  private TestRepos() {}

  /** git in {@code dir} with a fixed identity and no signing; the command must succeed. */
  public static String git(Path dir, String... args) throws Exception {
    String[] all = new String[args.length + 8];
    System.arraycopy(new String[] {"-c", "user.name=Test", "-c", "user.email=test@example.test", "-c",
        "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"}, 0, all, 0, 8);
    System.arraycopy(args, 0, all, 8, args.length);
    GitRunner.Result r = GIT.run(dir, all);
    assertThat(r.ok()).as("git " + String.join(" ", args) + ": " + r.err()).isTrue();
    return r.line();
  }

  /** A repository on {@code main} with one commit. */
  public static Path init(Path dir) throws Exception {
    Files.createDirectories(dir);
    git(dir, "init", "-q", "-b", "main");
    return commit(dir, "README.md", "hello\n", "first");
  }

  /** Writes a file and commits it; returns the repository. */
  public static Path commit(Path repo, String file, String text, String message) throws Exception {
    Files.writeString(repo.resolve(file), text);
    git(repo, "add", file);
    git(repo, "commit", "-q", "-m", message);
    return repo;
  }

  public static String head(Path repo) throws Exception {
    return git(repo, "rev-parse", "HEAD");
  }
}
