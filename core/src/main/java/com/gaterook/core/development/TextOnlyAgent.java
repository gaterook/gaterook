package com.gaterook.core.development;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.PipedProcess;
import com.gaterook.core.development.internal.session.AgentModelCatalog;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.springframework.util.FileSystemUtils;

/** One bounded text-only request to the given account, isolated from run directories and tools. */
final class TextOnlyAgent {
  private static final List<String> CODEX_PROBE = List.of("app-server", "--disable", "plugins", "--disable", "hooks",
      "-c", "mcp_servers={}", "-c", "project_root_markers=[]");

  private final AgentProcessLauncher launcher;
  private final Path tmp;
  private final Duration timeout;
  private final Semaphore slots = new Semaphore(2);

  TextOnlyAgent(AgentProcessLauncher launcher, Path tmp, Duration timeout) {
    this.launcher = launcher;
    this.tmp = tmp;
    this.timeout = timeout;
  }

  static boolean supports(String agent) {
    return "claude-code".equals(agent) || "codex".equals(agent);
  }

  String complete(String agent, Launch account, String model, boolean lightweight, String instructions,
      String prompt, int replyLimit) {
    if (account == null || !supports(agent) || !slots.tryAcquire()) return null;
    long deadline = System.nanoTime() + timeout.toNanos();
    Path cwd = null;
    try {
      cwd = Files.createTempDirectory(tmp, lightweight ? "task-skills-" : "run-memory-");
      Launch inference;
      if ("codex".equals(agent)) {
        var selected = run(account, cwd, CODEX_PROBE, deadline, process -> lightweight
            ? AgentModelCatalog.classificationModel(process.stdout(), process.stdin())
            : AgentModelCatalog.compressionModel(process.stdout(), process.stdin(), model));
        if (selected == null) return null;
        String accountHome = account.env().get("CODEX_HOME");
        if (!lightweight && accountHome != null && !Files.isSameFile(Path.of(accountHome), selected.accountHome())) {
          return null;
        }
        inference = CodexTextModel.launch(account, cwd, selected, instructions);
        if (inference == null) return null;
      } else {
        var args = new ArrayList<>(List.of("-p"));
        if (model != null) args.addAll(List.of("--model", model));
        if (!lightweight) args.addAll(List.of("--setting-sources", "user"));
        args.addAll(List.of("--safe-mode", "--tools", "", "--strict-mcp-config", "--disable-slash-commands",
            "--no-session-persistence", "--permission-mode", "dontAsk", "--settings", "{\"disableAllHooks\":true}",
            "--system-prompt", instructions, "--output-format", "text"));
        inference = new Launch(account.program(), args, account.env());
      }
      return run(inference, cwd, inference.args(), deadline, process -> {
        try (var input = process.stdin()) {
          input.write(prompt.getBytes(StandardCharsets.UTF_8));
        }
        byte[] reply = process.stdout().readNBytes(replyLimit + 1);
        if (reply.length > replyLimit || process.exited().get() != 0) return null;
        return new String(reply, StandardCharsets.UTF_8);
      });
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return null;
    } catch (IOException | ExecutionException | TimeoutException e) {
      return null;
    } finally {
      try {
        if (cwd != null) FileSystemUtils.deleteRecursively(cwd);
      } catch (IOException ignored) {
        // GateRook writes only the Codex text-only model profile in this private folder.
      }
      slots.release();
    }
  }

  @FunctionalInterface
  private interface Query<T> {
    T execute(PipedProcess process) throws Exception;
  }

  private <T> T run(Launch launch, Path cwd, List<String> args, long deadline, Query<T> query)
      throws IOException, InterruptedException, ExecutionException, TimeoutException {
    if (System.nanoTime() >= deadline) throw new TimeoutException();
    PipedProcess process = launcher.startPiped(launch.program(), args, cwd, launch.env());
    FutureTask<T> work = new FutureTask<>(() -> query.execute(process));
    try {
      Thread.ofVirtual().name("agent-text-query").start(work);
      return work.get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS);
    } finally {
      process.stop();
      work.cancel(true);
    }
  }
}
