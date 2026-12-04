package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.json.JsonMapper;

class IssueDraftsTest {
  @TempDir Path dir;
  private final RunService runs = mock(RunService.class);

  @Test
  void onlyOneBoundedQuestionOrACompleteDraftCanReturn() {
    var drafts = new IssueDrafts(runs, null, dir, Masker.standard());
    for (String invalid : List.of("{}", "{\"summary\":\"Title\"}", "{\"question\":\" \"}",
        "{\"question\":\"A?\",\"question\":\"B?\"}", "{\"question\":\"A?\",\"extra\":true}",
        "{\"question\":\"A?\"} ignored", "{\"summary\":\"Title\\nMore\",\"description\":\"Details\"}",
        "{\"summary\":\"" + "x".repeat(256) + "\",\"description\":\"Details\"}")) {
      assertThatThrownBy(() -> drafts.decode(invalid, true)).isInstanceOf(ProblemException.class);
    }
    assertThatThrownBy(() -> drafts.decode("{\"question\":\"Another?\"}", false)).isInstanceOf(ProblemException.class);
    String secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    assertThat(drafts.decode("{\"summary\":\"Rotate token\",\"description\":\"" + secret + "\"}", false))
        .isEqualTo(new IssueDrafts.Proposal("Rotate token", Masker.MASK));
  }

  @Test
  void rejectsUnsupportedAgentsMissingAccountsAndUnboundedInputsBeforeSelectingALaunch() {
    var drafts = new IssueDrafts(runs, null, dir, Masker.standard());
    var turn = new IssueDrafts.Clarification("Which view?", "The overview");
    assertThatThrownBy(() -> drafts.draft("cursor", "one", "A task", List.of())).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> drafts.draft("codex", "", "A task", List.of())).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> drafts.draft("codex", "one", "x".repeat(10_001), List.of())).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> drafts.draft("codex", "one", "A task", Collections.nCopies(4, turn)))
        .isInstanceOf(ProblemException.class);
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
        if grep -q 'questionsRemaining":3' ../prompt; then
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
    var first = drafts.draft("claude-code", "ac_test", prompt, List.of());
    assertThat(first).isEqualTo(new IssueDrafts.Question("Quel écran ?"));
    var answer = new IssueDrafts.Clarification(((IssueDrafts.Question) first).question(), "La page du paiement.");
    assertThat(drafts.draft("claude-code", "ac_test", prompt, List.of(answer)))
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
  void codexDraftsWithTheSelectedAccountsConfiguredOrAdvertisedDefault() throws Exception {
    Path home = Files.createDirectory(dir.resolve("account"));
    Path program = Files.writeString(dir.resolve("codex"), """
        #!/bin/sh
        if [ "$1" = app-server ]; then
          printf '{"id":1,"result":{"codexHome":"%s"}}\\n' "$CODEX_HOME"
          echo '{"id":2,"result":{"defaultProviderId":"openai","data":[{"id":"openai","baseUrl":null,"settings":{"type":"openai"}}]}}'
          cat ../model-config
          echo '{"id":4,"result":{"data":[{"model":"gpt-personal"},{"model":"gpt-standard","isDefault":true}]}}'
          cat > /dev/null
        elif [ "$1" = exec ]; then
          printf '%s\\n' "$@" > ../args
          cat > ../prompt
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
      assertThat(drafts.draft("codex", "ac_selected", prompt, List.of()))
          .isEqualTo(new IssueDrafts.Proposal("Show invoice totals", "Display the total for each invoice."));
      assertThat(Files.readString(dir.resolve("args"))).contains("--model\n" + config.getValue() + "\n",
          "--ephemeral", "read-only", "mcp_servers={}", "--disable\nshell_tool").doesNotContain(prompt);
      assertThat(JsonMapper.builder().build().readTree(Files.readString(dir.resolve("prompt"))).path("request").asString()).isEqualTo(prompt);
    }
  }

  private IssueDrafts service() {
    var launcher = new AgentProcessLauncher(new ProcessReaper(dir.resolve("run/pids")),
        Map::of, p -> "/usr/bin:/bin", Duration.ofMillis(30));
    return new IssueDrafts(runs, launcher, dir, Masker.standard());
  }
}
