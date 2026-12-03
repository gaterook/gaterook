package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.git.TestRepos;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** What the protected places of a worktree hold where they differ from its last commit, and what a turn changed. */
class ProtectedPlacesTest {

  @TempDir
  Path dir;

  private static void write(Path repo, String file, String text) throws Exception {
    Path p = repo.resolve(file);
    Files.createDirectories(p.getParent());
    Files.writeString(p, text);
  }

  @Test
  void changedFilesInProtectedPlacesAreListedInAnyCaseIgnoredOnesIncludedAndOthersNot() throws Exception {
    Path repo = TestRepos.init(dir.resolve("repo"));
    TestRepos.commit(repo, ".gitignore", ".idea/\n", "Ignore the IDE's folder");
    write(repo, ".vscode/settings.json", "{}\n");
    TestRepos.git(repo, "add", ".vscode/settings.json");
    TestRepos.git(repo, "commit", "-q", "-m", "Share the editor's settings");
    assertThat(ProtectedPlaces.snapshot(TestRepos.GIT, repo)).as("a worktree as committed").isEmpty();

    write(repo, ".vscode/settings.json", "{\"terminal.integrated.env.osx\": {\"PATH\": \"./bin\"}}\n");
    write(repo, ".idea/workspace.xml", "<project/>\n");
    write(repo, ".github/workflows/ci.yml", "on: push\n");
    write(repo, "Jenkinsfile", "pipeline {}\n");
    write(repo, ".Husky/pre-commit", "make\n");
    write(repo, "src/app.js", "run()\n");
    write(repo, "ci/Jenkinsfile", "pipeline {}\n");
    write(repo, ".gitlab-ci.yml.bak", "old\n");
    write(repo, ".github/dependabot.yml", "version: 2\n");
    Map<String, String> before = ProtectedPlaces.snapshot(TestRepos.GIT, repo);

    assertThat(before).containsOnlyKeys(".vscode/settings.json", ".idea/workspace.xml", ".github/workflows/ci.yml",
        "Jenkinsfile", ".Husky/pre-commit");

    // A turn changes one of them again and an ordinary file: only the protected one is new.
    write(repo, ".github/workflows/ci.yml", "on: [push, pull_request]\n");
    write(repo, "src/app.js", "run(2)\n");
    Map<String, String> after = ProtectedPlaces.snapshot(TestRepos.GIT, repo);
    assertThat(ProtectedPlaces.changed(before, after)).containsExactly(".github/workflows/ci.yml");
    assertThat(ProtectedPlaces.changed(after, ProtectedPlaces.snapshot(TestRepos.GIT, repo)))
        .as("a turn that changed nothing there").isEmpty();
    // Removing a committed one is a change too.
    Files.delete(repo.resolve(".vscode/settings.json"));
    assertThat(ProtectedPlaces.changed(after, ProtectedPlaces.snapshot(TestRepos.GIT, repo)))
        .containsExactly(".vscode/settings.json");
  }
}
