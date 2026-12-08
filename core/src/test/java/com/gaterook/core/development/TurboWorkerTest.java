package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.development.internal.session.AgentModelCatalog;
import com.gaterook.core.development.internal.session.AgentSession.SessionException;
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
class TurboWorkerTest {
  private static final String CLAUDE_MODELS = """
      case " $* " in
        *' --input-format '*)
          read -r request
          echo '{"type":"control_response","response":{"request_id":"models","subtype":"success","response":{"models":[{"value":"haiku"}]}}}'
          cat >/dev/null
          exit 0 ;;
      esac
      """;
  private static final String SECRET = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
  private static final JsonMapper JSON = JsonMapper.builder().build();
  @TempDir Path dir;

  @Test
  void sameAccountHaikuEditsAndChecksItsAssignedCheckoutAndReportsUsage() throws Exception {
    Path worktree = linked();
    var parent = parent("claude-code", CLAUDE_MODELS + """
        test -z "$GATEWAY_LAUNCH_SECRET$SSH_AUTH_SOCK$https_proxy$HTTP_PROXY$RUN_MCP_TOKEN" || exit 12
        test -d "$CLAUDE_CONFIG_DIR" || exit 13
        cat > input
        printf '%s\\n' "$@" > args
        while [ "$1" != --settings ]; do shift; done
        cat "$2" > settings-copy
        echo "$2" > settings-path
        echo "$CLAUDE_CODE_TMPDIR" > scratch-path
        printf 'final class WorkerSource {}' > WorkerSource.java
        __JAVAC__ WorkerSource.java || exit 14
        echo '{"type":"result","subtype":"success","is_error":false,"modelUsage":{"haiku":{"inputTokens":2,"outputTokens":3}},"result":"Checked WorkerSource.java ghp_1234567890abcdefghijklmnopqrstuvwxyz"}'
        """.replace("__JAVAC__", "'" + Path.of(System.getProperty("java.home"), "bin", "javac")
            .toString().replace("'", "'\\''") + "'"));
    TurboWorker worker = service(Duration.ofSeconds(16));
    var available = worker.prepare(parent);
    assertThat(available.model()).isEqualTo("haiku");
    var usage = new ArrayList<ModelUsage>();
    var result = worker.execute(available, worktree, "job-1", TurboWorker.Role.IMPLEMENT, "Check @source " + SECRET, () -> false, usage::add);
    assertThat(result).isEqualTo(new TurboWorker.Result("haiku", "Checked WorkerSource.java " + Masker.MASK));
    assertThat(usage).containsExactly(new ModelUsage("haiku", 2L, null, null, 3L, null));
    assertThat(worktree.resolve("WorkerSource.java")).isRegularFile();
    assertThat(Files.readString(worktree.resolve("input"))).contains("focused compile", "\\u0040source", Masker.MASK)
        .doesNotContain(SECRET, "@source");
    assertThat(Files.readString(worktree.resolve("args"))).contains("--tools\nBash", "--restricted", "--safe-mode",
        "--strict-mcp-config", "--permission-mode\ndontAsk").doesNotContain("parent-tool");
    var settings = JSON.readTree(Files.readString(worktree.resolve("settings-copy")));
    assertThat(settings.at("/sandbox/failIfUnavailable").asBoolean()).isTrue();
    assertThat(settings.at("/sandbox/allowUnsandboxedCommands").asBoolean()).isFalse();
    assertThat(settings.at("/sandbox/filesystem/denyRead").get(0).asString()).isEqualTo("/");
    assertThat(settings.at("/sandbox/filesystem/denyWrite").toString()).contains(worktree.resolve(".git").toString());
    assertThat(settings.at("/sandbox/network/allowedDomains").size()).isZero();
    for (String record : List.of("settings-path", "scratch-path")) {
      assertThat(Path.of(Files.readString(worktree.resolve(record)).strip())).doesNotExist();
    }
    assertThat(dir.resolve("source/WorkerSource.java")).doesNotExist();
  }

