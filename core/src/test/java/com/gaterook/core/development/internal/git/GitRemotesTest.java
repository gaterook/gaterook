package com.gaterook.core.development.internal.git;

import static com.gaterook.core.development.internal.git.TestRepos.git;
import static org.assertj.core.api.Assertions.assertThat;

import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

/** Every way to write a repository's address comes to one host, owner and name, matched to a GitHub repository. */
class GitRemotesTest {

  @TempDir
  Path dir;

  @Test
  void theUsualFormsOfAnAddressAreTheSameRepository() {
    for (String url : new String[] {"git@github.com:acme/api.git", "git@github.com:acme/api", "ssh://git@github.com/acme/api.git",
        "ssh://git@github.com:22/acme/api", "https://github.com/acme/api", "https://github.com/acme/api.git",
        "https://user@GitHub.com/acme/api.git/", "git+ssh://git@github.com/acme/api.git", " https://github.com/acme/api\n"}) {
      GitRemotes.Remote r = GitRemotes.parse(url).orElseThrow(() -> new AssertionError(url));
      assertThat(r).as(url).isEqualTo(new GitRemotes.Remote("github.com", "acme", "api"));
      assertThat(r.is("github.com", "ACME/API")).as(url).isTrue();
    }
    assertThat(GitRemotes.parse("git@ghe.example.test:team/shop.git").orElseThrow())
        .isEqualTo(new GitRemotes.Remote("ghe.example.test", "team", "shop"));
  }

  @Test
  void otherAddressesAreNotRepositoriesOfATracker() {
    for (String url : new String[] {null, "", "/srv/git/api.git", "file:///srv/git/acme/api.git", "https://github.com/acme",
        "https://github.com/acme/api/tree/main", "git@github.com:acme/..", "git@github.com:../api",
        "https://github.com/./api", "ftp://github.com/acme/api", "github.com", "https://github.com/a b/api"}) {
      assertThat(GitRemotes.parse(url)).as(String.valueOf(url)).isEmpty();
    }
    GitRemotes.Remote api = GitRemotes.parse("git@github.com:acme/api.git").orElseThrow();
    assertThat(api.is("ghe.example.test", "acme/api")).isFalse();
    assertThat(api.is("github.com", "acme/api-v2")).isFalse();
    assertThat(api.is(null, "acme/api")).isFalse();
  }

  @Test
  void aGitHubConnectionsRepositoriesComeFromItsWebHost() {
    assertThat(GitRemotes.gitHubHost("https://api.github.com")).isEqualTo("github.com");
    assertThat(GitRemotes.gitHubHost("https://GHE.example.test/api/v3")).isEqualTo("ghe.example.test");
    assertThat(GitRemotes.gitHubHost(null)).isNull();
    assertThat(GitRemotes.gitHubHost("not a url")).isNull();
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void theOriginOfAFolderIsRead() throws Exception {
    Path repo = TestRepos.init(dir.resolve("shop"));
    GitRemotes remotes = new GitRemotes(TestRepos.GIT);

    assertThat(remotes.origin(repo)).isEmpty();
    git(repo, "remote", "add", "origin", "git@github.com:acme/shop.git");
    assertThat(remotes.origin(repo)).contains(new GitRemotes.Remote("github.com", "acme", "shop"));
    assertThat(remotes.origin(Files.createDirectory(dir.resolve("plain")))).isEmpty();
  }
}
