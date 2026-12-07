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

    // gh refused, signed out, or answered with another repository's pull request.
    Files.writeString(dir.resolve("bin/gh-mode"), "fail");
    assertThatThrownBy(() -> host.openWithCli(dir, origin, GITHUB, "gaterook/pay-311", "main", "t", body, false))
        .isInstanceOf(GitRunner.GitException.class).hasMessage("The GitHub CLI could not open the pull request: it is "
            + "signed out. Run gh auth login in a terminal.");
    Files.writeString(dir.resolve("bin/gh-mode"), "other");
    assertThatThrownBy(() -> host.openWithCli(dir, origin, GITHUB, "gaterook/pay-311", "main", "t", body, false))
        .isInstanceOf(GitRunner.GitException.class).hasMessageContaining("without the pull request's address");
    assertThatThrownBy(() -> host.openWithCli(dir, origin, GITHUB, "--force", "main", "t", body, false))
        .isInstanceOf(GitRunner.GitException.class);
  }

  private static final String HEAD = "a".repeat(40);
  private static final String MERGE = "b".repeat(40);

  /**
   * A gh that records each call's arguments and answers a read: {@code pr view} with view.json, {@code pr list} with
   * list.json, {@code api} with runs.json or status.json; "fail" in {@code gh-mode} makes it refuse.
   */
  private Path readingGh() throws Exception {
    Path bin = Files.createDirectories(dir.resolve("bin"));
    Path gh = bin.resolve("gh");
    Files.writeString(gh, """
        #!/bin/sh
        here=$(dirname "$0")
        printf '%s\\n' "$@" > "$here/args.txt"
        printf '%s\\n' "$@" >> "$here/calls.txt"
        if [ "$(cat "$here/gh-mode" 2>/dev/null)" = fail ]; then
          echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4
        fi
        if [ "$(cat "$here/gh-mode" 2>/dev/null)" = refuse ]; then
          echo "GraphQL: Could not resolve to a PullRequest with the number of 42." >&2; exit 1
        fi
        if [ "$1" = api ] && [ "$(cat "$here/gh-mode" 2>/dev/null)" = forbidden ]; then
          echo "gh: Resource not accessible by integration (HTTP 403)" >&2; exit 1
        fi
        if [ "$1" = api ] && [ "$(cat "$here/gh-mode" 2>/dev/null)" = limited ]; then
          echo "gh: API rate limit exceeded for user ID 1. (HTTP 403)" >&2; exit 1
        fi
        case "$1 $2" in
          "pr view") cat "$here/view.json";;
          "pr list") cat "$here/list.json";;
          api*) case "$3" in *check-runs*) cat "$here/runs.json";; *) cat "$here/status.json";; esac;;
        esac
        """);
    Files.setPosixFilePermissions(gh, PosixFilePermissions.fromString("rwx------"));
    return gh;
  }

  private void answer(String file, String json) throws Exception {
    Files.writeString(dir.resolve("bin").resolve(file), json);
  }

  @Test
  void theCliReadsAPullRequestWithCiOnItsHeadAndOnlyTheRepositorysOwn() throws Exception {
    PullRequestHost host = new PullRequestHost(new GitRunner(readingGh(), System::getenv));
    assertThat(host.canRead(origin, GITHUB)).isTrue();
    answer("view.json", """
        {"number":42,"url":"https://github.com/acme/shop/pull/42","state":"OPEN","mergedAt":null,
         "baseRefName":"main","headRefOid":"%s","mergeCommit":null,"statusCheckRollup":[
          {"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"},
          {"__typename":"CheckRun","status":"IN_PROGRESS","conclusion":""},
          {"__typename":"StatusContext","state":"SUCCESS"}]}
        """.formatted(HEAD));

    PullState open = host.viewWithCli(dir, origin, GITHUB, 42).orElseThrow();

    assertThat(open).isEqualTo(new PullState("https://github.com/acme/shop/pull/42", 42, PullState.OPEN, null, "main",
        HEAD, null, PullState.PENDING));
    assertThat(Files.readAllLines(dir.resolve("bin/args.txt"))).containsExactly("pr", "view", "42",
        "--repo=github.com/acme/shop",
        "--json=number,url,state,mergedAt,baseRefName,headRefOid,mergeCommit,statusCheckRollup");

    answer("view.json", """
        {"number":42,"url":"https://github.com/Acme/Shop/pull/42","state":"MERGED",
         "mergedAt":"2026-12-06T10:42:00Z","baseRefName":"main","headRefOid":"%s","mergeCommit":{"oid":"%s"},
         "statusCheckRollup":[{"__typename":"CheckRun","status":"COMPLETED","conclusion":"FAILURE"}]}
        """.formatted(HEAD, MERGE));
    PullState merged = host.viewWithCli(dir, origin, GITHUB, 42).orElseThrow();
    assertThat(merged.merged()).isTrue();
    assertThat(merged.mergedAt()).isEqualTo(java.time.Instant.parse("2026-12-06T10:42:00Z"));
    assertThat(merged.mergeSha()).isEqualTo(MERGE);
    assertThat(merged.ci()).isEqualTo(PullState.FAILED);

    // Another repository's pull request, or an answer without one, is no answer.
    answer("view.json", "{\"number\":42,\"url\":\"https://github.com/evil/shop/pull/42\",\"state\":\"OPEN\"}");
    assertThatThrownBy(() -> host.viewWithCli(dir, origin, GITHUB, 42)).isInstanceOf(GitRunner.GitException.class)
        .hasMessageContaining("another pull request");
    answer("view.json", "not json");
    assertThatThrownBy(() -> host.viewWithCli(dir, origin, GITHUB, 42)).isInstanceOf(GitRunner.GitException.class);

    // Signed out: what to run. Refused otherwise: what gh said.
    Files.writeString(dir.resolve("bin/gh-mode"), "fail");
    assertThatThrownBy(() -> host.viewWithCli(dir, origin, GITHUB, 42)).isInstanceOf(GitRunner.GitException.class)
        .hasMessage("The GitHub CLI could not read the pull request: it is signed out. Run gh auth login in a terminal, "
            + "and GateRook reads it again.");
    Files.writeString(dir.resolve("bin/gh-mode"), "refuse");
    assertThatThrownBy(() -> host.viewWithCli(dir, origin, GITHUB, 42)).isInstanceOf(GitRunner.GitException.class)
        .hasMessage("The GitHub CLI could not read the pull request: GraphQL: Could not resolve to a PullRequest with "
            + "the number of 42.");

    // No CLI, a host that isn't GitHub's or no number: gh isn't asked.
    Files.delete(dir.resolve("bin/gh-mode"));
    Files.delete(dir.resolve("bin/args.txt"));
    GitRemotes.Remote gitlab = GitRemotes.parse("https://gitlab.com/acme/shop.git").orElseThrow();
    assertThat(host.canRead(gitlab, GITHUB)).isFalse();
    assertThat(host.viewWithCli(dir, gitlab, GITHUB, 42)).isEmpty();
    assertThat(host.viewWithCli(dir, origin, GITHUB, 0)).isEmpty();
    assertThat(new PullRequestHost(null).canRead(origin, GITHUB)).isFalse();
    assertThat(new PullRequestHost(null).viewWithCli(dir, origin, GITHUB, 42)).isEmpty();
    assertThat(dir.resolve("bin/args.txt")).doesNotExist();
  }

  @Test
  void theCliFindsThePullRequestOfTheRunsBranchButNotAForksOfTheSameName() throws Exception {
    PullRequestHost host = new PullRequestHost(new GitRunner(readingGh(), System::getenv));
    answer("list.json", """
        [{"number":51,"url":"https://github.com/acme/shop/pull/51","state":"OPEN","headRefName":"gaterook/pay-311",
          "isCrossRepository":true,"baseRefName":"main","headRefOid":"%s","statusCheckRollup":[]},
         {"number":44,"url":"https://github.com/acme/shop/pull/44","state":"OPEN","headRefName":"gaterook/pay-311",
          "isCrossRepository":false,"baseRefName":"main","headRefOid":"%s","mergeCommit":null,
          "statusCheckRollup":[]}]
        """.formatted(MERGE, HEAD));

    assertThat(host.findWithCli(dir, origin, GITHUB, "gaterook/pay-311")).contains(new PullState(
        "https://github.com/acme/shop/pull/44", 44, PullState.OPEN, null, "main", HEAD, null, PullState.NONE));
    assertThat(Files.readAllLines(dir.resolve("bin/args.txt"))).containsExactly("pr", "list",
        "--repo=github.com/acme/shop", "--head=gaterook/pay-311", "--state=all", "--limit=10",
        "--json=number,url,state,mergedAt,baseRefName,headRefName,headRefOid,mergeCommit,isCrossRepository,"
            + "statusCheckRollup");

    answer("list.json", "[]");
    assertThat(host.findWithCli(dir, origin, GITHUB, "gaterook/pay-311")).isEmpty();
    assertThatThrownBy(() -> host.findWithCli(dir, origin, GITHUB, "--web")).isInstanceOf(GitRunner.GitException.class);
  }

  @Test
  void theCliReadsCiOnACommitFromItsCheckRunsAndStatuses() throws Exception {
    PullRequestHost host = new PullRequestHost(new GitRunner(readingGh(), System::getenv));
    answer("runs.json", "{\"total_count\":2,\"check_runs\":[{\"status\":\"completed\",\"conclusion\":\"success\"},"
        + "{\"status\":\"completed\",\"conclusion\":\"skipped\"}]}");
    answer("status.json", "{\"state\":\"pending\",\"total_count\":0,\"statuses\":[]}");

    assertThat(host.checksWithCli(dir, origin, GITHUB, MERGE)).contains(PullState.PASSED);
    assertThat(Files.readString(dir.resolve("bin/calls.txt"))).contains("api\n--hostname=github.com\n"
        + "repos/acme/shop/commits/" + MERGE + "/check-runs?per_page=100\n", "api\n--hostname=github.com\n"
        + "repos/acme/shop/commits/" + MERGE + "/status\n");

    answer("status.json", "{\"state\":\"failure\",\"total_count\":1,\"statuses\":[{\"state\":\"failure\"}]}");
    assertThat(host.checksWithCli(dir, origin, GITHUB, MERGE)).contains(PullState.FAILED);
    answer("runs.json", "{\"total_count\":0,\"check_runs\":[]}");
    answer("status.json", "{\"state\":\"pending\",\"total_count\":0,\"statuses\":[]}");
    assertThat(host.checksWithCli(dir, origin, GITHUB, MERGE)).contains(PullState.NONE);

    // Only a commit's full name goes to gh.
    assertThatThrownBy(() -> host.checksWithCli(dir, origin, GITHUB, "HEAD~1"))
        .isInstanceOf(GitRunner.GitException.class);
  }

  @Test
  void ciTheHostRefusesToShowIsUnknownWhileARateLimitIsReadAgain() throws Exception {
    PullRequestHost host = new PullRequestHost(new GitRunner(readingGh(), System::getenv));
    // A sign-in that may read the pull request but not its checks: GateRook can't read CI, which lets it through.
    Files.writeString(dir.resolve("bin/gh-mode"), "forbidden");
    assertThat(host.checksWithCli(dir, origin, GITHUB, MERGE)).contains(PullState.UNKNOWN);
    // A rate limit passes: the read fails, and the next one tries again.
    Files.writeString(dir.resolve("bin/gh-mode"), "limited");
    assertThatThrownBy(() -> host.checksWithCli(dir, origin, GITHUB, MERGE))
        .isInstanceOf(GitRunner.GitException.class).hasMessageContaining("rate limit");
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