  @Test
  void onlyAReferencedAndSuccessfulNativeBashCheckCanSupportAVerifierPass() throws Exception {
    Path tree = linked();
    var parent = parent("claude-code", CLAUDE_MODELS);
    var worker = service(Duration.ofSeconds(4));
    var prepared = worker.prepare(parent);
    String pass = "{\"verdict\":\"pass\",\"summary\":\"Ran focused check " + SECRET + "\"}";
    String bash = "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"name\":\"Bash\",\"id\":\"t1\"}]}}";
    String done = "{\"type\":\"user\",\"message\":{\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"t1\",\"is_error\":false}]}}";
    for (String events : List.of("", done, bash + "\n" + done.replace("false", "true"), bash + "\n" + done.replace("t1", "t2"))) {
      fixtureResult(parent, events, pass);
      assertThatThrownBy(() -> worker.execute(prepared, tree, "j", TurboWorker.Role.VERIFY, "Check", () -> false, null))
          .hasMessageContaining("without a successful native command");
    }
    fixtureResult(parent, bash + "\n" + done, pass);
    assertThat(worker.execute(prepared, tree, "j", TurboWorker.Role.VERIFY, "Check", () -> false, null))
        .isEqualTo(new TurboWorker.Result("haiku", "Ran focused check " + Masker.MASK, "pass"));
    for (String invalid : List.of("Looks good", pass + " {}", pass.replace("pass", "passed"),
        "{\"verdict\":\"fail\",\"verdict\":\"pass\",\"summary\":\"text\"}")) {
      fixtureResult(parent, "", invalid);
      assertThatThrownBy(() -> worker.execute(prepared, tree, "j", TurboWorker.Role.REVIEW, "Review", () -> false, null))
          .isInstanceOf(SessionException.class).hasMessageContaining("verdict");
    }
    for (String verdict : List.of("pass", "fail", "blocked")) {
      fixtureResult(parent, "", pass.replace("pass", verdict));
      assertThat(worker.execute(prepared, tree, "j", TurboWorker.Role.REVIEW, "Review", () -> false, null).verdict()).isEqualTo(verdict);
    }
    fixtureResult(parent, "", "Application uses a bounded queue.");
    assertThat(worker.execute(prepared, tree, "j", TurboWorker.Role.ANALYZE, "Analyze", () -> false, null).verdict()).isNull();
  }

  private void fixtureResult(TurboWorker.Parent parent, String events, String finalText) throws Exception {
    var message = JSON.createObjectNode().put("type", "result").put("subtype", "success").put("is_error", false).put("result", finalText);
    Files.writeString(parent.account().program(), "#!/bin/sh\ncat >/dev/null\ncat <<'EVENTS'\n" + events.strip()
        + (events.isBlank() ? "" : "\n") + JSON.writeValueAsString(message) + "\nEVENTS\n");
  }

  @Test
  void sourcedReviewReceivesTheCompleteMaskedPatchAndAuthenticatedRangeSeparateFromAssignment() throws Exception {
    Path tree = linked();
    var account = parent("claude-code", CLAUDE_MODELS + """
        cat > prompt
        while [ "$1" != --settings ]; do shift; done
        patch="$(dirname "$2")/source.patch"
        cat "$patch" > received
        printf '%s' "$patch" > original-path
        printf '%s' "$TMPDIR" > scratch-path
        echo '{"type":"result","subtype":"success","is_error":false,"result":"{\\"verdict\\":\\"blocked\\",\\"summary\\":\\"The last file is missing from the truncated patch.\\"}"}'
        """);
    var worker = service(Duration.ofSeconds(6));
    var model = worker.prepare(account);
    String instructions = "Review the changed function";
    String job = "845dec04-7845-4cae-b132-60ef18ddcf31";
    String body = "+unchanged-context\n".repeat(650) + "+" + SECRET + "\n+final-diff-hunk\n";
    var source = new TurboWorker.Source(job, "a".repeat(40), "b".repeat(40), body, true);
    assertThat(worker.execute(model, tree, "review-id", TurboWorker.Role.REVIEW, instructions, source, () -> false, null)
        .verdict()).isEqualTo("blocked");
    assertThat(Files.readString(tree.resolve("received"))).isEqualTo(body.replace(SECRET, Masker.MASK));
    Path patch = Path.of(Files.readString(tree.resolve("original-path")));
    Path tmp = Path.of(Files.readString(tree.resolve("scratch-path")));
    assertThat(patch.startsWith(tmp) || patch.startsWith(tree)).isFalse();
    assertThat(patch).doesNotExist();
    String prompt = Files.readString(tree.resolve("prompt"));
    var context = JSON.readTree(prompt.lines().filter(s -> s.startsWith("{\"sourceJobId\"")).findFirst().orElseThrow());
    assertThat(context.get("patchFile").asString()).isEqualTo(patch.toString());
    assertThat(context.get("sourceJobId").asString()).isEqualTo(job);
    assertThat(context.get("reviewBaseSha").asString()).isEqualTo(source.reviewBaseSha());
    assertThat(context.get("headSha").asString()).isEqualTo(source.headSha());
    assertThat(context.get("patchTruncated").asBoolean()).isTrue();
    assertThat(prompt).contains("Assigned subtask:\n" + JSON.writeValueAsString(instructions))
        .doesNotContain("unchanged-context", SECRET, "final-diff-hunk");
    var invalid = new TurboWorker.Source(job, "HEAD~1", "b".repeat(40), "", false);
    assertThatThrownBy(() -> worker.execute(model, tree, "review-id", TurboWorker.Role.REVIEW, instructions, invalid, () -> false, null))
        .isInstanceOf(SessionException.class).hasMessageContaining("source checkpoint");
  }

