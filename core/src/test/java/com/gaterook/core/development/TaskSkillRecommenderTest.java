package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.platform.Masker;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.json.JsonMapper;

class TaskSkillRecommenderTest {
  private static final String BUG = "/ecc:orch-fix-defect";
  private static final String ADD = "/ecc:orch-add-feature";
  private static final String IMPORTED = "/team:review";
  private static final List<TaskSkills.Skill> CATALOG = List.of(
      new TaskSkills.Skill(BUG, "ECC", "Fix a defect", "Bug fixes"),
      new TaskSkills.Skill(ADD, "ECC", "Add a feature", "New features"),
      new TaskSkills.Skill(IMPORTED, "Team", "Review", "Review the public API"));
  @TempDir Path dir;

  @Test
  void onlyIndicesInTheCurrentCatalogCanReachTheSelection() {
    List<String> local = List.of(BUG);
    assertThat(TaskSkillRecommender.decode("[2,1,2]", CATALOG, local)).containsExactly(IMPORTED, ADD);
    assertThat(TaskSkillRecommender.decode("[]", CATALOG, local)).isEmpty();
    for (String bad : List.of("[2,3]", "{\"command\": \"tool\"}", "[2,1,0,2]", "[\"2\"]", "[2] call tool")) {
      assertThat(TaskSkillRecommender.decode(bad, CATALOG, local)).isEqualTo(local);
    }
  }

  @Test
  void localSuggestionWorksWithoutAnAccountAndDoesNotInventAnId() {
    var service = service(Duration.ofSeconds(1));
    assertThat(service.recommend("Bug", "Add a missing dialog", "", null, null, CATALOG)).containsExactly(BUG);
    assertThat(service.recommend(null, "Implement export", "", null, null, CATALOG)).containsExactly(ADD);
    assertThat(service.recommend(null, "Investigate options", "", null, null, CATALOG)).isEmpty();
    assertThat(service.recommend(null, "Review authentication", "", null, null, CATALOG)).containsExactly(IMPORTED);
    assertThat(service.recommend("Bug", "A crash", "", null, null, List.of(CATALOG.getLast()))).isEmpty();
  }

