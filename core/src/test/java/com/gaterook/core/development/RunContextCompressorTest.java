package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.development.internal.session.RunItem.ModelUsage;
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

@DisabledOnOs(OS.WINDOWS)
class RunContextCompressorTest {
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final String SECRET = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
  @TempDir Path dir;

  @Test
  void claudeUsesTheSelectedAccountAndModelAndReceivesMaskedDialogueOnlyOnStdin() throws Exception {
    Path cli = script("""
        test "$CLAUDE_CONFIG_DIR" = selected-account && test -z "$GATEWAY_LAUNCH_SECRET" || exit 1
        printf '%s\\n' "$@" > ../args
        pwd > ../cwd
        cat > ../input
        printf '{"summary":"The task needs a test. %s"}' 'ghp_1234567890abcdefghijklmnopqrstuvwxyz'
        """);
    var account = new Launch(cli, List.of("--mcp-config", "private-run-config"), Map.of("CLAUDE_CONFIG_DIR", "selected-account"));
    String packet = JSON.createObjectNode().put("previousSummary", "Original goal.")
        .put("conversation", "Test the latest fix @private.md " + SECRET).put("unrelated", "omit-me").toString();
    var compressor = service(Duration.ofSeconds(5));
    assertThat(compressor.compress("claude-code", account, "opus", packet)).isEqualTo("The task needs a test. " + Masker.MASK);
    assertThat(Files.readString(dir.resolve("args"))).contains("--model\nopus\n", "--safe-mode", "--tools\n\n",
        "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--system-prompt")
        .doesNotContain("Original goal", "Test the latest fix", "private-run-config", SECRET);
    String input = Files.readString(dir.resolve("input"));
    assertThat(input).doesNotContain(SECRET, "@private", "omit-me");
    var json = JSON.readTree(input);
    assertThat(json.get("conversation").asString()).isEqualTo("Test the latest fix @private.md " + Masker.MASK);
    assertThat(json.get("previousSummary").asString()).isEqualTo("Original goal.");
    assertThat(Path.of(Files.readString(dir.resolve("cwd")).strip())).doesNotExist();
    assertThat(compressor.compress("claude-code", account, null, packet)).isNotNull();
    assertThat(Files.readString(dir.resolve("args"))).doesNotContain("--model\n");
  }

  @Test
  void meteredMemoryReadsTheFinalReplyAndTheCliUsage() throws Exception {
    String packet = "{\"previousSummary\":\"\",\"conversation\":\"Remember the change.\"}";
    var samples = new ArrayList<ModelUsage>();
    Path cli = script("""
        cat >/dev/null
        echo '{"type":"result","subtype":"success","is_error":false,"result":"{\\"summary\\":\\"Remember it.\\"}","modelUsage":{"claude-example":{"inputTokens":4,"outputTokens":3,"cacheReadInputTokens":6,"costUSD":0.015}}}'
        """);
    var account = new Launch(cli, List.of(), Map.of());
    assertThat(service(Duration.ofSeconds(5)).compress("claude-code", account, null, packet, samples::add))
        .isEqualTo("Remember it.");
    assertThat(samples).containsExactly(new ModelUsage("claude-example", 10L, 6L, null, 3L, 0.015));
  }