  @Test
  void readOnlyRolesCanOnlyWriteToTheirPrivateTempAndNodeDiscoveryAcceptsOnlyPhysicalPinnedInstallations() throws Exception {
    Path tree = linked();
    Path home = Files.createDirectory(dir.resolve("home")).toRealPath();
    Path distribution = Files.createDirectories(home.resolve(".nvm/versions/node/v24.22.1/bin")).getParent();
    Path binary = Files.writeString(distribution.resolve("bin/node"), "node");
    assertThat(binary.toFile().setExecutable(true)).isTrue();
    Path pin = Files.writeString(tree.resolve(".nvmrc"), "v24.22.1\n");
    assertThat(TurboWorkerPolicy.pinnedNode(tree, home)).isEqualTo(distribution);
    for (String invalid : List.of("../folder", "22", "lts/latest", "24.22.1\nignored", " ".repeat(64) + "24.22.1")) {
      Files.writeString(pin, invalid);
      assertThat(TurboWorkerPolicy.pinnedNode(tree, home)).isNull();
    }
    Files.delete(pin);
    Files.createSymbolicLink(pin, Files.writeString(dir.resolve("redirected-version"), "24.22.1"));
    assertThat(TurboWorkerPolicy.pinnedNode(tree, home)).isNull();
    Files.delete(pin);
    Files.writeString(pin, "24.22.1");
    Files.createSymbolicLink(distribution.resolveSibling("v20.0.0"), distribution);
    Files.writeString(pin, "20.0.0");
    assertThat(TurboWorkerPolicy.pinnedNode(tree, home)).isNull();
    Path temp = Files.createDirectory(dir.resolve("tmp"));
    var account = new Launch(Path.of("/usr/bin/true"), List.of(), Map.of());
    for (var role : List.of(TurboWorker.Role.ANALYZE, TurboWorker.Role.REVIEW, TurboWorker.Role.VERIFY)) {
      Path config = Files.createDirectory(dir.resolve(role.name()));
      Path patch = Files.createFile(config.resolve("source.patch"));
      var claude = TurboWorkerPolicy.launch(account, "haiku", null, tree, config, temp, role, patch);
      var settings = JSON.readTree(Files.readAllBytes(Path.of(claude.args().get(claude.args().indexOf("--settings") + 1))));
      assertThat(settings.at("/sandbox/filesystem/denyWrite").toString()).contains(JSON.writeValueAsString(tree.toString()),
          JSON.writeValueAsString(patch.toString()));
      assertThat(settings.at("/sandbox/filesystem/allowRead").toString()).contains(JSON.writeValueAsString(patch.toString()))
          .doesNotContain(JSON.writeValueAsString(config.toString()));
      assertThat(settings.at("/sandbox/filesystem/allowWrite").toString()).isEqualTo(JSON.writeValueAsString(List.of(temp.toString())));
      var codex = TurboWorkerPolicy.launch(account, "gpt-6-luna", home, tree, config, temp, role, patch);
      assertThat(String.join(" ", codex.args())).contains(JSON.writeValueAsString(tree.toString()) + "={\".\"=\"read\"",
          JSON.writeValueAsString(temp.toString()) + "=\"write\"", JSON.writeValueAsString(patch.toString()) + "=\"read\"")
          .doesNotContain(JSON.writeValueAsString(config.toString()) + "=\"read\"");
    }
  }

