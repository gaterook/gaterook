package com.gaterook.core.development.internal.git;

import com.gaterook.connectors.support.LocalPrograms;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;
import java.util.function.Consumer;
import java.util.function.Function;

/**
 * Runs git for Development: an argv (never a shell line) as {@code git -C <folder> …}, no standard input, and the
 * environment of a coding agent's program ({@link AgentProcessLauncher#allowed}) plus {@code GIT_TERMINAL_PROMPT=0}
 * and {@code GH_PROMPT_DISABLED=1}, so git (or {@code gh}, run the same way) never waits for a password nobody can
 * type. A command that takes longer than its timeout is killed with
 * everything it started; what it prints is kept up to a cap.
 */
public final class GitRunner {

  /** How long a local command may take. */
  public static final Duration TIMEOUT = Duration.ofSeconds(30);
  /** How long a fetch may take. */
  public static final Duration FETCH_TIMEOUT = Duration.ofSeconds(90);
  /** Bytes kept of each output; the rest is read and dropped. */
  static final int MAX_OUTPUT = 1024 * 1024;

  /**
   * What a command printed and how it ended.
   *
   * @param cut whether the output was longer than the cap and only its start is in {@code out}
   */
  public record Result(int exit, String out, String err, boolean cut) {

    public boolean ok() {
      return exit == 0;
    }

    /** The output's first line, trimmed. */
    public String line() {
      String text = out.strip();
      int end = text.indexOf('\n');
      return end < 0 ? text : text.substring(0, end).strip();
    }