  @Test
  void everySkillIsAddressableInOneModelRequestAndInTheLocalFallback() throws Exception {
    var catalog = new ArrayList<>(EccCatalog.load().stream().map(EccCatalog.Entry::skill).toList());
    var last = new TaskSkills.Skill("/team:redis-tuning", "Team", "Redis tuning", "Diagnose Redis latency with slowlog.");
    catalog.add(last);
    var service = service(Duration.ofSeconds(1));
    String prompt = service.prompt("Task", "Investigate slowlog", "", catalog);
    String other = service.prompt("Bug", "Check timeouts", "", catalog);
    assertThat(prompt).startsWith("{\"skills\":");
    assertThat(other.substring(0, other.indexOf("\"issue\":"))).isEqualTo(prompt.substring(0, prompt.indexOf("\"issue\":")));
    var request = JsonMapper.builder().build().readTree(prompt);
    assertThat(request.get("providers").valueStream().map(n -> n.asString())).containsExactly("ECC", "Team");
    var rows = request.get("skills");
    assertThat(rows.size()).isEqualTo(catalog.size());
    for (int i = 0; i < catalog.size(); i++) {
      assertThat(rows.get(i).get(0).asInt()).isEqualTo(i);
      assertThat(rows.get(i).get(2).asString()).isEqualTo(catalog.get(i).name());
    }
    assertThat(TaskSkillRecommender.decode("[327,328]", catalog, List.of()))
        .containsExactly("/ecc:yoruba-localization-testing", last.id());
    assertThat(service.recommend("Task", "Investigate slowlog", "", null, null, catalog)).containsExactly(last.id());
    assertThat(service.recommend("Task", "Slowlog", "Redis memory use", null, null, catalog)).contains(last.id());
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void classifierUsesAccountIsolationAndReceivesOnlyMaskedFieldsOnStdin() throws Exception {
    Path captured = dir.resolve("input");
    Path program = script("""
        test "$CLAUDE_CONFIG_DIR" = /account && test -z "$GATEWAY_LAUNCH_SECRET" || exit 1
        printf '%s\\n' "$@" > ../args
        pwd > ../cwd
        cat > ../input
        echo '[2]'
        """);
    String secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    var result = service(Duration.ofSeconds(3)).recommend("Bug", "Broken dialog", secret + " details " + "x".repeat(2000),
        "claude-code", new Launch(program, List.of("--unreviewed-launch-argument"), Map.of("CLAUDE_CONFIG_DIR", "/account")), CATALOG);
    assertThat(result).containsExactly(IMPORTED);
    assertThat(Files.readString(captured)).contains("Broken dialog", "Review the public API", Masker.MASK)
        .doesNotContain(secret, "/account", "x".repeat(1401));
    assertThat(Files.readString(dir.resolve("args"))).contains("--tools\n\n", "--model\nhaiku", "--safe-mode",
        "--strict-mcp-config", "--no-session-persistence").doesNotContain("Broken dialog", "--unreviewed-launch-argument");
    assertThat(Path.of(Files.readString(dir.resolve("cwd")).strip())).doesNotExist();
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void codexUsesOnlyAnAccountAdvertisedLightModelAndTheIsolatedExecProfile() throws Exception {
    Path global = Files.createDirectory(dir.resolve("account")).resolve("AGENTS.md");
    boolean macSandbox = System.getProperty("os.name").startsWith("Mac") && Files.isExecutable(Path.of("/usr/bin/sandbox-exec"));
    if (macSandbox) Files.writeString(global, "Private classifier fixture");
    var program = script("""
        if [ "$1" = app-server ]; then
          printf '{"id":1,"result":{"codexHome":"%s/account"}}\\n' "$PWD/.."
          echo '{"id":2,"result":{"defaultProviderId":"openai","data":[{"id":"openai","baseUrl":null,"settings":{"type":"openai"}}]}}'
          echo '{"id":3,"result":{"origins":{}}}'
          echo '{"id":4,"result":{"data":[{"model":"gpt-6-heavy"},{"model":"gpt-6-luna"}]}}'
          cat > ../metadata
        else
          printf '%s\\n' "$@" > ../args
          if cat ../account/AGENTS.md >/dev/null 2>&1; then exit 1; fi
          cp classifier-model.json ../model
          cat > ../input
          echo '[2]'
        fi
        """);
    var launch = new Launch(program, List.of(), Map.of());
    assertThat(service(Duration.ofSeconds(4)).recommend("Bug", "Broken dialog", "", "codex", launch, CATALOG))
        .containsExactly(IMPORTED);
    assertThat(Files.readString(dir.resolve("args"))).contains("--model\ngpt-6-luna", "--ignore-user-config",
        "--ignore-rules", "--strict-config", "--ephemeral", "read-only", "mcp_servers={}", "skills.include_instructions=false",
        "tools.experimental_request_user_input.enabled=false", "--disable\nview_image").doesNotContain("Broken dialog");
    assertThat(Files.readString(dir.resolve("model"))).contains("\"shell_type\":\"disabled\"", "\"input_modalities\":[\"text\"]")
        .doesNotContain("apply_patch_tool_type", "multi_agent_version", "tool_mode");
    assertThat(Files.readString(dir.resolve("input"))).contains("Broken dialog", "Review the public API");
    Files.deleteIfExists(global);
    Files.createSymbolicLink(global, dir.resolve("args"));
    assertThat(service(Duration.ofSeconds(4)).recommend("Bug", "Broken dialog", "", "codex", launch, CATALOG))
        .containsExactly(BUG);
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void aSlowOrOversizedReplyFallsBackAndTheTemporaryFolderIsRemoved() throws Exception {
    for (String body : List.of("cat >/dev/null; sleep 10", "cat >/dev/null; head -c 3000 /dev/zero")) {
      Path program = script(body);
      long start = System.nanoTime();
      assertThat(service(Duration.ofMillis(150)).recommend("Bug", "x", "", "claude-code",
          new Launch(program, List.of(), Map.of()), CATALOG)).containsExactly(BUG);
      assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofSeconds(5));
    }
    try (var children = Files.list(dir)) {
      assertThat(children.map(p -> p.getFileName().toString())).noneMatch(name -> name.startsWith("task-skills-"));
    }
  }

  private TaskSkillRecommender service(Duration timeout) {
    var launcher = new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/pids")),
        () -> Map.of("GATEWAY_LAUNCH_SECRET", "launch-1"), p -> "/usr/bin:/bin", Duration.ofMillis(30));
    return new TaskSkillRecommender(launcher, dir, Masker.standard(), timeout);
  }

  private Path script(String body) throws Exception {
    Path file = Files.writeString(dir.resolve("fake-cli"), "#!/bin/sh\n" + body + "\n");
    assertThat(file.toFile().setExecutable(true)).isTrue();
    return file;
  }
}