  @Test
  void onlyAdvertisedWorkerModelsAreEligible() {
    assertThat(TurboWorker.selectModel("codex", List.of("gpt-6-mini", "luna", "gpt-custom-luna", "gpt-6-luna")))
        .isEqualTo("gpt-6-luna");
    assertThat(TurboWorker.selectModel("codex", List.of("gpt-6-luna-preview", "gpt-5-nano"))).isNull();
    assertThat(TurboWorker.selectModel("claude-code", List.of("sonnet", "claude-haiku-4-5-20251001")))
        .isEqualTo("claude-haiku-4-5-20251001");
    assertThat(TurboWorker.selectModel("cursor", List.of("gpt-6-luna"))).isNull();
  }

  @Test
  void verifiedCodexAccountProvidesOnlyWorkerToolMetadataAndAnExactFilesystemProfile() throws Exception {
    Path tree = linked();
    var parent = parent("codex", """
        case " $* " in
          *' app-server '*)
            printf '{"id":1,"result":{"codexHome":"%s"}}\\n' "$CODEX_HOME"
            case " $* " in
              *' --disable '*)
                echo '{"id":2,"result":{"defaultProviderId":"openai","data":[{"id":"openai","baseUrl":null,"settings":{"type":"openai"}}]}}'
                echo '{"id":3,"result":{"origins":{}}}'
                echo '{"id":4,"result":{"data":[{"model":"gpt-6-luna"}]}}' ;;
              *) echo '{"id":2,"result":{"data":[{"model":"gpt-6-luna"}]}}' ;;
            esac
            cat >/dev/null; exit 0 ;;
        esac
        cat > input
        printf '%s\\n' "$@" > args
        echo '{"type":"item.completed","item":{"type":"agent_message","text":"Changed source"}}'
        echo '{"type":"turn.completed","usage":{"input_tokens":8,"output_tokens":5}}'
        """);
    var worker = service(Duration.ofSeconds(5));
    var prepared = worker.prepare(parent);
    var usage = new ArrayList<ModelUsage>();
    assertThat(worker.execute(prepared, tree, "job-2", TurboWorker.Role.IMPLEMENT, "Check source", () -> false, usage::add).summary())
        .isEqualTo("Changed source");
    assertThat(usage).containsExactly(new ModelUsage("gpt-6-luna", 8L, null, null, 5L, null));
    assertThat(Files.readString(tree.resolve("args"))).contains("exec\n", "--ephemeral", "--ignore-user-config",
        "approval_policy=\"never\"", "mcp_servers={}", "default_permissions=\"turbocode\"",
        "permissions.turbocode.network.enabled=false", "shell_environment_policy.inherit=\"none\"",
        JSON.writeValueAsString(tree.toString()) + "={\".\"=\"write\"", "\".git\"=\"deny\"")
        .doesNotContain("parent-tool", "--dangerously-bypass", "danger-full-access");
    String report = JSON.writeValueAsString(Map.of("verdict", "pass", "summary", "Checked the assigned candidate"));
    String finalMessage = JSON.writeValueAsString(Map.of("type", "item.completed", "item",
        Map.of("type", "agent_message", "text", report)));
    for (int code : List.of(1, 0)) {
      String command = JSON.writeValueAsString(Map.of("type", "item.completed", "item",
          Map.of("type", "command_execution", "status", code == 0 ? "completed" : "failed", "exit_code", code)));
      Files.writeString(parent.account().program(), "#!/bin/sh\ncat >/dev/null\ncat <<'EVENTS'\n" + command
          + "\n" + finalMessage + "\n{\"type\":\"turn.completed\"}\nEVENTS\n");
      if (code == 0) {
        assertThat(worker.execute(prepared, tree, "j", TurboWorker.Role.VERIFY, "Check", () -> false, null).verdict())
            .isEqualTo("pass");
      } else {
        assertThatThrownBy(() -> worker.execute(prepared, tree, "j", TurboWorker.Role.VERIFY, "Check", () -> false, null))
            .hasMessageContaining("without a successful native command");
      }
    }
    Path instructions = Files.createFile(dir.resolve("unrelated"));
    Files.createSymbolicLink(Path.of(parent.account().env().get("CODEX_HOME")).resolve("AGENTS.md"), instructions);
    assertThatThrownBy(() -> worker.execute(prepared, tree, "id", TurboWorker.Role.IMPLEMENT, "Check", () -> false, null))
        .isInstanceOf(SessionException.class).hasMessageContaining("regular global instruction");
  }

