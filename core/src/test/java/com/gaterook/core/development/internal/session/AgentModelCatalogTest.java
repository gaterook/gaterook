package com.gaterook.core.development.internal.session;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.DevelopmentAgents.ModelOption;
import com.gaterook.core.platform.Masker;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class AgentModelCatalogTest {
  private final ByteArrayOutputStream sent = new ByteArrayOutputStream();
  private final Masker masker = Masker.standard();
  private final Path scratch = Path.of("/fixture/model-probe");

  @Test
  void codexListsVisibleModelsAcrossPagesWithoutStartingAThread() throws Exception {
    var result = AgentModelCatalog.read("codex-app-server", scratch, input("""
        {"id":1,"result":{"userAgent":"codex"}}
        {"method":"account/updated","params":{}}
        {"id":2,"result":{"data":[{"id":"catalog-a","model":"current-model","displayName":"Current","isDefault":true},{"model":"test","hidden":true}],"nextCursor":"second"}}
        {"id":3,"result":{"data":[{"model":"next-model","displayName":"Next"}],"nextCursor":null}}
        """), sent, masker);
    assertThat(result).containsExactly(new ModelOption("current-model", "Current", true),
        new ModelOption("next-model", "Next", false));
    assertThat(sent.toString(StandardCharsets.UTF_8)).contains("\"method\":\"model/list\"", "\"cursor\":\"second\"")
        .doesNotContain("thread/start", "turn/start", scratch.toString());
  }

  @Test
  void claudeReadsOnlyItsInitializeModelsAndKeepsProviderMetadataOutOfTheResponse() throws Exception {
    var result = AgentModelCatalog.read("claude-stream", scratch, input("""
        {"type":"control_response","response":{"subtype":"success","request_id":"models","response":{"account":{"email":"outside@example.test"},"models":[{"value":"default"},{"value":"new-model","displayName":"New model","description":"private detail"},{"value":"sonnet","displayName":"Sonnet"},{"value":"--danger","displayName":"Flag"}]}}}
        """), sent, masker);
    assertThat(result).containsExactly(new ModelOption("new-model", "New model", false),
        new ModelOption("sonnet", "Sonnet", true));
    assertThat(sent.toString(StandardCharsets.UTF_8)).doesNotContain("prompt", "user", "mcp", scratch.toString());
  }

  @Test
  void claudeLabelsFamiliesWithTheirResolvedReleasesAndKeepsTheOfferedIds() throws Exception {
    var result = claudeModels("""
        {"value":"fable","displayName":"Fable","resolvedModel":"claude-fable-5-2"},
        {"value":"opus","displayName":"Opus","resolvedModel":"claude-opus-5","description":"Opus 4.6 with older metadata"},
        {"value":"sonnet","displayName":"Sonnet","resolvedModel":"claude-sonnet-4-6"},
        {"value":"haiku","displayName":"Haiku","resolvedModel":"claude-haiku-4-5-20251001"},
        {"value":"opus[1m]","displayName":"Opus (1M context)","resolvedModel":"claude-opus-5[1m]"},
        {"value":"claude-sonnet-5-5","displayName":"Sonnet","resolvedModel":"claude-sonnet-5-5"},
        {"value":"claude-haiku-4-5-20251001","displayName":"Haiku"}
        """);
    assertThat(result).containsExactly(new ModelOption("fable", "Fable 5.2", false),
        new ModelOption("opus", "Opus 5", true), new ModelOption("sonnet", "Sonnet 4.6", true),
        new ModelOption("haiku", "Haiku 4.5", true), new ModelOption("opus[1m]", "Opus 5 (1M context)", false),
        new ModelOption("claude-sonnet-5-5", "Sonnet 5.5", false),
        new ModelOption("claude-haiku-4-5-20251001", "Haiku 4.5", false));
  }

  @Test
  void claudeReadsOnlyTheMatchingReleaseAtTheStartOfALegacyDescription() throws Exception {
    var result = claudeModels("""
        {"value":"sonnet[1m]","displayName":"Sonnet (1M context)","description":"Sonnet 4.6 for long sessions · private detail"},
        {"value":"opus[1m]","displayName":"Opus (1M context)","description":"Opus 4.6 with 1M context · private detail"},
        {"value":"haiku","displayName":"Haiku","description":"Faster than Haiku 4.5"},
        {"value":"opus","displayName":"Opus","description":"Sonnet 4.6 for long sessions"},
        {"value":"fable","displayName":"Fable","description":"Fable 7.1beta release"}
        """);
    assertThat(result).containsExactly(new ModelOption("sonnet[1m]", "Sonnet 4.6 (1M context)", false),
        new ModelOption("opus[1m]", "Opus 4.6 (1M context)", false), new ModelOption("haiku", "Haiku", true),
        new ModelOption("opus", "Opus", true), new ModelOption("fable", "Fable", false));
  }

  @Test
  void claudeKeepsProviderLabelsWhenTheReleaseIsUnknownOrAlreadyShown() throws Exception {
    var result = claudeModels("""
        {"value":"fable","displayName":"Fable"},
        {"value":"opus","displayName":"Opus","resolvedModel":"claude-sonnet-4-6","description":"Opus 4.6 for long sessions"},
        {"value":"sonnet","displayName":"Sonnet","resolvedModel":"private-deployment-v7","description":"Sonnet 6.1 on a private deployment"},
        {"value":"haiku","displayName":"Haiku 4.5","resolvedModel":"claude-haiku-4-5-20251001"},
        {"value":"opus[1m]","displayName":"Custom model","resolvedModel":"claude-opus-5[1m]"},
        {"value":"future-family","displayName":"Future Family","description":"Future Family 12.3 on a private deployment"}
        """);
    assertThat(result).containsExactly(new ModelOption("fable", "Fable", false),
        new ModelOption("opus", "Opus", true), new ModelOption("sonnet", "Sonnet", true),
        new ModelOption("haiku", "Haiku 4.5", true), new ModelOption("opus[1m]", "Custom model", false),
        new ModelOption("future-family", "Future Family", false));
  }

  @Test
  void acpReadsGroupedConfigOptionsAndLegacyModelsWithNoToolsOrPrompt() throws Exception {
    var result = AgentModelCatalog.read("acp", scratch, input("""
        {"id":1,"result":{"protocolVersion":1}}
        {"id":2,"result":{"configOptions":[{"category":"model","id":"model","type":"select","currentValue":"grouped","options":[{"options":[{"value":"grouped","name":"Grouped"}]}]}],"models":{"availableModels":[{"modelId":"grouped"},{"modelId":"direct","name":"Direct"}]}}}
        """), sent, masker);
    assertThat(result).containsExactly(new ModelOption("grouped", "Grouped", true),
        new ModelOption("direct", "Direct", false));
    assertThat(sent.toString(StandardCharsets.UTF_8)).contains("\"terminal\":false", "\"mcpServers\":[]", "\"method\":\"session/new\"")
        .doesNotContain("session/prompt", "session/authenticate");
  }

  @Test
  void anUnrankedCatalogLeavesThePrimaryGroupUnspecified() throws Exception {
    var result = AgentModelCatalog.read("acp", scratch, input("""
        {"id":1,"result":{"protocolVersion":1}}
        {"id":2,"result":{"models":{"availableModels":[{"modelId":"model","name":"Model"}]}}}
        """), sent, masker);
    assertThat(result).containsExactly(new ModelOption("model", "Model", null));
  }

  @Test
  void actionRequestsErrorsAndOversizedOutputFailClosed() {
    assertThatThrownBy(() -> AgentModelCatalog.read("acp", scratch, input("""
        {"id":1,"result":{"protocolVersion":1}}
        {"method":"terminal/create","id":2,"params":{"command":"unapproved"}}
        """), sent, masker)).isInstanceOf(IOException.class);
    assertThat(sent.toString(StandardCharsets.UTF_8)).doesNotContain("unapproved");
    assertThatThrownBy(() -> AgentModelCatalog.read("codex-app-server", scratch, input("""
        {"id":1,"error":{"message":"private error details"}}
        """), sent, masker)).isInstanceOf(IOException.class).hasMessageNotContaining("private");
    assertThatThrownBy(() -> AgentModelCatalog.read("acp", scratch, input("x".repeat((1 << 20) + 1)), sent, masker))
        .isInstanceOf(IOException.class);
  }

  @Test
  void cursorOffersOnlyTheValuesItsSessionAcceptsWithTheirVariantsInTheLabels() throws Exception {
    // Cursor's session names a model's variant in its value and rejects "cursor-agent models" names such as
    // grok-4.7-high-fast: only what the session offers can be chosen.
    String options = """
        {"value":"default[]","name":"Auto"},
        {"value":"grok-4.7[context=256k,reasoning_effort=high,fast=true]","name":"grok-4.7"},
        {"value":"claude-opus-5[thinking=true,context=300k,effort=high,fast=false]","name":"claude-opus-5"},
        {"value":"gemini-3.1-pro[]","name":"gemini-3.1-pro"},
        {"value":"composer-2.5[fast=true]","name":"Composer"},
        {"value":"bad[context=256k;rm]","name":"Bad"}
        """.replace("\n", "");
    var result = AgentModelCatalog.read("acp", scratch, input("""
        {"id":1,"result":{"protocolVersion":1}}
        {"id":2,"result":{"sessionId":"s","configOptions":[{"category":"model","id":"model","type":"select","currentValue":"default[]","options":[%s]}]}}
        """.formatted(options)), sent, masker);
    assertThat(result).containsExactly(new ModelOption("default[]", "Auto", true),
        new ModelOption("grok-4.7[context=256k,reasoning_effort=high,fast=true]", "grok-4.7 (256k, high, fast)", false),
        new ModelOption("claude-opus-5[thinking=true,context=300k,effort=high,fast=false]",
            "claude-opus-5 (thinking, 300k, high)", false),
        new ModelOption("gemini-3.1-pro[]", "gemini-3.1-pro", false),
        new ModelOption("composer-2.5[fast=true]", "Composer", false));
    assertThat(result).extracting(ModelOption::id).doesNotContain("grok-4.7-high-fast");
  }

  @Test
  void cursorTakesUpItsStoredSignInOnlyWhenItsStatusSaysSignedIn() throws Exception {
    String refused = """
        {"id":1,"result":{"protocolVersion":1,"authMethods":[{"id":"cursor_login"}]}}
        {"id":2,"error":{"code":-32000,"message":"Authentication required for private@example.test"}}
        """;
    var result = AgentModelCatalog.read("acp", scratch, input(refused + """
        {"id":3,"result":{}}
        {"id":4,"result":{"models":{"currentModelId":"composer-2.5[fast=true]","availableModels":[{"modelId":"composer-2.5[fast=true]","name":"composer-2.5"}]}}}
        """), sent, masker, () -> true);
    assertThat(result).containsExactly(new ModelOption("composer-2.5[fast=true]", "composer-2.5 (fast)", true));
    assertThat(sent.toString(StandardCharsets.UTF_8)).contains("\"method\":\"authenticate\"", "\"cursor_login\"");

    var unchecked = new ByteArrayOutputStream();
    assertThatThrownBy(() -> AgentModelCatalog.read("acp", scratch, input(refused), unchecked, masker, () -> false))
        .isInstanceOf(IOException.class).hasMessageNotContaining("private");
    assertThat(unchecked.toString(StandardCharsets.UTF_8)).doesNotContain("authenticate");
    var other = new ByteArrayOutputStream();
    assertThatThrownBy(() -> AgentModelCatalog.read("acp", scratch, input(refused), other, masker, null))
        .isInstanceOf(IOException.class);
    assertThat(other.toString(StandardCharsets.UTF_8)).doesNotContain("authenticate");
  }

  @Test
  void modelIdsMayCarryCursorParametersButNothingElse() {
    assertThat(List.of("sonnet", "opus[1m]", "default[]", "grok-4.7[context=256k,reasoning_effort=high,fast=true]",
        "gpt-5.4-mini[reasoning=medium]")).allMatch(AgentModelCatalog::validModel);
    assertThat(List.of("--model", "grok[context=256k;x]", "grok[=high]", "grok[effort=]", "grok[a=b] x",
        "grok[a=b][c=d]", "grok[a=b", "")).noneMatch(AgentModelCatalog::validModel);
  }

  @Test
  void classifierDeclinesAlternateGatewaysAndCustomLoginSettings(@TempDir Path home) throws Exception {
    String init = "{\"id\":1,\"result\":{\"codexHome\":"
        + tools.jackson.databind.json.JsonMapper.builder().build().writeValueAsString(home.toString()) + "}}\n";
    String openai = """
        {"id":2,"result":{"defaultProviderId":"openai","data":[{"id":"openai","baseUrl":null,"settings":{"type":"openai"}}]}}
        """;
    String custom = """
        {"id":3,"result":{"origins":{"chatgpt_base_url":{"name":{"type":"user"}}}}}
        """;
    assertThat(AgentModelCatalog.classificationModel(input(init + openai + custom), sent)).isNull();
    assertThat(AgentModelCatalog.classificationModel(input(init + openai.replace(":null", ":\"https://other.example\"")), sent)).isNull();
    assertThat(sent.toString(StandardCharsets.UTF_8)).doesNotContain("model/list", "Private user instructions", "thread/start");
  }

  private List<ModelOption> claudeModels(String entries) throws IOException {
    String frame = """
        {"type":"control_response","response":{"subtype":"success","request_id":"models","response":{"models":[%s]}}}
        """.formatted(entries.replace("\n", ""));
    return AgentModelCatalog.read("claude-stream", scratch, input(frame), sent, masker);
  }

  private static ByteArrayInputStream input(String text) {
    return new ByteArrayInputStream(text.getBytes(StandardCharsets.UTF_8));
  }
}
