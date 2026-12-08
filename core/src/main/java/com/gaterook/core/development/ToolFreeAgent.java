package com.gaterook.core.development;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.PipedProcess;
import com.gaterook.core.development.internal.session.AgentModelCatalog;
import com.gaterook.core.development.internal.session.RunItem.ModelUsage;
import com.gaterook.core.development.internal.session.SessionUsage;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.plugin.protocol.FrameReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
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
import java.util.function.Consumer;
import org.springframework.util.FileSystemUtils;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** One bounded inference request to the selected account, isolated from run directories and tools. */
final class ToolFreeAgent {
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final List<String> CODEX_PROBE = List.of("app-server", "--disable", "plugins", "--disable", "hooks",
      "-c", "mcp_servers={}", "-c", "project_root_markers=[]");

  private final AgentProcessLauncher launcher;
  private final Path tmp;
  private final Duration timeout;
  private final Semaphore slots = new Semaphore(2);

  ToolFreeAgent(AgentProcessLauncher launcher, Path tmp, Duration timeout) {
    this.launcher = launcher;
    this.tmp = tmp;
    this.timeout = timeout;
  }

  static boolean supports(String agent) {
    return "claude-code".equals(agent) || "codex".equals(agent);
  }

  String complete(String agent, Launch account, String model, boolean lightweight, String instructions,
      String prompt, int replyLimit) {
    return complete(agent, account, model, lightweight, instructions, prompt, replyLimit, List.of());
  }

  String complete(String agent, Launch account, String model, boolean lightweight, String instructions,
      String prompt, int replyLimit, List<CreateRequest.Image> pictures) {
    return complete(agent, account, model, lightweight, instructions, prompt, replyLimit, pictures, null);
  }

  String complete(String agent, Launch account, String model, boolean lightweight, String instructions,
      String prompt, int replyLimit, List<CreateRequest.Image> pictures, Consumer<ModelUsage> usage) {
    if (account == null || !supports(agent) || !slots.tryAcquire()) return null;
    boolean claudeImages = "claude-code".equals(agent) && !pictures.isEmpty();
    long deadline = System.nanoTime() + timeout.toNanos();
    Path cwd = null;
    try {
      cwd = Files.createTempDirectory(tmp, lightweight ? "task-skills-" : "run-memory-");
      Launch inference;
      String resolvedModel;
      if ("codex".equals(agent)) {
        var selected = run(account, cwd, CODEX_PROBE, deadline, process -> lightweight
            ? AgentModelCatalog.classificationModel(process.stdout(), process.stdin())
            : AgentModelCatalog.compressionModel(process.stdout(), process.stdin(), model));
        if (selected == null) return null;
        String accountHome = account.env().get("CODEX_HOME");
        if (!lightweight && accountHome != null && !Files.isSameFile(Path.of(accountHome), selected.accountHome())) {
          return null;
        }
        if (!pictures.isEmpty() && !selected.acceptsImages()) {
          throw ProblemException.unprocessable("Images unavailable", "Choose a Codex account with an image-capable "
              + "default model, select Claude Code, or remove the pictures.", "/images");
        }
        resolvedModel = selected.id();
        inference = CodexInferenceModel.launch(account, cwd, selected, instructions, pictures, usage != null);
        if (inference == null) return null;
      } else {
        resolvedModel = null;
        var args = new ArrayList<>(List.of("-p"));
        if (model != null) args.addAll(List.of("--model", model));
        if (!lightweight) args.addAll(List.of("--setting-sources", "user"));
        args.addAll(List.of("--safe-mode", "--tools", "", "--strict-mcp-config", "--disable-slash-commands",
            "--no-session-persistence", "--permission-mode", "dontAsk", "--settings", "{\"disableAllHooks\":true}",
            "--system-prompt", instructions));
        if (claudeImages) args.addAll(List.of("--input-format", "stream-json"));
        if (claudeImages || usage != null) args.addAll(List.of("--output-format", "stream-json", "--verbose"));
        else args.addAll(List.of("--output-format", "text"));
        inference = new Launch(account.program(), args, account.env());
      }
      return run(inference, cwd, inference.args(), deadline, process -> {
        try (var input = process.stdin()) {
          if (claudeImages) writeClaudePrompt(input, prompt, pictures);
          else input.write(prompt.getBytes(StandardCharsets.UTF_8));
        }
        if (claudeImages || usage != null) {
          String reply = readResult(process.stdout(), replyLimit, resolvedModel, usage);
          return reply != null && process.exited().get() == 0 ? reply : null;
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
        // The inaccessible directory remains inside the private core home.
      }
      slots.release();
    }
  }

  private static void writeClaudePrompt(OutputStream out, String prompt, List<CreateRequest.Image> pictures)
      throws IOException {
    var frame = JSON.createObjectNode().put("type", "user");
    var content = frame.putObject("message").put("role", "user").putArray("content");
    content.addObject().put("type", "text").put("text", prompt);
    for (var picture : pictures) {
      content.addObject().put("type", "image").putObject("source").put("type", "base64")
          .put("media_type", picture.mimeType()).put("data", picture.data());
    }
    out.write(JSON.writeValueAsBytes(frame));
    out.write('\n');
  }

  /** Accept only a completed turn's text. A failed Claude turn can still report spend. */
  static String readResult(InputStream out, int limit, String codexModel, Consumer<ModelUsage> usage)
      throws IOException {
    return readResult(out, limit, codexModel, usage, null);
  }

  static String readResult(InputStream out, int limit, String codexModel, Consumer<ModelUsage> usage,
      Consumer<JsonNode> events) throws IOException {
    var frames = new FrameReader(out, 256 * 1024);
    String reply = null;
    List<ModelUsage> metrics = List.of();
    boolean ended = false;
    int total = 0;
    for (int n; (n = frames.next()) >= 0;) {
      if ((total += n) > 1024 * 1024) return null;
      JsonNode frame = JSON.readTree(frames.buffer(), 0, n);
      frames.wipe(n);
      String type = frame.path("type").asString("");
      if ("control_request".equals(type)) return null;
      if (events != null && !ended) events.accept(frame);
      if (codexModel == null && "result".equals(type)) {
        if (ended) return null;
        ended = true;
        if (usage != null) metrics = SessionUsage.claudeResult(frame, List.of());
        if ("success".equals(frame.path("subtype").asString("")) && !frame.path("is_error").asBoolean(true)
            && frame.path("result").isString()) reply = frame.path("result").asString();
      } else if (codexModel != null) {
        if (ended || "turn.failed".equals(type) || "error".equals(type)) return null;
        if ("item.completed".equals(type) && "agent_message".equals(frame.at("/item/type").asString(""))
            && frame.at("/item/text").isString()) reply = frame.at("/item/text").asString();
        if ("turn.completed".equals(type)) {
          ended = true;
          var u = frame.path("usage");
          var sample = SessionUsage.counts(codexModel, SessionUsage.count(u, "input_tokens"),
              SessionUsage.count(u, "cached_input_tokens"), SessionUsage.count(u, "cache_write_input_tokens"),
              SessionUsage.count(u, "output_tokens"), null, false);
          if (sample != null) metrics = List.of(sample);
        }
      }
    }
    if (usage != null) metrics.forEach(usage);
    return ended && reply != null && reply.getBytes(StandardCharsets.UTF_8).length <= limit ? reply : null;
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
      Thread.ofVirtual().name("agent-inference-query").start(work);
      return work.get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS);
    } finally {
      process.stop();
      work.cancel(true);
    }
  }
}
