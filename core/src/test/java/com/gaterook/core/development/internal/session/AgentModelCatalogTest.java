package com.gaterook.core.development.internal.session;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.DevelopmentAgents.ModelOption;
import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.PipedProcess;
import com.gaterook.core.platform.Masker;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class AgentModelCatalogTest {
  private final ByteArrayOutputStream sent = new ByteArrayOutputStream();
  private final Masker masker = Masker.standard();
  private final Path scratch = Path.of("/fixture/model-probe");

  private static final String CLAUDE_LEGACY_SETTINGS = """
      {"type":"control_response","response":{"subtype":"error","request_id":"settings","error":"Unsupported request"}}
      """;

  @Test
  void codexListsVisibleModelsAcrossPagesWithoutStartingAThread() throws Exception {
    var result = AgentModelCatalog.read("codex-app-server", scratch, input("""
        {"id":1,"result":{"userAgent":"codex"}}
        {"method":"account/updated","params":{}}
        {"id":2,"result":{"data":[{"id":"catalog-a","model":"current-model","displayName":"Current","isDefault":true,"supportedReasoningEfforts":[{"reasoningEffort":"high"}],"serviceTiers":[]},{"model":"test","hidden":true}],"nextCursor":"second"}}
        {"id":3,"result":{"data":[{"model":"next-model","displayName":"Next","supportedReasoningEfforts":[{"reasoningEffort":"ultra"}],"serviceTiers":[{"id":"priority","name":"Fast"}]}],"nextCursor":null}}
        {"id":10,"result":{"config":{"model":"next-model","model_reasoning_effort":"ultra","service_tier":"priority","private":"sensitive"}}}
        """), sent, masker);
    assertThat(result.models()).containsExactly(new ModelOption("current-model", "Current", true, false, false),
        new ModelOption("next-model", "Next", false, true, true));
    assertThat(result.defaultModel()).isEqualTo("next-model");
    assertThat(result.ultraMode()).isTrue();
    assertThat(result.fastMode()).isTrue();
    assertThat(sent.toString(StandardCharsets.UTF_8)).contains("\"method\":\"model/list\"", "\"cursor\":\"second\"")
        .doesNotContain("thread/start", "turn/start", scratch.toString());
  }

  @Test
  void olderClaudeStillListsItsModelsWhenSettingsAreUnavailable() throws Exception {
    var result = AgentModelCatalog.read("claude-stream", scratch, input("""
        {"type":"control_response","response":{"subtype":"success","request_id":"models","response":{"claude_code_version":"legacy","account":{"email":"outside@example.test"},"models":[{"value":"default"},{"value":"new-model","displayName":"New model","description":"private detail"},{"value":"sonnet","displayName":"Sonnet"},{"value":"--danger","displayName":"Flag"}]}}}
        """ + CLAUDE_LEGACY_SETTINGS), sent, masker);
    assertThat(result.models()).containsExactly(new ModelOption("new-model", "New model", false),
        new ModelOption("sonnet", "Sonnet", true));
    assertThat(result.ultraMode()).isNull();
    assertThat(sent.toString(StandardCharsets.UTF_8)).doesNotContain("prompt", "user", "mcp", scratch.toString());
  }

  @Test
  void claudeReadsTheAppliedModelAndItsNativeUltracodeState() throws Exception {
    var catalog = AgentModelCatalog.read("claude-stream", scratch, input("""
        {"type":"control_response","response":{"subtype":"success","request_id":"models","response":{"fast_mode_state":"cooldown","models":[{"value":"default","resolvedModel":"claude-opus-5"},{"value":"sonnet","displayName":"Sonnet","resolvedModel":"claude-sonnet-5","supportedEffortLevels":["low","xhigh","max"],"supportsFastMode":true},{"value":"legacy","displayName":"Legacy","supportedEffortLevels":["low"]}]}}}
        {"type":"control_response","response":{"subtype":"success","request_id":"settings","response":{"applied":{"model":"claude-sonnet-5","ultracode":true,"ultracodeAvailable":true}}}}
        """), sent, masker);
    assertThat(catalog.defaultModel()).isEqualTo("sonnet");
    assertThat(catalog.ultraMode()).isTrue();
    assertThat(catalog.fastMode()).isTrue();
    assertThat(catalog.models()).extracting(ModelOption::supportsFast).containsExactly(true, false);
    assertThat(catalog.models()).extracting(ModelOption::supportsUltra).containsExactly(true, null);
  }

  @Test
  void theClaudeProbeSelectsTheRequestedModelWithoutSavingASession(@TempDir Path temporary) throws Exception {
    var launcher = mock(AgentProcessLauncher.class);
    var process = mock(PipedProcess.class);
    var launch = new AgentCatalog.Launch(Path.of("/fixture/claude"), List.of(), Map.of());
    when(launcher.startPiped(eq(launch.program()), any(), any(), eq(launch.env()))).thenReturn(process);
    when(process.stdout()).thenReturn(input("""
        {"type":"control_response","response":{"subtype":"success","request_id":"models","response":{"models":[{"value":"sonnet"}]}}}
        """));
    when(process.stdin()).thenReturn(sent);
    var catalog = new AgentModelCatalog(launcher, temporary, masker, Duration.ofSeconds(2));
    var result = catalog.list(AgentCatalog.find("claude-code").orElseThrow(), launch, "sonnet", () -> false, list -> list);
    assertThat(result.models()).extracting(ModelOption::id).containsExactly("sonnet");
    verify(launcher).startPiped(eq(launch.program()), argThat(args -> args.contains("--no-session-persistence")
        && args.subList(args.size() - 2, args.size()).equals(List.of("--model", "sonnet"))), any(), eq(launch.env()));
  }

  @Test
  void codexKeepsItsCatalogWhenTheAccountSettingsRequestIsUnsupported() throws Exception {
    var result = AgentModelCatalog.read("codex-app-server", scratch, input("""
        {"id":1,"result":{}}
        {"id":2,"result":{"data":[{"model":"older","additionalSpeedTiers":["fast"]}]}}
        {"id":10,"error":{"code":-32601,"message":"unavailable"}}
        """), sent, masker);
    assertThat(result.models()).containsExactly(new ModelOption("older", "older", null, null, true));
    assertThat(result.ultraMode()).isNull();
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
    assertThat(result.models()).containsExactly(new ModelOption("grouped", "Grouped", true),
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
    assertThat(result.models()).containsExactly(new ModelOption("model", "Model", null));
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
    assertThat(result.models()).containsExactly(new ModelOption("default[]", "Auto", true),
        new ModelOption("grok-4.7[context=256k,reasoning_effort=high,fast=true]", "grok-4.7 (256k, high, fast)", false),
        new ModelOption("claude-opus-5[thinking=true,context=300k,effort=high,fast=false]",
            "claude-opus-5 (thinking, 300k, high)", false),
        new ModelOption("gemini-3.1-pro[]", "gemini-3.1-pro", false),
        new ModelOption("composer-2.5[fast=true]", "Composer", false));
    assertThat(result.models()).extracting(ModelOption::id).doesNotContain("grok-4.7-high-fast");
  }

  @Test
  void cursorOffersOnlyConfirmedFastCounterpartsWithoutChangingTheProbeSession() throws Exception {
    var selected = CursorModelVariant.parse("sol[context=272k,fast=true]");
    var result = AgentModelCatalog.read("acp", scratch, input("""
        {"id":1,"result":{"protocolVersion":1}}
        {"id":5,"result":{"models":[{"value":"sol","name":"Sol","configOptions":[{"id":"context","category":"model_config","currentValue":"272k","options":[{"value":"272k"}]},{"id":"fast","category":"model_config","currentValue":"false","options":[{"value":"true"},{"value":"false"}]}]},{"value":"older","configOptions":[{"id":"fast","category":"model_config","currentValue":"false","options":[{"value":"false"}]}]}]}}
        """), sent, masker, () -> true, new CursorCliSelection.Probe(selected, null, null));
    assertThat(result.defaultModel()).isEqualTo("sol[context=272k,fast=true]");
    assertThat(result.models()).extracting(ModelOption::id).containsExactly(
        "sol[context=272k,fast=true]", "sol[context=272k,fast=false]", "older[fast=false]");
    assertThat(sent.toString(StandardCharsets.UTF_8)).contains("cursor/list_available_models")
        .doesNotContain("session/new", "session/set_config_option");
  }

  @Test
  void cursorOffersASavedModelsOtherSpeedWithoutChangingTheAccountsActualDefault() throws Exception {
    var current = CursorModelVariant.parse("default[]");
    var requested = CursorModelVariant.parse("sol[reasoning=low,fast=true]");
    var catalog = AgentModelCatalog.read("acp", scratch, input("""
        {"id":1,"result":{"protocolVersion":1}}
        {"id":5,"result":{"models":[{"value":"default","name":"Auto","configOptions":[]},{"value":"sol","configOptions":[{"id":"fast","category":"model_config","currentValue":"false","options":[{"value":"true"},{"value":"false"}]},{"id":"reasoning","category":"thought_level","currentValue":"high","options":[{"value":"high"},{"value":"low"}]}]}]}}
        """), sent, masker, () -> true, new CursorCliSelection.Probe(current, requested, null));
    assertThat(catalog.defaultModel()).isEqualTo("default[]");
    assertThat(catalog.models()).filteredOn(model -> Boolean.TRUE.equals(model.favorite())).extracting(ModelOption::id)
        .containsExactly("default[]");
    assertThat(catalog.models()).extracting(ModelOption::id).contains("sol[reasoning=low,fast=true]", "sol[reasoning=low,fast=false]");
  }

  @Test
  void cursorAcceptsAnImplicitFixedParameterOnlyWhenTheSelectedModelConfirmsTheValue() {
    var fixed = CursorModelVariant.parse("claude-sonnet-4-5[context=200k]");
    assertThat(fixed.validated(Map.of(), () -> fixed)).isEqualTo(new CursorModelVariant("claude-sonnet-4-5", Map.of()));
    assertThat(fixed.validated(Map.of(), () -> CursorModelVariant.parse("claude-sonnet-4-5[context=100k]"))).isNull();
    var unavailable = new AcpChoices.Select("context", "400k", Map.of("400k", "400k"));
    assertThat(fixed.validated(Map.of("context", unavailable), () -> fixed)).isNull();
    assertThat(CursorModelVariant.parse("model[mode=yolo]").validated(Map.of(), () -> fixed)).isNull();
  }

  @Test
  void cursorModelVariantOptionsRecognizeUncategorizedKnownModelParametersOnly() {
    var entry = com.gaterook.plugin.protocol.GppJson.MAPPER.readTree("""
        {"configOptions":[
          {"id":"model","category":"model","type":"select","currentValue":"grok-4.7","options":[{"value":"grok-4.7"}]},
          {"id":"mode","category":"mode","type":"select","currentValue":"default","options":[{"value":"default"},{"value":"yolo"}]},
          {"id":"reasoning_effort","category":"thought_level","type":"select","currentValue":"high","options":[{"value":"high"}]},
          {"id":"fast","type":"select","currentValue":"false","options":[{"value":"false"},{"value":"true"}]},
          {"id":"approval_mode","type":"select","currentValue":"ask","options":[{"value":"ask"},{"value":"yolo"}]},
          {"id":"context","category":"other","type":"select","currentValue":"256k","options":[{"value":"256k"}]}
        ]}
        """);
    var options = CursorModelVariant.options(entry);
    assertThat(options.keySet()).containsExactly("reasoning_effort", "fast");
  }

  @Test
  void cursorReadsOnlyTheSelectedAccountPreferenceAndKeepsBothFilesIntact(@TempDir Path account) throws Exception {
    var cli = account.resolve("cli-config.json");
    String config = """
        {"private":{"token":"fixture only"},"selectedModel":{"modelId":"sol","parameters":[{"id":"fast","value":"true"}]}}
        """;
    java.nio.file.Files.writeString(cli, config);
    var env = Map.of("CURSOR_CONFIG_DIR", account.toString());
    assertThat(CursorCliSelection.read(env).id()).isEqualTo("sol[fast=true]");
    java.nio.file.Files.writeString(account.resolve("acp-config.json"), "{\"selectedModelVariantId\":\"sol[fast=false]\"}");
    assertThat(CursorCliSelection.read(env).id()).isEqualTo("sol[fast=false]");
    assertThat(CursorCliSelection.selected(env).id()).isEqualTo("sol[fast=true]");
    assertThat(java.nio.file.Files.readString(cli)).isEqualTo(config);
  }

  @Test
  void cursorTakesUpItsStoredSignInOnlyWhenItsStatusSaysSignedIn() throws Exception {
    String refused = """
        {"id":1,"result":{"protocolVersion":1,"authMethods":[{"id":"cursor_login"}]}}
        {"id":5,"error":{"code":-32601,"message":"Method not found"}}
        {"id":2,"error":{"code":-32000,"message":"Authentication required for private@example.test"}}
        """;
    var result = AgentModelCatalog.read("acp", scratch, input(refused + """
        {"id":3,"result":{}}
        {"id":4,"result":{"models":{"currentModelId":"composer-2.5[fast=true]","availableModels":[{"modelId":"composer-2.5[fast=true]","name":"composer-2.5"}]}}}
        """), sent, masker, () -> true);
    assertThat(result.models()).containsExactly(new ModelOption("composer-2.5[fast=true]", "composer-2.5 (fast)", true));
    assertThat(sent.toString(StandardCharsets.UTF_8)).contains("\"method\":\"authenticate\"", "\"cursor_login\"");

    var unchecked = new ByteArrayOutputStream();
    assertThatThrownBy(() -> AgentModelCatalog.read("acp", scratch, input(refused), unchecked, masker, () -> false))
        .isInstanceOf(IOException.class).hasMessageNotContaining("private");
    assertThat(unchecked.toString(StandardCharsets.UTF_8)).doesNotContain("authenticate");
    var other = new ByteArrayOutputStream();
    assertThatThrownBy(() -> AgentModelCatalog.read("acp", scratch,
        input(refused.replace("{\"id\":5,\"error\":{\"code\":-32601,\"message\":\"Method not found\"}}\n", "")), other, masker, null))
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
    return AgentModelCatalog.read("claude-stream", scratch, input(frame + CLAUDE_LEGACY_SETTINGS), sent, masker).models();
  }

  private static ByteArrayInputStream input(String text) {
    return new ByteArrayInputStream(text.getBytes(StandardCharsets.UTF_8));
  }
}
