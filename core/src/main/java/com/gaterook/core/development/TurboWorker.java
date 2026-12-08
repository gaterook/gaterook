package com.gaterook.core.development;

import com.gaterook.core.development.internal.agents.AgentCatalog.Launch;
import com.gaterook.core.development.internal.agents.AgentSpec;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.PipedProcess;
import com.gaterook.core.development.internal.session.AgentModelCatalog;
import com.gaterook.core.development.internal.session.AgentSession.SessionException;
import com.gaterook.core.development.internal.session.RunItem.ModelUsage;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.Taint;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.regex.Pattern;
import org.springframework.util.FileSystemUtils;
import tools.jackson.databind.json.JsonMapper;

/** One independently cancellable coding worker in a worktree provisioned by the coordinator. */
public final class TurboWorker {
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final Pattern LUNA = Pattern.compile("gpt-[0-9]+(?:\\.[0-9]+)*-luna(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?");
  private static final Pattern HAIKU = Pattern.compile("claude-haiku-[0-9]+(?:[-.][0-9]+)*");
  static final String INSTRUCTIONS = "Implement only this independent subtask in your assigned checkout. "
      + "Inspect the relevant code, make the scoped changes, and run a focused compile or syntax check. "
      + "Leave the full test suite and integration to the coordinator. Leave your changes in this checkout. "
      + "Do not publish, commit or change Git refs. Report what changed, which check you ran, and any failure.";
  private static final int MAX_REPLY = 16_000;

  public record Parent(AgentSpec agent, Launch account, Path privateDir) {}
  public static final class Prepared {
    private final Parent parent;
    private final String model;
    private final Path codexHome;

    private Prepared(Parent parent, String model, Path codexHome) {
      this.parent = parent;
      this.model = model;
      this.codexHome = codexHome;
    }

    public String model() { return model; }
  }
  public record Result(String model, String summary) {}

  private final AgentProcessLauncher launcher;
  private final AgentModelCatalog catalog;
  private final Masker masker;
  private final Duration timeout;

  public TurboWorker(AgentProcessLauncher launcher, AgentModelCatalog catalog, Masker masker, Duration timeout) {
    this.launcher = launcher;
    this.catalog = catalog;
    this.masker = masker;
    this.timeout = timeout;
  }

  /** Resolve the model once for a batch on the same verified account. */
  public Prepared prepare(Parent parent) throws SessionException {
    String provider = parent.agent().id();
    if (!provider.equals("codex") && !provider.equals("claude-code")) {
      throw new SessionException("TurboCode requires a Claude Code or Codex account.");
    }
    Launch account = TurboWorkerPolicy.account(parent.account(), parent.agent());
    parent = new Parent(parent.agent(), account, parent.privateDir());
    var offered = catalog.list(parent.agent(), account, models -> models);
    var ids = offered.models().stream().map(DevelopmentAgents.ModelOption::id).toList();
    boolean codex = provider.equals("codex");
    String model = selectModel(provider, ids);
    if (model == null) throw new SessionException("The account did not offer a " + (codex ? "Luna" : "Haiku") + " model.");
    if (!codex) return new Prepared(parent, model, null);
    try {
      var selected = run(parent.account(), parent.privateDir(), List.of("app-server", "--disable", "plugins", "--disable",
          "hooks", "-c", "mcp_servers={}", "-c", "project_root_markers=[]"), AgentModelCatalog.TIMEOUT, () -> false,
          process -> AgentModelCatalog.compressionModel(process.stdout(), process.stdin(), model));
      String accountHome = parent.account().env().get("CODEX_HOME");
      if (selected == null || !selected.id().equals(model)
          || accountHome != null && !Files.isSameFile(Path.of(accountHome), selected.accountHome())) {
        throw new SessionException("Could not verify the worker model and sign-in on this Codex account.");
      }
      return new Prepared(parent, model, selected.accountHome());
    } catch (IOException e) {
      throw new SessionException("Could not verify the worker's Codex account.", e);
    }
  }

  static String selectModel(String provider, List<String> ids) {
    if (provider.equals("claude-code")) {
      if (ids.contains("haiku")) return "haiku";
      return ids.stream().filter(id -> HAIKU.matcher(id).matches()).findFirst().orElse(null);
    }
    if (!provider.equals("codex")) return null;
    return ids.stream().filter(id -> LUNA.matcher(id).matches()).findFirst().orElse(null);
  }

