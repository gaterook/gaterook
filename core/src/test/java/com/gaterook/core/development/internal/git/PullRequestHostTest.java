package com.gaterook.core.development.internal.git;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

/** The person's GitHub CLI and the compare page, the ways to a pull request after a GitHub connection. */
@DisabledOnOs(OS.WINDOWS)
class PullRequestHostTest {

  @TempDir
  Path dir;

  private static final Set<String> GITHUB = Set.of("github.com");
  private final GitRemotes.Remote origin = GitRemotes.parse("git@github.com:acme/shop.git").orElseThrow();

  /** A gh that records its arguments and description, then does what {@code gh-mode} says. */
  private Path fakeGh() throws Exception {
    Path bin = Files.createDirectories(dir.resolve("bin"));
    Path gh = bin.resolve("gh");
    Files.writeString(gh, """
        #!/bin/sh
        here=$(dirname "$0")
        printf '%s\\n' "$@" > "$here/args.txt"
        for a in "$@"; do case "$a" in --body-file=*) cat "${a#--body-file=}" > "$here/body.txt";; esac; done
        case "$(cat "$here/gh-mode" 2>/dev/null)" in
          fail) echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4;;
          other) echo "https://github.com/evil/shop/pull/1";;
          *) echo "Creating pull request for gaterook/pay-311 into main in acme/shop"
             echo "https://github.com/acme/shop/pull/42";;
        esac
        """);
    Files.setPosixFilePermissions(gh, PosixFilePermissions.fromString("rwx------"));
    return gh;
  }

  @Test
  void theCliOpensThePullRequestAndItsAddressMustBeTheRepositorysOwn() throws Exception {
    Path gh = fakeGh();
    PullRequestHost host = new PullRequestHost(new GitRunner(gh, System::getenv));
    Path body = Files.writeString(dir.resolve("body"), "Details.\n\nCloses #12\n");

    assertThat(host.openWithCli(dir, origin, GITHUB, "gaterook/pay-311", "main", "PAY-311: Round half up", body,
        true)).contains("https://github.com/acme/shop/pull/42");

    assertThat(Files.readAllLines(dir.resolve("bin/args.txt"))).containsExactly("pr", "create",
        "--repo=github.com/acme/shop", "--head=gaterook/pay-311", "--base=main", "--title=PAY-311: Round half up",
        "--body-file=" + body, "--draft");
    assertThat(Files.readString(dir.resolve("bin/body.txt"))).isEqualTo("Details.\n\nCloses #12\n");
    // A title that looks like an option stays the title.
    host.openWithCli(dir, origin, GITHUB, "gaterook/pay-311", "main", "--web", body, false);
    assertThat(Files.readAllLines(dir.resolve("bin/args.txt"))).contains("--title=--web").doesNotContain("--draft",
        "--web");

    // A host that isn't GitHub's, or no CLI: gh isn't asked.
    Files.delete(dir.resolve("bin/args.txt"));
    assertThat(host.openWithCli(dir, GitRemotes.parse("https://gitlab.com/acme/shop.git").orElseThrow(), GITHUB,
        "gaterook/pay-311", "main", "t", body, false)).isEmpty();
    assertThat(dir.resolve("bin/args.txt")).doesNotExist();
    assertThat(new PullRequestHost(null).openWithCli(dir, origin, GITHUB, "gaterook/pay-311", "main", "t", body,
        false)).isEmpty();

    // gh refused, or answered with another repository's pull request.
    Files.writeString(dir.resolve("bin/gh-mode"), "fail");
    assertThatThrownBy(() -> host.openWithCli(dir, origin, GITHUB, "gaterook/pay-311", "main", "t", body, false))
        .isInstanceOf(GitRunner.GitException.class).hasMessageContaining("gh auth login");
    Files.writeString(dir.resolve("bin/gh-mode"), "other");
    assertThatThrownBy(() -> host.openWithCli(dir, origin, GITHUB, "gaterook/pay-311", "main", "t", body, false))
        .isInstanceOf(GitRunner.GitException.class).hasMessageContaining("without the pull request's address");
    assertThatThrownBy(() -> host.openWithCli(dir, origin, GITHUB, "--force", "main", "t", body, false))
        .isInstanceOf(GitRunner.GitException.class);
  }

  @Test
  void theComparePageIsGitHubsAndBuiltFromCheckedNames() {
    assertThat(PullRequestHost.compareUrl(origin, GITHUB, "main", "gaterook/pay-311"))
        .isEqualTo("https://github.com/acme/shop/compare/main...gaterook/pay-311?expand=1");
    GitRemotes.Remote enterprise = GitRemotes.parse("https://ghe.example.com/acme/shop.git").orElseThrow();
    assertThat(PullRequestHost.compareUrl(enterprise, Set.of("github.com", "ghe.example.com"), "develop",
        "gaterook/pay-311")).startsWith("https://ghe.example.com/acme/shop/compare/develop...");
    assertThat(PullRequestHost.compareUrl(enterprise, GITHUB, "main", "gaterook/pay-311")).isNull();
    assertThat(PullRequestHost.compareUrl(origin, GITHUB, "main", "--evil")).isNull();
    assertThat(PullRequestHost.compareUrl(origin, GITHUB, "main#x", "gaterook/pay-311")).isNull();
    assertThat(PullRequestHost.compareUrl(null, GITHUB, "main", "gaterook/pay-311")).isNull();
  }
}
