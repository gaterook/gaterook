package com.gaterook.core.development.internal.git;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.development.internal.git.PullRequestHost.Pull;
import com.gaterook.core.development.internal.git.PullRequestHost.Target;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

@DisabledOnOs(OS.WINDOWS)
class PullRequestHostTest {

  private static final GitRemotes.Remote ORIGIN = GitRemotes.parse("git@github.com:acme/shop.git").orElseThrow();
  private static final String HEAD = "gaterook/pay-311";
  private static final String SHA = "a".repeat(40);
  private static final Target TARGET = new Target("https://github.com/acme/shop/pull/42", 42, "main", SHA);
  private static final Pull OPEN = new Pull(TARGET, "open", false, "Ship order details", 115, 9);
  private static final String PR = """
      {"url":"https://github.com/acme/shop/pull/42","number":42,"state":"OPEN","baseRefName":"main",
       "headRefName":"gaterook/pay-311","headRefOid":"%s","isDraft":false,"isCrossRepository":false,
       "title":"Ship order details","additions":115,"deletions":9}
      """.formatted(SHA);

  @TempDir Path dir;
  private PullRequestHost host;

  @BeforeEach
  void fakeGitHub() throws Exception {
    Path gh = Files.writeString(dir.resolve("gh"), """
        #!/bin/sh
        printf '%s\\n' "$*" >> calls
        if [ -e refuse ]; then echo 'private diagnostics' >&2; exit 4; fi
        case "$1 $2 $3" in
          "pr list "*) cat list;;
          "pr view "*) cat view;;
          "pr ready "*) cp updated view;;
          "api "*"/merge") cat merge;;
          "api "*"/git/ref/heads/"*) cat ref;;
          *) exit 1;;
        esac
        """);
    Files.setPosixFilePermissions(gh, PosixFilePermissions.fromString("rwx------"));
    host = new PullRequestHost(new GitRunner(gh, System::getenv));
  }

  private void list(String... prs) throws Exception {
    Files.writeString(dir.resolve("list"), "[" + String.join(",", prs) + "]");
  }

  @Test
  void prefersTheOpenPullFromThisRepositoryAndIgnoresForksAndOtherBranches() throws Exception {
    list(PR.replace("isCrossRepository\":false", "isCrossRepository\":true"), PR.replace(HEAD, "another"));
    assertThat(host.find(dir, ORIGIN, HEAD, "main")).isEmpty();
    String closed = PR.replace("OPEN", "CLOSED").replace("42", "45");
    String merged = PR.replace("OPEN", "MERGED").replace("42", "43");
    list(closed, merged);
    assertThat(host.find(dir, ORIGIN, HEAD, "main")).extracting(Pull::state).containsExactly("closed");
    list(merged);
    assertThat(host.find(dir, ORIGIN, HEAD, "main")).extracting(Pull::state).containsExactly("merged");
    list(closed, PR.replace("isDraft\":false", "isDraft\":true"));
    assertThat(host.find(dir, ORIGIN, HEAD, "main")).extracting(Pull::draft).containsExactly(true);
    String release = PR.replace("main", "release").replace("42", "47");
    list(closed, release);
    assertThat(host.find(dir, ORIGIN, HEAD, "main")).extracting(p -> p.target().base()).containsExactly("release");
    list(closed, release, PR);
    assertThat(host.find(dir, ORIGIN, HEAD, "main")).containsExactly(OPEN, new Pull(
        new Target("https://github.com/acme/shop/pull/47", 47, "release", SHA), "open", false, "Ship order details", 115, 9));
    assertThat(Files.readAllLines(dir.resolve("calls"))).allMatch(line ->
        line.startsWith("pr list --repo=github.com/acme/shop --head=" + HEAD + " --state=all ")
            && !line.contains("--base") && line.contains("title") && line.contains("additions") && line.contains("deletions"));
  }

  @Test
  void anUnsupportedBaseInTheHistoryDoesNotHideAnOpenPullOrAllowActionsOnThatBase() throws Exception {
    String unsupported = "release/2+hotfix";
    list(PR.replace("main", unsupported).replace("42", "41").replace("OPEN", "CLOSED"), PR);
    assertThat(host.find(dir, ORIGIN, HEAD, "main")).containsExactly(OPEN);

    Files.writeString(dir.resolve("view"), PR.replace("main", unsupported));
    var target = new Target(TARGET.url(), TARGET.number(), unsupported, SHA);
    assertThatThrownBy(() -> host.merge(dir, ORIGIN, HEAD, target)).isInstanceOf(GitException.class);
    assertThatThrownBy(() -> host.draft(dir, ORIGIN, HEAD, target)).isInstanceOf(GitException.class);
    assertThat(Files.readString(dir.resolve("calls"))).doesNotContain("api ", "pr ready");
  }

  @Test
  void verifiesBothThePublishedBranchAndTheCommitBeforeOpeningTheForm() throws Exception {
    String ref = """
        {"ref":"refs/heads/gaterook/pay-311","object":{"type":"commit","sha":"%s"}}
        """.formatted(SHA);
    for (String changed : List.of(ref.replace(HEAD, "another"), ref.replace(SHA, "b".repeat(40)),
        ref.replace("commit", "tag"))) {
      Files.writeString(dir.resolve("ref"), changed);
      assertThatThrownBy(() -> host.compare(dir, ORIGIN, HEAD, "release/next", SHA)).isInstanceOf(GitException.class);
    }
    Files.writeString(dir.resolve("ref"), ref);
    assertThat(host.compare(dir, ORIGIN, HEAD, "release/next", SHA))
        .isEqualTo("https://github.com/acme/shop/compare/release/next...gaterook/pay-311?expand=1");
    assertThat(Files.readAllLines(dir.resolve("calls"))).containsOnly(
        "api --hostname=github.com repos/acme/shop/git/ref/heads/" + HEAD);
  }