    /** What went wrong, in git's words: the last line of the error output that says something. */
    public String problem() {
      String[] lines = err.strip().split("\n");
      for (int i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].isBlank()) {
          return lines[i].strip();
        }
      }
      return "git ended with " + exit;
    }
  }

  /** git could not run, or a step failed; the message is for the person. */
  public static class GitException extends Exception {

    public GitException(String message) {
      super(message);
    }
  }

  private final Path git;
  private final Supplier<Map<String, String>> coreEnv;
  private final int maxOutput;

  public GitRunner(Path git, Supplier<Map<String, String>> coreEnv) {
    this(git, coreEnv, MAX_OUTPUT);
  }

  private GitRunner(Path git, Supplier<Map<String, String>> coreEnv, int maxOutput) {
    this.git = git;
    this.coreEnv = coreEnv;
    this.maxOutput = maxOutput;
  }

  /** The same program keeping only {@code bytes} of each output, to test what happens when an output is cut. */
  public GitRunner withMaxOutput(int bytes) {
    return new GitRunner(git, coreEnv, bytes);
  }

  /** git of this computer: the core's {@code PATH}, the usual folders, then the login shell's. */
  public static Optional<GitRunner> forThisComputer() {
    return forProgram("git");
  }

  /** Another program of this computer run the same way, such as GitHub's {@code gh}, found as git is. */
  public static Optional<GitRunner> forProgram(String name) {
    List<Path> usual = List.of(Path.of("/usr/bin"), Path.of("/opt/homebrew/bin"), Path.of("/usr/local/bin"));
    return LocalPrograms.find(name, usual).map(g -> new GitRunner(g, System::getenv));
  }

  /** {@code git -C <dir> args…} with the usual timeout. */
  public Result run(Path dir, String... args) throws GitException {
    return run(dir, TIMEOUT, args);
  }

  /** {@code git -C <dir> args…}; a failed command is a {@link Result}, not an exception. */
  public Result run(Path dir, Duration timeout, String... args) throws GitException {
    return run(dir, timeout, Map.of(), args);
  }

  /** {@code git -C <dir> args…} with variables of its own added, such as {@code GIT_INDEX_FILE}. */
  public Result run(Path dir, Duration timeout, Map<String, String> env, String... args) throws GitException {
    List<String> argv = new ArrayList<>(List.of(git.toString(), "-C", dir.toString()));
    argv.addAll(List.of(args));
    int command = 0;
    while (command + 2 < args.length && args[command].equals("-c")) {
      command += 2;
    }
    return start(argv, dir, timeout, env, "git " + args[command]);
  }

  /**
   * This runner's program, which need not be git ({@code gh}), with {@code args} in {@code dir}: the same
   * environment, no standard input, the same timeout and output cap.
   */
  public Result exec(Path dir, Duration timeout, Map<String, String> env, String... args) throws GitException {
    List<String> argv = new ArrayList<>(List.of(git.toString()));
    argv.addAll(List.of(args));
    return start(argv, dir, timeout, env, git.getFileName() + " " + args[0]);
  }

  /** Streams complete lines to a trusted parser, discarding the remainder on either byte limit. */
  public Result execLines(Path dir, Duration timeout, Map<String, String> env, int lineBytes, long totalBytes,
      Consumer<String> accept, String... args) throws GitException {
    if (lineBytes < 1 || totalBytes < lineBytes) throw new IllegalArgumentException("Invalid stream limits");
    List<String> argv = new ArrayList<>(List.of(git.toString()));
    argv.addAll(List.of(args));
    return start(argv, dir, timeout, env, git.getFileName() + " " + args[0],
        in -> lines(in, lineBytes, totalBytes, accept));
  }

  private Result start(List<String> argv, Path dir, Duration timeout, Map<String, String> extra, String what)
      throws GitException {
    return start(argv, dir, timeout, extra, what, in -> read(in, maxOutput));
  }

  private Result start(List<String> argv, Path dir, Duration timeout, Map<String, String> extra, String what,
      Function<InputStream, CompletableFuture<Output>> stdout) throws GitException {
    ProcessBuilder pb = new ProcessBuilder(argv).directory(dir.toFile());
    Map<String, String> env = pb.environment();
    env.clear();
    coreEnv.get().forEach((name, value) -> {
      if (AgentProcessLauncher.allowed(name)) {
        env.put(name, value);
      }
    });
    env.put("PATH", LocalPrograms.pathFor(git));
    env.put("GIT_TERMINAL_PROMPT", "0");
    env.put("GH_PROMPT_DISABLED", "1");
    env.putAll(extra);
    Process p;
    try {
      p = pb.start();
    } catch (IOException e) {
      throw new GitException(what.split(" ")[0] + " could not start: " + e.getMessage());
    }
    try {
      p.getOutputStream().close();
      CompletableFuture<Output> out = stdout.apply(p.getInputStream());
      CompletableFuture<Output> err = read(p.getErrorStream(), maxOutput);
      if (!p.waitFor(timeout.toMillis(), TimeUnit.MILLISECONDS)) {
        throw new GitException(what + " took longer than " + timeout.toSeconds() + " s and was stopped.");
      }
      Output printed = out.get(5, TimeUnit.SECONDS);
      return new Result(p.exitValue(), printed.text(), err.get(5, TimeUnit.SECONDS).text(), printed.cut());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new GitException(what + " was interrupted.");
    } catch (IOException | ExecutionException | TimeoutException e) {
      throw new GitException(what + " failed: " + e.getMessage());
    } finally {
      if (p.isAlive()) {
        p.descendants().forEach(ProcessHandle::destroyForcibly);
        p.destroyForcibly();
      }
    }
  }

  /** What a stream held: its first bytes as text, and whether there was more. */
  private record Output(String text, boolean cut) {}

  private static CompletableFuture<Output> lines(InputStream in, int lineBytes, long totalBytes, Consumer<String> accept) {
    CompletableFuture<Output> done = new CompletableFuture<>();
    Thread.ofVirtual().start(() -> {
      try (in) {
        byte[] buffer = new byte[8192];
        var line = new ByteArrayOutputStream();
        long total = 0;
        boolean cut = false;
        for (int n; (n = in.read(buffer)) != -1; ) {
          total += n;
          cut |= total > totalBytes;
          for (int start = 0; !cut && start < n; ) {
            int end = start;
            while (end < n && buffer[end] != '\n') end++;
            if (end - start > lineBytes - line.size()) {
              cut = true;
              break;
            }
            line.write(buffer, start, end - start);
            if (end < n) {
              accept.accept(line.toString(StandardCharsets.UTF_8));
              line.reset();
            }
            start = end + 1;
          }
        }
        done.complete(new Output("", cut || line.size() != 0));
      } catch (IOException | RuntimeException failed) {
        done.completeExceptionally(failed);
      }
    });
    return done;
  }

  /** Reads a stream to its end on a virtual thread, keeping the first {@code max} bytes. */
  private static CompletableFuture<Output> read(InputStream in, int max) {
    CompletableFuture<Output> text = new CompletableFuture<>();
    Thread.ofVirtual().start(() -> {
      ByteArrayOutputStream kept = new ByteArrayOutputStream();
      boolean cut = false;
      byte[] buf = new byte[8192];
      try (in) {
        int n;
        while ((n = in.read(buf)) >= 0) {
          int room = max - kept.size();
          kept.write(buf, 0, Math.max(0, Math.min(n, room)));
          cut |= n > room;
        }
      } catch (IOException e) {
        // The process ended or was killed: what was read is kept.
      }
      text.complete(new Output(kept.toString(StandardCharsets.UTF_8), cut));
    });
    return text;
  }
}
