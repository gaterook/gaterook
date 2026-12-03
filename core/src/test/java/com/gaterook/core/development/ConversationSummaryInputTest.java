package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.ArrayList;
import java.util.List;
import java.util.function.UnaryOperator;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class ConversationSummaryInputTest {
  private static final JsonMapper JSON = JsonMapper.builder().build();

  private static String message(String text) {
    return JSON.createObjectNode().put("text", text).toString();
  }

  @Test
  void streamsEveryEligibleMessageInOrderAndKeepsUnicodeIntactAcrossChunks() {
    List<String> chunks = new ArrayList<>();
    var input = new ConversationSummaryInput(UnaryOperator.identity(), chunks::add);
    String text = "🔥".repeat(30_000);
    input.accept("user", message("Initial decision"));
    input.accept("text", message(text));
    for (int i = 0; i < 500; i++) input.accept("user", message("Next step " + i));
    input.finish();
    input.finish();

    assertThat(chunks).hasSizeGreaterThan(3).allMatch(chunk -> chunk.length() <= ConversationSummaryInput.CHUNK_CHARS);
    String all = String.join("", chunks);
    assertThat(all).startsWith("> User: Initial decision\n").endsWith("> User: Next step 499\n");
    assertThat(all.codePoints().filter(cp -> cp == 0x1F525).count()).isEqualTo(30_000L);
    assertThat(all.lines().filter(l -> l.startsWith("> User: Next step")).count()).isEqualTo(500L);
  }

  @Test
  void theTokenEstimateTracksTheDialogueAcrossChunksAndIgnoresPrivateItemKinds() {
    var chunks = new ArrayList<String>();
    var input = new ConversationSummaryInput(UnaryOperator.identity(), chunks::add);
    String part = "hello task. ".repeat(5_000);
    long perMessage = ConversationSummaryInput.estimateTokens(part.strip());
    int count = (int) ((ConversationSummaryInput.TOKEN_THRESHOLD - 1) / perMessage);
    String payload = message(part);
    for (int i = 0; i < count; i++) input.accept("text", payload);
    assertThat(input.estimatedTokens()).isEqualTo(count * perMessage).isLessThan(ConversationSummaryInput.TOKEN_THRESHOLD);
    input.accept("tool", message("do not send the raw output"));
    input.accept("thinking", message("do not send internal reasoning"));
    input.accept("notice", message("do not send a system notice"));
    input.accept("permission", message("do not send this grant"));
    assertThat(input.estimatedTokens()).isEqualTo(count * perMessage);
    input.accept("text", payload);
    input.finish();
    assertThat(input.estimatedTokens()).isGreaterThanOrEqualTo(ConversationSummaryInput.TOKEN_THRESHOLD);
    assertThat(String.join("", chunks)).doesNotContain("do not send");
    assertThat(ConversationSummaryInput.estimateTokens("漢字👩")).isGreaterThan(ConversationSummaryInput.estimateTokens("abcd"));
  }
}