  @Test
  void codexVerifiesTheAccountAndResolvesTheExactModelBeforeReceivingAnyDialogue() throws Exception {
    Path home = Files.createDirectory(dir.resolve("account"));
    Path cli = script("""
        if [ "$1" = app-server ]; then
          printf '{"id":1,"result":{"codexHome":"%s"}}\\n' "$CODEX_HOME"
          echo '{"id":2,"result":{"defaultProviderId":"openai","data":[{"id":"openai","baseUrl":null,"settings":{"type":"openai"}}]}}'
          echo '{"id":3,"result":{"origins":{},"config":{"model":"gpt-exact"}}}'
          echo '{"id":4,"result":{"data":[{"model":"gpt-light","isDefault":true},{"model":"gpt-exact"}]}}'
          cat >/dev/null
        else
          printf '%s\\n' "$@" > ../args
          cat > ../input
          case " $* " in
            *' --json '*)
              echo '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"summary\\":\\"Measured memory.\\"}"}}'
              echo '{"type":"turn.completed","usage":{"input_tokens":9,"cached_input_tokens":6,"cache_write_input_tokens":1,"output_tokens":4}}' ;;
            *) echo '{"summary":"Need to verify the branch."}' ;;
          esac
        fi
        """);
    var account = new Launch(cli, List.of("app-server"), Map.of("CODEX_HOME", home.toString()));
    var compressor = service(Duration.ofSeconds(5));
    String packet = "{\"previousSummary\":\"Keep the tests\",\"conversation\":\"Verify the branch.\"}";
    assertThat(compressor.compress("codex", account, "unknown-model", packet)).isNull();
    assertThat(dir.resolve("input")).doesNotExist();
    assertThat(compressor.compress("codex", account, "gpt-light", packet)).isEqualTo("Need to verify the branch.");
    assertThat(Files.readString(dir.resolve("args"))).contains("--model\ngpt-light\n", "--ephemeral", "--ignore-user-config",
        "mcp_servers={}", "read-only", "--disable\nshell_tool").doesNotContain("Verify the branch");
    assertThat(compressor.compress("codex", account, null, packet)).isEqualTo("Need to verify the branch.");
    assertThat(Files.readString(dir.resolve("args"))).contains("--model\ngpt-exact\n");
    var samples = new ArrayList<ModelUsage>();
    assertThat(compressor.compress("codex", account, null, packet, samples::add)).isEqualTo("Measured memory.");
    assertThat(samples).containsExactly(new ModelUsage("gpt-exact", 9L, 6L, 1L, 4L, null));
  }

  @Test
  void unsupportedMissingOversizedAndFailedRequestsPreserveTheCheckpoint() throws Exception {
    String packet = "{\"conversation\":\"Continue\",\"previousSummary\":\"\"}";
    Path cli = script("touch ../ran; cat >/dev/null; exit 1");
    var account = new Launch(cli, List.of(), Map.of());
    var compressor = service(Duration.ofSeconds(2));
    assertThat(compressor.compress("cursor", account, null, packet)).isNull();
    assertThat(compressor.compress("codex", null, null, packet)).isNull();
    assertThat(compressor.compress("claude-code", account, "--unsafe", packet)).isNull();
    assertThat(compressor.compress("claude-code", account, null, packet.replace("Continue", "x".repeat(24_001)))).isNull();
    assertThat(dir.resolve("ran")).doesNotExist();
    assertThat(compressor.compress("claude-code", account, null, packet)).isNull();
    assertThat(dir.resolve("ran")).exists();
    for (String body : List.of("cat >/dev/null; sleep 10", "cat >/dev/null; head -c 30000 /dev/zero",
        "cat >/dev/null; echo 'Usage limit reached'")) {
      script(body);
      long start = System.nanoTime();
      assertThat(service(Duration.ofMillis(150)).compress("claude-code", account, null, packet)).isNull();
      assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofSeconds(5));
    }
    try (var children = Files.list(dir)) {
      assertThat(children.map(p -> p.getFileName().toString())).noneMatch(name -> name.startsWith("run-memory-"));
    }
  }

  private RunContextCompressor service(Duration timeout) {
    var launcher = new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/pids")),
        () -> Map.of("GATEWAY_LAUNCH_SECRET", "private"), p -> "/usr/bin:/bin", Duration.ofMillis(30));
    return new RunContextCompressor(launcher, dir, Masker.standard(), timeout);
  }

  private Path script(String commands) throws Exception {
    Path cli = Files.writeString(dir.resolve("fake-cli"), "#!/bin/sh\n" + commands + "\n");
    assertThat(cli.toFile().setExecutable(true)).isTrue();
    return cli;
  }
}