  @Test
  void cancelledTimedOutMalformedAndOversizedResultsCannotSucceed() throws Exception {
    Path tree = linked();
    var parent = parent("claude-code", CLAUDE_MODELS + "cat >/dev/null; touch started; sleep 20");
    var limit = service(Duration.ofMillis(400));
    var prepared = limit.prepare(parent);
    assertThatThrownBy(() -> limit.execute(prepared, tree, "id", TurboWorker.Role.IMPLEMENT, "Check", () -> true, null))
        .hasMessageContaining("cancelled");
    assertThat(tree.resolve("started")).doesNotExist();
    assertThatThrownBy(() -> limit.execute(prepared, tree, "id", TurboWorker.Role.IMPLEMENT, "Check", () -> Files.exists(tree.resolve("started")), null))
        .hasMessageContaining("cancelled");
    assertThatThrownBy(() -> limit.execute(prepared, tree, "id", TurboWorker.Role.IMPLEMENT, "Check", () -> false, null))
        .hasMessageContaining("time limit");
    for (String response : List.of("echo '{\"type\":\"control_request\"}'",
        "printf '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"'; "
            + "head -c 20000 /dev/zero | tr '\\000' x; echo '\"}'",
        "echo '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"ok\"}'; exit 2")) {
      Files.writeString(parent.account().program(), "#!/bin/sh\ncat >/dev/null\n" + response + "\n");
      assertThatThrownBy(() -> service(Duration.ofSeconds(4)).execute(prepared, tree, "id", TurboWorker.Role.IMPLEMENT, "Check", () -> false, null))
          .isInstanceOf(SessionException.class);
    }
  }

  private TurboWorker.Parent parent(String provider, String script) throws Exception {
    var spec = AgentCatalog.find(provider).orElseThrow();
    Path account = Files.createDirectory(dir.resolve("account"));
    Path program = Files.writeString(dir.resolve("cli"), "#!/bin/sh\n" + script + "\n");
    assertThat(program.toFile().setExecutable(true)).isTrue();
    return new TurboWorker.Parent(spec, new Launch(program, List.of("--mcp", "parent-tool"),
        Map.of(spec.accountEnv(), account.toString(), "RUN_MCP_TOKEN", "parent-token")),
        Files.createDirectory(dir.resolve("run")));
  }

  private TurboWorker service(Duration timeout) {
    var launcher = new AgentProcessLauncher(new ProcessReaper(dir.resolve("pids")),
        () -> Map.of("GATEWAY_LAUNCH_SECRET", "private", "SSH_AUTH_SOCK", "private",
            "https_proxy", "private", "HTTP_PROXY", "private"), p -> "/usr/bin:/bin", Duration.ofMillis(35));
    var catalog = new AgentModelCatalog(launcher, dir, Masker.standard(), Duration.ofSeconds(3));
    return new TurboWorker(launcher, catalog, Masker.standard(), timeout);
  }

  private Path linked() throws Exception {
    Path source = Files.createDirectory(dir.resolve("source"));
    Path worker = dir.resolve("job checkout");
    for (var args : List.of(List.of("init", "-q"), List.of("-c", "user.name=Worker", "-c", "user.email=a@example.com",
        "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "Baseline"),
        List.of("worktree", "add", "-q", "-b", "worker", worker.toString()))) {
      var command = new ArrayList<>(List.of("git", "-C", source.toString(), "-c", "core.hooksPath=/dev/null"));
      command.addAll(args);
      assertThat(new ProcessBuilder(command).start().waitFor()).isZero();
    }
    return worker.toRealPath();
  }
}
