package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.development.internal.session.SessionSink;
import com.gaterook.core.platform.Masker;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.json.JsonMapper;

class ReplySuggestionsTest {
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final String SECRET = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
  @TempDir Path dir;
  private final RunService runs = mock(RunService.class);

  private ReplySuggestions service() {
    var launcher = new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/pids")),
        Map::of, p -> "/usr/bin:/bin", Duration.ofMillis(30));
    return new ReplySuggestions(runs, launcher, dir, Masker.standard());
  }

  @Test
  void onlyShortPlainTextIsEligibleForInsertion() {
    var service = service();
    var reply = "Please check the timeout.";
    assertThat(service.decode("{\"text\":\"" + reply + "\"}").text()).isEqualTo(reply);
    for (var value : List.of("", " ", "a".repeat(161), "first\nsecond", "hide\u202Ewords", SECRET,
        Masker.MASK, "/clear", "!command", "@private", "https://example.org/", "$ command")) {
      assertThat(service.decode(JSON.createObjectNode().put("text", value).toString()).text()).isNull();
    }
    for (String invalid : List.of("error", "null", "[]", "{\"text\":123}", "{\"text\":\"Run\",\"send\":true}",
        "{\"text\":\"Run\"} extra")) {
      assertThat(service.decode(invalid).text()).isNull();
    }
  }

  @Test
  void masksBeforeLimitingAndOmitsInstructionsAttachmentsAndToolData() {
    var user = new DevelopmentRunItemEntity("run", "u", 1, "user", JSON.createObjectNode()
        .put("requestText", "Inspect @example " + SECRET).put("text", "private instructions")
        .put("attachments", "private data").toString(), true, Instant.EPOCH);
    var agent = new DevelopmentRunItemEntity("run", "a", 2, "text",
        "{\"questions\":[{\"title\":\"Which checks?\",\"options\":[\"Lint\",\"Build\"]}]}", true, Instant.EPOCH);
    var notice = new DevelopmentRunItemEntity("run", "n", 3, "user",
        "{\"text\":\"private coordinator message\",\"by\":\"gaterook\"}", true, Instant.EPOCH);
    var input = new ReplySuggestions.Source("codex", "account", null, List.of(notice, agent, user), null);
    String request = service().prompt(input);
    assertThat(request).contains("Which checks?", "Lint", "Build", "Inspect", Masker.MASK)
        .doesNotContain("@", SECRET, "private");
    assertThat(service().prompt(new ReplySuggestions.Source("codex", "account", null, List.of(user), null))).isNull();
    var question = new SessionSink.Question("q", "a".repeat(790) + " " + SECRET, List.of("Review"), false);
    String nativePrompt = service().prompt(new ReplySuggestions.Source("claude-code", "account", null, List.of(), question));
    assertThat(nativePrompt).contains("Review", Masker.MASK).doesNotContain(SECRET.substring(0, 6));
    assertThat(JSON.readTree(nativePrompt).path("question").asString()).hasSizeLessThanOrEqualTo(800);
  }

  @Test
  void keepsTheFinalQuestionInALongPlanAndSkipsAReplyToCodeAlone() {
    var service = service();
    var plan = new DevelopmentRunItemEntity("run", "a", 1, "text", JSON.createObjectNode()
        .put("text", "Plan: " + "Step. ".repeat(180) + "Which tests?").toString(), true, Instant.EPOCH);
    var code = new DevelopmentRunItemEntity("run", "b", 2, "text", JSON.createObjectNode()
        .put("text", "```\nprivate\n```").toString(), true, Instant.EPOCH);
    var prompt = service.prompt(new ReplySuggestions.Source("codex", "account", null, List.of(plan), null));
    assertThat(JSON.readTree(prompt).at("/messages/0/text").asString())
        .startsWith("Plan:").endsWith("Which tests?").hasSizeLessThanOrEqualTo(800);
    assertThat(service.prompt(new ReplySuggestions.Source("codex", "account", null, List.of(code, plan), null))).isNull();
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void codexUsesItsOwnLightModelAndDiscardsTheResultIfTheRecipientChanges() throws Exception {
    var home = Files.createDirectory(dir.resolve("account"));
    var other = Files.createDirectory(dir.resolve("other"));
    var program = Files.writeString(dir.resolve("codex"), """
        #!/bin/sh
        if [ "$1" = app-server ]; then
          printf '{"id":1,"result":{"codexHome":"%s/account"}}\\n' "$PWD/.."
          echo '{"id":2,"result":{"defaultProviderId":"openai","data":[{"id":"openai","baseUrl":null,"settings":{"type":"openai"}}]}}'
          echo '{"id":3,"result":{"origins":{}}}'
          echo '{"id":4,"result":{"data":[{"model":"gpt-exact"},{"model":"gpt-6-mini"}]}}'
          cat >/dev/null
        else
          printf '%s\\n' "$@" > ../args
          cat > ../input
          echo '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"text\\":\\"Include lint.\\"}"}}'
          echo '{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":4}}'
        fi
        """);
    assertThat(program.toFile().setExecutable(true)).isTrue();
    var target = new ReplySuggestions.Target("run", 1, 42L, null);
    var message = new DevelopmentRunItemEntity("run", "a", 42, "text",
        "{\"text\":\"Which checks?\"}", true, Instant.EPOCH);
    var launch = new Launch(program, List.of(), Map.of("CODEX_HOME", home.toString()));
    var source = new ReplySuggestions.Source("codex", "a", launch, List.of(message), null);
    var wrongHome = new Launch(program, List.of(), Map.of("CODEX_HOME", other.toString()));
    when(runs.replySource(target)).thenReturn(new ReplySuggestions.Source("codex", "b", wrongHome, List.of(message), null));
    assertThat(service().suggest("run", 1, 42L, null).text()).isNull();
    assertThat(dir.resolve("input")).doesNotExist();
    when(runs.replySource(target)).thenReturn(source);
    assertThat(service().suggest("run", 1, 42L, null).text()).isEqualTo("Include lint.");
    assertThat(Files.readString(dir.resolve("args"))).contains("--model\ngpt-6-mini", "--ephemeral", "mcp_servers={}");
    assertThat(Files.readString(dir.resolve("input"))).contains("Which checks?");
    when(runs.replySource(target)).thenReturn(source).thenReturn(null);
    assertThat(service().suggest("run", 1, 42L, null).text()).isNull();
  }
}
