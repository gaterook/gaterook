package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connector.api.ExecContext.EgressResponse;
import com.gaterook.core.platform.ProblemException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class GitHubSkillImportTest {
  private static final String REPO = "https://github.com/example/guide";
  private static final String API = "https://api.github.com/repos/example/guide";
  private static final String COMMIT = "b".repeat(40);
  private static final String TREE = "c".repeat(40);
  private static final String CONTENT = "---\nname: review-notes\ndescription: Review release notes.\n---\nCheck release notes.\n";
  private static final String BLOB = "a056c5073e0fd477bf6b79d1da8de97492f8e34a";
  private final JsonMapper json = JsonMapper.builder().build();
  private final List<String> fetched = new ArrayList<>();

  @Test
  void pinsASlashBranchAndDownloadsOnlyRegularSkillDocumentsInTheChosenDirectory() {
    var service = new GitHubSkillImport((uri, accept, limit, timeout) -> {
      fetched.add(uri.toString());
      assertThat(timeout).isPositive().isLessThanOrEqualTo(Duration.ofSeconds(8));
      if (uri.toString().equals(API + "/commits/feature/one/guides")) return reply(422, "missing");
      if (uri.toString().equals(API + "/commits/feature/one")) {
        assertThat(accept).isEqualTo("application/vnd.github.sha");
        return reply(200, COMMIT);
      }
      if (uri.toString().equals(API + "/git/trees/" + COMMIT)) {
        return tree("{\"path\":\"guides\",\"mode\":\"040000\",\"type\":\"tree\",\"sha\":\"" + TREE + "\"}");
      }
      if (uri.toString().equals(API + "/git/trees/" + TREE + "?recursive=1")) {
        return tree(entry("a b/SKILL.md", "100644", CONTENT.length()), entry("link/SKILL.md", "120000", 10),
            entry("bin/SKILL.md", "100755", 8), entry("a b/script.sh", "100755", 6));
      }
      assertThat(uri.toString()).isEqualTo("https://raw.githubusercontent.com/example/guide/" + COMMIT + "/guides/a%20b/SKILL.md");
      assertThat(limit).isEqualTo(CONTENT.length());
      return reply(200, CONTENT);
    }, json);
    assertThat(service.read(REPO + "/tree/feature/one/guides")).containsExactly(new TaskSkills.File("a b/SKILL.md", CONTENT));
    assertThat(fetched).hasSize(5);
  }

  @Test
  void rejectsUnsafeLinksBeforeEgress() {
    var service = new GitHubSkillImport((uri, accept, limit, timeout) -> { throw new AssertionError(uri); }, json);
    for (String url : List.of("http://github.com/example/guide", "https://github.com@other.example/example/guide",
        "https://user@github.com/example/guide", "https://github.com:444/example/guide", REPO + "?token=a",
        REPO + "/tree/main/%2e%2e/outside", REPO + "/tree/main%5cother", REPO + "/blob/main/SKILL.md")) {
      assertThatThrownBy(() -> service.read(url)).isInstanceOf(ProblemException.class);
    }
  }

  @Test
  void rejectsRedirectsTruncatedTreesUnsafePathsAndOversizedFilesWithoutAnotherDownload() {
    for (EgressResponse bad : List.of(new EgressResponse(302, Map.of("Location", List.of("https://untrusted.example/x")),
        new byte[0], false), reply(429, "rate limited"), reply(200, "{\"truncated\":true,\"tree\":[]}"),
        tree(entry("../SKILL.md", "100644", 8)),
        tree(entry("a/SKILL.md", "100644", SkillDocuments.MAX_FILE_BYTES + 1)),
        countTree(65, 1), countTree(33, SkillDocuments.MAX_FILE_BYTES),
        tree(entry("SKILL.md", "100644", 2), entry("SKILL.md", "100644", 2)))) {
      fetched.clear();
      var service = new GitHubSkillImport((uri, accept, limit, timeout) -> {
        fetched.add(uri.toString());
        return fetched.size() == 1 ? reply(200, COMMIT) : bad;
      }, json);
      assertThatThrownBy(() -> service.read(REPO)).isInstanceOf(ProblemException.class);
      assertThat(fetched).containsExactly(API + "/commits/HEAD", API + "/git/trees/" + COMMIT + "?recursive=1");
    }
  }

  @Test
  void refusesContentThatDoesNotMatchTheTreeEvenWhenItsLengthIsCorrect() {
    var service = new GitHubSkillImport((uri, accept, limit, timeout) -> {
      if (uri.getPath().endsWith("/commits/HEAD")) return reply(200, COMMIT);
      if (uri.getHost().equals("api.github.com")) return tree(entry("SKILL.md", "100644", CONTENT.length()));
      return reply(200, CONTENT.replace("Check", "Wrong"));
    }, json);
    assertThatThrownBy(() -> service.read(REPO)).isInstanceOf(ProblemException.class).hasMessageContaining("Git revision");
  }

  private static EgressResponse reply(int status, String body) {
    return new EgressResponse(status, Map.of(), body.getBytes(StandardCharsets.UTF_8), false);
  }

  private static EgressResponse tree(String... entries) {
    return reply(200, "{\"tree\":[" + String.join(",", entries) + "],\"truncated\":false}");
  }

  private static EgressResponse countTree(int count, int size) {
    return tree(IntStream.range(0, count).mapToObj(i -> entry(i + "/SKILL.md", "100644", size)).toArray(String[]::new));
  }

  private static String entry(String path, String mode, int size) {
    return "{\"path\":\"" + path + "\",\"mode\":\"" + mode + "\",\"type\":\"blob\",\"size\":" + size + ",\"sha\":\"" + BLOB
        + "\",\"url\":\"https://untrusted.example/ignore\"}";
  }
}