  @Test
  void rechecksThePullAndBindsTheMergeToTheReviewedCommit() throws Exception {
    Files.writeString(dir.resolve("view"), PR.replace("Ship order details", "Updated name"));
    Files.writeString(dir.resolve("merge"), "{\"merged\":true}");
    Pull merged = host.merge(dir, ORIGIN, HEAD, TARGET);
    assertThat(merged.state()).isEqualTo("merged");
    assertThat(merged.title()).isEqualTo("Updated name");
    List<String> calls = Files.readAllLines(dir.resolve("calls"));
    assertThat(calls).hasSize(2);
    assertThat(calls.getFirst()).startsWith("pr view 42 --repo=github.com/acme/shop ");
    assertThat(calls.getLast()).isEqualTo("api --hostname=github.com repos/acme/shop/pulls/42/merge --method=PUT -f sha=" + SHA);
    Files.writeString(dir.resolve("merge"), "{\"merged\":false}");
    assertThatThrownBy(() -> host.merge(dir, ORIGIN, HEAD, TARGET)).isInstanceOf(GitException.class);
  }

  @Test
  void convertsOnlyTheSelectedPullAndVerifiesTheDraftWithGitHub() throws Exception {
    String draft = PR.replace("isDraft\":false", "isDraft\":true");
    Files.writeString(dir.resolve("view"), PR);
    Files.writeString(dir.resolve("updated"), draft);
    Pull result = host.draft(dir, ORIGIN, HEAD, TARGET);
    assertThat(result.draft()).isTrue();
    assertThat(result.target()).isEqualTo(TARGET);
    List<String> calls = Files.readAllLines(dir.resolve("calls"));
    assertThat(calls).hasSize(3);
    assertThat(calls.getFirst()).startsWith("pr view 42 --repo=github.com/acme/shop ");
    assertThat(calls.get(1)).isEqualTo("pr ready --undo --repo=github.com/acme/shop 42");
    assertThat(calls.getLast()).isEqualTo(calls.getFirst());
    for (String changed : List.of(PR, draft.replace(SHA, "b".repeat(40)), draft.replace("main", "release"))) {
      Files.writeString(dir.resolve("view"), PR);
      Files.writeString(dir.resolve("updated"), changed);
      assertThatThrownBy(() -> host.draft(dir, ORIGIN, HEAD, TARGET)).isInstanceOf(GitException.class);
    }
  }

  @Test
  void noMutationOfChangedClosedDraftForeignOrMalformedPulls() throws Exception {
    for (String changed : List.of(PR.replace("main", "release"), PR.replace(HEAD, "another"),
        PR.replace("isCrossRepository\":false", "isCrossRepository\":true"), PR.replace("42", "43"),
        PR.replace(SHA, "b".repeat(40)), PR.replace("OPEN", "CLOSED"), PR.replace("OPEN", "MERGED"),
        PR.replace("isDraft\":false", "isDraft\":true"), PR.replace("shop", "other"), PR.replace("pull/42", "pull/43"),
        PR.replace("isDraft", "missing"), PR.replace("OPEN", "UNKNOWN"), PR.replace(SHA, "abc"),
        PR.replace("115", "-1"), PR.replace("title", "missing"), "invalid")) {
      Files.writeString(dir.resolve("view"), changed);
      assertThatThrownBy(() -> host.merge(dir, ORIGIN, HEAD, TARGET)).isInstanceOf(GitException.class);
      assertThatThrownBy(() -> host.draft(dir, ORIGIN, HEAD, TARGET)).isInstanceOf(GitException.class);
    }
    assertThat(Files.readString(dir.resolve("calls"))).doesNotContain("api ", "pr ready");
  }

  @Test
  void rejectsInvalidBranchesAndReportsMissingOrSignedOutCliWithoutItsOutput() throws Exception {
    assertThatThrownBy(() -> host.find(dir, ORIGIN, "--help", "main")).isInstanceOf(GitException.class);
    assertThatThrownBy(() -> host.compare(dir, ORIGIN, HEAD, "main?query", SHA)).isInstanceOf(GitException.class);
    assertThatThrownBy(() -> new PullRequestHost(null).find(dir, ORIGIN, HEAD, "main")).isInstanceOf(GitException.class);
    PullRequestHost missing = new PullRequestHost(new GitRunner(dir.resolve("missing-gh"), System::getenv));
    assertThatThrownBy(() -> missing.find(dir, ORIGIN, HEAD, "main")).isInstanceOf(GitException.class)
        .hasMessageNotContaining(dir.toString());
    assertThat(dir.resolve("calls")).doesNotExist();
    Files.createFile(dir.resolve("refuse"));
    assertThatThrownBy(() -> host.find(dir, ORIGIN, HEAD, "main")).isInstanceOf(GitException.class)
        .hasMessageContaining("gh auth login").hasMessageNotContaining("private diagnostics");
  }
}
