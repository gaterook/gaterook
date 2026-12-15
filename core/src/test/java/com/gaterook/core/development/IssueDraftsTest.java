package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.PipedProcess;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.json.JsonMapper;

class IssueDraftsTest {
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final List<Trackers.ImageInput> PICTURES = List.of(
      new Trackers.ImageInput("image/png", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ljUAAAAASUVORK5CYII="),
      new Trackers.ImageInput("image/gif", "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"));
  @TempDir Path dir;
  private final RunService runs = mock(RunService.class);
  private final Launch claude = new Launch(Path.of("claude"), List.of(), Map.of("CLAUDE_CONFIG_DIR", "selected"));
  private final List<ByteArrayOutputStream> prompts = new ArrayList<>();

  @Test
  void aSingleJsonBlockIsAUsableDraftOnTheFirstAttempt() throws Exception {
    var drafts = claudeWithPictures("```json\r\n{\"summary\":\"Fix totals\",\"description\":\"Include tax.\"}\r\n```");
    assertThat(drafts.draft("claude-code", "ac_test", "Fix totals", List.of(), PICTURES))
        .isEqualTo(new IssueDrafts.Proposal("Fix totals", "Include tax."));
    assertThat(prompts).hasSize(1);
  }

  @Test
  void invalidFirstReplyRetriesWithTheSameMaskedRequestAndPicturesAndStopsAtAQuestion() throws Exception {
    var drafts = claudeWithPictures("Not JSON", "{\"question\":\"Which total?\"}");
    String secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    assertThat(drafts.draft("claude-code", "ac_test", "Fix totals @file " + secret, List.of(), PICTURES))
        .isEqualTo(new IssueDrafts.Question("Which total?"));
    assertThat(prompts).hasSize(2);
    String first = prompts.getFirst().toString(StandardCharsets.UTF_8);
    assertThat(first).contains(Masker.MASK, PICTURES.getFirst().data(), PICTURES.getLast().data())
        .doesNotContain(secret, "@file");
    assertThat(prompts.getLast().toString(StandardCharsets.UTF_8)).isEqualTo(first);
  }

  @Test
  void theThirdAttemptCanRecoverWithoutAskingAfterThreeAnswers() throws Exception {
    var drafts = claudeWithPictures("{\"summary\":\"Missing description\"}", "{\"question\":\"More?\"}",
        "{\"summary\":\"Fix totals\",\"description\":\"Include tax.\"}");
    var turns = Collections.nCopies(3, new IssueDrafts.Clarification("Which total?", "Invoice"));
    assertThat(drafts.draft("claude-code", "ac_test", "Fix totals", turns, PICTURES))
        .isEqualTo(new IssueDrafts.Proposal("Fix totals", "Include tax."));
    assertThat(prompts).hasSize(3);
    String first = prompts.getFirst().toString(StandardCharsets.UTF_8);
    assertThat(first).contains("Invoice");
    assertThat(prompts).allSatisfy(p -> assertThat(p.toString(StandardCharsets.UTF_8)).isEqualTo(first));
  }

  @Test
  void invalidDraftIsReportedOnlyAfterThreeAttemptsInTotal() throws Exception {
    var drafts = claudeWithPictures("", "{}", "{\"question\":\"A?\",\"extra\":true}");
    assertThatThrownBy(() -> drafts.draft("claude-code", "ac_test", "Fix totals", List.of(), PICTURES))
        .isInstanceOfSatisfying(ProblemException.class, e -> assertThat(e.title()).isEqualTo("Invalid draft"));
    assertThat(prompts).hasSize(3);
  }

  @Test
  void aRevokedAccountStopsTheRetryBeforeSendingThePicturesAgain() throws Exception {
    var drafts = claudeWithPictures("{}");
    var revoked = ProblemException.unprocessable("Account", "Choose an account.", "/accountId");
    when(runs.draftLaunch("claude-code", "ac_test")).thenReturn(claude).thenThrow(revoked);
    assertThatThrownBy(() -> drafts.draft("claude-code", "ac_test", "Fix totals", List.of(), PICTURES))
        .isSameAs(revoked);
    assertThat(prompts).hasSize(1);
  }

  private IssueDrafts claudeWithPictures(String... replies) throws IOException {
    when(runs.draftLaunch("claude-code", "ac_test")).thenReturn(claude);
    var launcher = mock(AgentProcessLauncher.class);
    when(launcher.startPiped(eq(claude.program()), any(), any(), eq(claude.env()))).thenAnswer(call -> {
      String reply = replies[prompts.size()];
      var frame = JSON.createObjectNode().put("type", "result").put("subtype", "success")
          .put("is_error", false).put("result", reply);
      var process = mock(PipedProcess.class);
      var prompt = new ByteArrayOutputStream();
      prompts.add(prompt);
      when(process.stdin()).thenReturn(prompt);
      when(process.stdout()).thenReturn(new ByteArrayInputStream((frame + "\n").getBytes(StandardCharsets.UTF_8)));
      when(process.exited()).thenReturn(CompletableFuture.completedFuture(0));
      return process;
    });
    return new IssueDrafts(runs, launcher, dir, Masker.standard());
  }

  @Test
  void onlyOneBoundedQuestionOrACompleteDraftCanReturn() {
    var drafts = new IssueDrafts(runs, null, dir, Masker.standard());
    for (String invalid : List.of("{}", "{\"summary\":\"Title\"}", "{\"question\":\" \"}",
        "{\"question\":\"A?\",\"question\":\"B?\"}", "{\"question\":\"A?\",\"extra\":true}",
        "{\"question\":\"A?\"} ignored", "{\"summary\":\"Title\\nMore\",\"description\":\"Details\"}",
        "Here:\n```json\n{\"question\":\"A?\"}\n```", "```json\n{\"question\":\"A?\"}\n``` ignored",
        "```json\n{\"question\":\"A?\",\"question\":\"B?\"}\n```", "```\n{\"question\":\"A?\"} {}\n```",
        "{\"summary\":\"" + "x".repeat(256) + "\",\"description\":\"Details\"}")) {
      assertThat(drafts.tryDecode(invalid, true)).isNull();
    }
    String question = "```\n{\"question\":\"Another?\"}\n```";
    assertThat(drafts.tryDecode(question, true)).isEqualTo(new IssueDrafts.Question("Another?"));
    assertThat(drafts.tryDecode(question, false)).isNull();
    String secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    assertThat(drafts.tryDecode("{\"summary\":\"Rotate token\",\"description\":\"" + secret + "\"}", false))
        .isEqualTo(new IssueDrafts.Proposal("Rotate token", Masker.MASK));
  }

  @Test
  void rejectsUnsupportedAgentsMissingAccountsAndUnboundedInputsBeforeSelectingALaunch() {
    var drafts = new IssueDrafts(runs, null, dir, Masker.standard());
    var turn = new IssueDrafts.Clarification("Which view?", "The overview");
    assertThatThrownBy(() -> drafts.draft("cursor", "one", "A task", List.of(), List.of())).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> drafts.draft("codex", "", "A task", List.of(), List.of())).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> drafts.draft("codex", "one", "x".repeat(10_001), List.of(), List.of())).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> drafts.draft("codex", "one", "A task", Collections.nCopies(4, turn), List.of()))
        .isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> drafts.draft("codex", "one", "A task", List.of(), Collections.nCopies(6, PICTURES.getFirst())))
        .isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> drafts.draft("codex", "one", "A task", List.of(),
        List.of(new Trackers.ImageInput("image/png", PICTURES.getLast().data())))).isInstanceOf(ProblemException.class);
    verifyNoInteractions(runs);
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void theChosenToolFreeAgentReceivesMaskedClarificationsAndReturnsAProposalInTheirLanguage() throws Exception {
    var program = Files.writeString(dir.resolve("test-agent"), """
        #!/bin/sh
        test "$CLAUDE_CONFIG_DIR" = /selected || exit 1
        printf '%s\\n' "$@" > ../args
        cat > ../prompt
        if grep -qF '"clarifications":[]' ../prompt; then
          echo '{"question":"Quel écran ?"}'
        else
          echo '{"summary":"Corriger les remboursements","description":"Afficher le montant sur la page."}'
        fi
        """);
    assertThat(program.toFile().setExecutable(true)).isTrue();
    when(runs.draftLaunch("claude-code", "ac_test")).thenReturn(new Launch(program, List.of(),
        Map.of("CLAUDE_CONFIG_DIR", "/selected")));
    var drafts = service();
    String secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    String prompt = "Corriger les remboursements @file " + secret;
    var first = drafts.draft("claude-code", "ac_test", prompt, List.of(), List.of());
    assertThat(first).isEqualTo(new IssueDrafts.Question("Quel écran ?"));
    var answer = new IssueDrafts.Clarification(((IssueDrafts.Question) first).question(), "La page du paiement.");
    assertThat(drafts.draft("claude-code", "ac_test", prompt, List.of(answer), List.of()))
        .isEqualTo(new IssueDrafts.Proposal("Corriger les remboursements", "Afficher le montant sur la page."));
    String packet = Files.readString(dir.resolve("prompt"));
    assertThat(packet).contains(Masker.MASK).doesNotContain(secret, "@file", "/selected");
    var sent = JsonMapper.builder().build().readTree(packet);
    assertThat(sent.path("request").asString()).contains("@file");
    assertThat(sent.at("/clarifications/0/question").asString()).isEqualTo(answer.question());
    assertThat(sent.at("/clarifications/0/answer").asString()).isEqualTo(answer.answer());
    assertThat(Files.readString(dir.resolve("args"))).contains("--tools\n\n", "--strict-mcp-config", "--no-session-persistence")
        .doesNotContain(prompt, answer.answer());
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void theAgentIsToldToDraftAtOnceAndToAskOnlyForMissingInformationBeforeTheLastTurn() throws Exception {
    var program = Files.writeString(dir.resolve("test-agent"), """
        #!/bin/sh
        printf '%s\\n' "$@" > ../args
        cat > ../prompt
        cat ../response
        """);
    assertThat(program.toFile().setExecutable(true)).isTrue();
    when(runs.draftLaunch("claude-code", "ac_test")).thenReturn(new Launch(program, List.of(), Map.of()));
    var drafts = service();
    String request = "Approval question without details";
    var proposal = new IssueDrafts.Proposal("Show what a permission request asks to allow",
        "The lower request shows only Allow once and Reject, not the action.");
    String proposed = JSON.createObjectNode().put("summary", proposal.summary())
        .put("description", proposal.description()).toString();
    Files.writeString(dir.resolve("response"), proposed);
    assertThat(drafts.draft("claude-code", "ac_test", request, List.of(), List.of())).isEqualTo(proposal);
    var first = JSON.readTree(Files.readString(dir.resolve("prompt")));
    assertThat(first.path("mayAsk").isBoolean()).isTrue();
    assertThat(first.path("mayAsk").asBoolean()).isTrue();
    assertThat(first.has("questionsRemaining")).isFalse();
    assertThat(Files.readString(dir.resolve("args"))).contains("--system-prompt\n" + IssueDrafts.INSTRUCTIONS + "\n");
    String rules = IssueDrafts.INSTRUCTIONS.replaceAll("\\s+", " ");
    assertThat(rules).contains("When they show what the issue is about, draft it at once.",
        "Never ask the person to confirm what the request, the pictures or an answer already show",
        "A question whose answer you can predict", "is a confirmation: draft instead",
        "Ask only when information the issue depends on is missing", "if mayAsk is true",
        "When mayAsk is false, draft with the available details").doesNotContain("questionsRemaining");

    var answered = Collections.nCopies(IssueDrafts.MAX_CLARIFICATIONS,
        new IssueDrafts.Clarification("Which permission request?", "The lower one"));
    Files.writeString(dir.resolve("response"), "{\"question\":\"Which action should it show?\"}");
    assertThatThrownBy(() -> drafts.draft("claude-code", "ac_test", request, answered, List.of()))
        .isInstanceOf(ProblemException.class).hasMessageContaining("did not return a usable question or issue");
    var last = JSON.readTree(Files.readString(dir.resolve("prompt")));
    assertThat(last.path("mayAsk").isBoolean()).isTrue();
    assertThat(last.path("mayAsk").asBoolean()).isFalse();
    assertThat(last.path("clarifications")).hasSize(IssueDrafts.MAX_CLARIFICATIONS);
    Files.writeString(dir.resolve("response"), proposed);
    assertThat(drafts.draft("claude-code", "ac_test", request, answered, List.of())).isEqualTo(proposal);
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void claudeReceivesBothImagesAsOrderedContentOnInitialAndClarificationTurns() throws Exception {
    var program = Files.writeString(dir.resolve("cli"), """
        #!/bin/sh
        echo call >> ../calls
        printf '%s\\n' "$@" > ../args
        cat > ../prompt
        echo '{"type":"system","subtype":"init"}'
        cat ../response
        """);
    assertThat(program.toFile().setExecutable(true)).isTrue();
    when(runs.draftLaunch("claude-code", "ac_test")).thenReturn(new Launch(program, List.of(), Map.of()));
    var drafts = service();
    String request = "Fix the button in the second screenshot.";
    var answer = new IssueDrafts.Clarification("Which action?", "Submit");
    for (var turns : List.of(List.<IssueDrafts.Clarification>of(), List.of(answer))) {
      Files.writeString(dir.resolve("response"), JSON.createObjectNode().put("type", "result").put("subtype", "success")
          .put("is_error", false).put("result", turns.isEmpty() ? "{\"question\":\"Which action?\"}"
              : "{\"summary\":\"Fix submit button\",\"description\":\"Preserve its width.\"}").toString() + "\n");
      var reply = drafts.draft("claude-code", "ac_test", request, turns, PICTURES);
      if (turns.isEmpty()) assertThat(reply).isEqualTo(new IssueDrafts.Question("Which action?"));
      else assertThat(reply).isEqualTo(new IssueDrafts.Proposal("Fix submit button", "Preserve its width."));
      var content = JSON.readTree(Files.readString(dir.resolve("prompt"))).at("/message/content");
      assertThat(content).hasSize(3);
      var packet = JSON.readTree(content.at("/0/text").asString());
      assertThat(packet.path("request").asString()).isEqualTo(request);
      assertThat(packet.path("clarifications")).hasSize(turns.size());
      for (int i = 0; i < PICTURES.size(); i++) {
        var block = content.get(i + 1);
        assertThat(block.path("type").asString()).isEqualTo("image");
        assertThat(block.at("/source/data").asString()).isEqualTo(PICTURES.get(i).data());
        assertThat(block.at("/source/media_type").asString()).isEqualTo(PICTURES.get(i).mimeType());
      }
    }
    assertThat(Files.readString(dir.resolve("args"))).contains("--input-format\nstream-json", "--tools\n\n",
        "--strict-mcp-config", "--no-session-persistence").doesNotContain(request, PICTURES.getFirst().data());
    Files.writeString(dir.resolve("response"), "{\"type\":\"control_request\"}\n");
    assertThatThrownBy(() -> drafts.draft("claude-code", "ac_test", request, List.of(), PICTURES))
        .isInstanceOfSatisfying(ProblemException.class, e -> assertThat(e.title()).isEqualTo("Draft unavailable"));
    assertThat(Files.readAllLines(dir.resolve("calls"))).hasSize(3);
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void codexDraftsWithTheSelectedAccountsConfiguredOrAdvertisedDefault() throws Exception {
    Path home = Files.createDirectory(dir.resolve("account"));
    Path program = Files.writeString(dir.resolve("codex"), """
        #!/bin/sh
        if [ "$1" = app-server ]; then
          printf '{"id":1,"result":{"codexHome":"%s"}}\\n' "$CODEX_HOME"
          echo '{"id":2,"result":{"defaultProviderId":"openai","data":[{"id":"openai","baseUrl":null,"settings":{"type":"openai"}}]}}'
          cat ../model-config
          echo '{"id":4,"result":{"data":[{"model":"gpt-personal","inputModalities":["text","image"]},{"model":"gpt-standard","isDefault":true},{"model":"gpt-text","inputModalities":["text"]}]}}'
          cat > /dev/null
        elif [ "$1" = exec ]; then
          printf '%s\\n' "$@" > ../args
          cat > ../prompt
          cp classifier-model.json ../catalog
          while [ "$#" -gt 0 ]; do
            if [ "$1" = --image ]; then
              shift
              cat "$1" >> ../image-bytes
              echo "$1" >> ../image-paths
            fi
            shift
          done
          echo '{"summary":"Show invoice totals","description":"Display the total for each invoice."}'
        else
          exit 1
        fi
        """);
    assertThat(program.toFile().setExecutable(true)).isTrue();
    when(runs.draftLaunch("codex", "ac_selected")).thenReturn(new Launch(program, List.of("app-server"),
        Map.of("CODEX_HOME", home.toString())));
    var drafts = service();
    String prompt = "Show totals on invoices";
    for (var config : Map.of("{\"model\":null}", "gpt-standard", "{\"model\":\"gpt-personal\"}", "gpt-personal").entrySet()) {
      Files.writeString(dir.resolve("model-config"), "{\"id\":3,\"result\":{\"origins\":{},\"config\":" + config.getKey() + "}}\n");
      Files.deleteIfExists(dir.resolve("image-bytes"));
      Files.deleteIfExists(dir.resolve("image-paths"));
      assertThat(drafts.draft("codex", "ac_selected", prompt, List.of(), PICTURES))
          .isEqualTo(new IssueDrafts.Proposal("Show invoice totals", "Display the total for each invoice."));
      assertThat(Files.readString(dir.resolve("args"))).contains("--model\n" + config.getValue() + "\n",
          "--ephemeral", "read-only", "mcp_servers={}", "--disable\nshell_tool").doesNotContain(prompt);
      assertThat(JSON.readTree(Files.readString(dir.resolve("prompt"))).path("request").asString()).isEqualTo(prompt);
      assertThat(JSON.readTree(Files.readString(dir.resolve("catalog"))).at("/models/0/input_modalities"))
          .isEqualTo(JSON.readTree("[\"text\",\"image\"]"));
      var expected = new java.io.ByteArrayOutputStream();
      for (var picture : PICTURES) expected.write(Base64.getDecoder().decode(picture.data()));
      assertThat(Files.readAllBytes(dir.resolve("image-bytes"))).isEqualTo(expected.toByteArray());
      var paths = Files.readAllLines(dir.resolve("image-paths")).stream().map(Path::of).toList();
      assertThat(paths.stream().map(p -> p.getFileName().toString())).containsExactly("screenshot-1.png", "screenshot-2.gif");
      assertThat(paths).allSatisfy(p -> assertThat(p.getParent()).doesNotExist());
    }
    Files.delete(dir.resolve("args"));
    Files.writeString(dir.resolve("model-config"), """
        {"id":3,"result":{"origins":{},"config":{"model":"gpt-text"}}}
        """);
    assertThatThrownBy(() -> drafts.draft("codex", "ac_selected", prompt, List.of(), PICTURES))
        .isInstanceOf(ProblemException.class).hasMessageContaining("image-capable");
    assertThat(dir.resolve("args")).doesNotExist();
  }

  private IssueDrafts service() {
    var launcher = new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/pids")),
        Map::of, p -> "/usr/bin:/bin", Duration.ofMillis(30));
    return new IssueDrafts(runs, launcher, dir, Masker.standard());
  }
}
