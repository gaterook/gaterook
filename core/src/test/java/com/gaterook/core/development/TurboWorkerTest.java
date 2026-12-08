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
    var result = worker.execute(available, worktree, "job-1", "Check @source " + SECRET, () -> false, usage::add);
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
    assertThat(worker.execute(prepared, tree, "job-2", "Check source", () -> false, usage::add).summary())
        .isEqualTo("Changed source");
    assertThat(usage).containsExactly(new ModelUsage("gpt-6-luna", 8L, null, null, 5L, null));
    assertThat(Files.readString(tree.resolve("args"))).contains("exec\n", "--ephemeral", "--ignore-user-config",
        "approval_policy=\"never\"", "mcp_servers={}", "default_permissions=\"turbocode\"",
        "permissions.turbocode.network.enabled=false", "shell_environment_policy.inherit=\"none\"",
        JSON.writeValueAsString(tree.toString()) + "={\".\"=\"write\"", "\".git\"=\"deny\"")
        .doesNotContain("parent-tool", "--dangerously-bypass", "danger-full-access");
    Path instructions = Files.createFile(dir.resolve("unrelated"));
    Files.createSymbolicLink(Path.of(parent.account().env().get("CODEX_HOME")).resolve("AGENTS.md"), instructions);
    assertThatThrownBy(() -> worker.execute(prepared, tree, "id", "Check", () -> false, null))
        .isInstanceOf(SessionException.class).hasMessageContaining("regular global instruction");
  }

  @Test
  void cancelledTimedOutMalformedAndOversizedResultsCannotSucceed() throws Exception {
    Path tree = linked();
    var parent = parent("claude-code", CLAUDE_MODELS + "cat >/dev/null; touch started; sleep 20");
    var limit = service(Duration.ofMillis(400));
    var prepared = limit.prepare(parent);
    assertThatThrownBy(() -> limit.execute(prepared, tree, "id", "Check", () -> true, null))
        .hasMessageContaining("cancelled");
    assertThat(tree.resolve("started")).doesNotExist();
    assertThatThrownBy(() -> limit.execute(prepared, tree, "id", "Check", () -> Files.exists(tree.resolve("started")), null))
        .hasMessageContaining("cancelled");
    assertThatThrownBy(() -> limit.execute(prepared, tree, "id", "Check", () -> false, null))
        .hasMessageContaining("time limit");
    for (String response : List.of("echo '{\"type\":\"control_request\"}'",
        "printf '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"'; "
            + "head -c 20000 /dev/zero | tr '\\000' x; echo '\"}'",
        "echo '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"ok\"}'; exit 2")) {
      Files.writeString(parent.account().program(), "#!/bin/sh\ncat >/dev/null\n" + response + "\n");
      assertThatThrownBy(() -> service(Duration.ofSeconds(4)).execute(prepared, tree, "id", "Check", () -> false, null))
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