  /** The caller owns the job ID, account lease, worktree lifetime and persistence of its result. */
  public Result execute(Prepared prepared, Path worktree, String jobId, String instruction, BooleanSupplier cancelled,
      Consumer<ModelUsage> usage) throws SessionException {
    if (instruction == null || instruction.isBlank() || instruction.length() > 16_000) {
      throw new SessionException("Provide a worker instruction of up to 16000 characters.");
    }
    if (cancelled.getAsBoolean()) throw new SessionException("The worker was cancelled.");
    Parent parent = prepared.parent;
    Path privateDir = null;
    Path temp = null;
    try {
      Path tree = worktree.toRealPath();
      if (!tree.equals(worktree) || !Files.isRegularFile(tree.resolve(".git"), LinkOption.NOFOLLOW_LINKS)
          || parent.privateDir().toRealPath().startsWith(tree)) {
        throw new SessionException("The worker needs a separate registered Git worktree.");
      }
      privateDir = Files.createTempDirectory(parent.privateDir(), "turbo-");
      GatewayPaths.ownerOnlyDirectory(privateDir);
      temp = temporaryFiles(privateDir, prepared.codexHome == null);
      GatewayPaths.ownerOnlyDirectory(temp);
      Launch launch = TurboWorkerPolicy.launch(parent.account(), prepared.model, prepared.codexHome, tree, privateDir, temp);
      String safe = JSON.writeValueAsString(mask(instruction)).replace("@", "\\u0040");
      String reply = run(launch, tree, launch.args(), timeout, cancelled, process -> {
        try (var input = process.stdin()) {
          input.write((INSTRUCTIONS + "\n\nAssigned subtask:\n" + safe).getBytes(StandardCharsets.UTF_8));
        }
        String text = ToolFreeAgent.readResult(process.stdout(), MAX_REPLY, prepared.codexHome == null ? null : prepared.model, usage);
        return text != null && process.exited().get() == 0 ? text : null;
      });
      if (reply == null || reply.isBlank()) throw new SessionException("The worker did not return a completed result.");
      return new Result(prepared.model, mask(reply));
    } catch (IOException e) {
      throw new SessionException("Could not start the isolated worker.", e);
    } finally {
      cleanup(temp);
      cleanup(privateDir);
    }
  }

  private static Path temporaryFiles(Path privateDir, boolean claude) throws IOException {
    // Claude uses a shared directory when a per-user socket path exceeds 44 bytes. Give the worker a short
    // canonical directory, private at creation, so its Bash command status and temporary files stay per job.
    if (claude && Files.isDirectory(Path.of("/tmp"))) {
      String name = "w" + UUID.randomUUID().toString().replace("-", "").substring(0, 16);
      return Files.createDirectory(Path.of("/tmp").toRealPath().resolve(name),
          PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
    }
    return Files.createDirectory(privateDir.resolve("tmp"));
  }

  private static void cleanup(Path directory) {
    if (directory == null) return;
    try {
      FileSystemUtils.deleteRecursively(directory);
    } catch (IOException ignored) {
      // A private temporary directory can remain if the operating system still holds a file.
    }
  }

  private String mask(String text) {
    return masker.text(text, new Taint(), MaskPolicy.SECRETS_ONLY).text();
  }

  @FunctionalInterface
  private interface Operation<T> { T run(PipedProcess process) throws Exception; }

  private <T> T run(Launch launch, Path cwd, List<String> args, Duration limit, BooleanSupplier cancelled,
      Operation<T> operation) throws IOException, SessionException {
    long deadline = System.nanoTime() + limit.toNanos();
    PipedProcess process = launcher.startWorkerPiped(launch.program(), args, cwd, launch.env());
    FutureTask<T> result = new FutureTask<>(() -> operation.run(process));
    Thread.ofVirtual().name("turbo-worker").start(result);
    try {
      while (!cancelled.getAsBoolean()) {
        long remaining = deadline - System.nanoTime();
        if (remaining <= 0) throw new SessionException("The worker exceeded its time limit.");
        try {
          T value = result.get(Math.min(remaining, TimeUnit.MILLISECONDS.toNanos(150)), TimeUnit.NANOSECONDS);
          if (cancelled.getAsBoolean()) throw new SessionException("The worker was cancelled.");
          return value;
        } catch (TimeoutException waiting) {
          // Cancellation is independent of the provider producing output.
        }
      }
      throw new SessionException("The worker was cancelled.");
    } catch (ExecutionException e) {
      throw new SessionException("The worker returned an invalid response.", e.getCause());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new SessionException("The worker was interrupted.", e);
    } finally {
      process.stop();
      result.cancel(true);
    }
  }
}
