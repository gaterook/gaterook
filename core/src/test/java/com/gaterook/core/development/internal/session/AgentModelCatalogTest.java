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
    var result = AgentModelCatalog.cursor(input("Available models\nmodel - Model\n"), masker);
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
    assertThatThrownBy(() -> AgentModelCatalog.cursor(input("x".repeat((1 << 20) + 1)), masker))
        .isInstanceOf(IOException.class);
  }

  @Test
  void cursorAcceptsOnlyNamedRowsInTheAccountModelsOutput() throws Exception {
    var result = AgentModelCatalog.cursor(input("""
        Invalid - Ignore log output
        Available models

        auto - Auto (default)
        valid-2026 - Current
        my-model - My Model (current)
        --unsafe - Invalid model
        """), masker);
    assertThat(result).containsExactly(new ModelOption("auto", "Auto (default)", true),
        new ModelOption("valid-2026", "Current", false), new ModelOption("my-model", "My Model (current)", true));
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

  private static ByteArrayInputStream input(String text) {
    return new ByteArrayInputStream(text.getBytes(StandardCharsets.UTF_8));
  }
}
