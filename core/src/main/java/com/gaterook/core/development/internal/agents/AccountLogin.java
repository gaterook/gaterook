package com.gaterook.core.development.internal.agents;

import com.gaterook.core.development.internal.process.AgentProcess;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.platform.ProblemException;
import java.io.IOException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Consumer;
import java.util.function.Supplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Signs an account in by running the agent's own login command with the account's folder in its variable, no stdin. The
 * program prints a URL or a device code and opens the browser itself; its output (masked) is the job's lines. GateRook
 * never sees a token: the program keeps it in the account's folder or the OS keyring. Who is signed in is taken only
 * from what the program printed ("Logged in as …") and is kept as reported, not verified; when the job ends, however it
 * ends, the account's status command is asked ({@link AccountStatus}).
 */
public final class AccountLogin {

  /** The person has to finish a browser flow: long enough for that, short enough not to leave a program behind. */
  static final Duration TIMEOUT = Duration.ofMinutes(10);
  private static final Pattern WHO = Pattern.compile("(?i)\\b(?:logged|signed)\\s+in\\s+(?:as|with)\\s+([^\\s,;()]{3,128})");

  private final AgentAccounts accounts;
  private final AgentDetector detector;
  private final AgentProcessLauncher launcher;
  private final Jobs jobs;
  private final Supplier<Map<String, String>> coreEnv;
  private final Path workDir;
  private final Duration timeout;
  private final Consumer<String> ended;
  private final Map<String, String> running = new ConcurrentHashMap<>();

  public AccountLogin(AgentAccounts accounts, AgentDetector detector, AgentProcessLauncher launcher, Jobs jobs,
      Supplier<Map<String, String>> coreEnv, Path workDir, Duration timeout, Consumer<String> ended) {
    this.accounts = accounts;
    this.detector = detector;
    this.launcher = launcher;
    this.jobs = jobs;
    this.coreEnv = coreEnv;
    this.workDir = workDir;
    this.timeout = timeout;
    this.ended = ended;
  }

  /** Starts the sign-in of the account and returns the id of its job. */
  public String start(String accountId) {
    AgentAccounts.Account account = accounts.get(accountId);
    AgentSpec spec = AgentCatalog.find(account.agent()).orElseThrow();
    if (spec.interactiveLogin()) {
      throw ProblemException.unprocessable("Sign in in a terminal", spec.name() + " signs in only in its own "
          + "terminal screen: run " + spec.programs().getFirst() + " there once. GateRook picks the sign-in up "
          + "afterwards.", null);
    }
    Path folder = accounts.folderFor(accountId);
    AgentDetector.Detection found = detector.detect(spec);
    if (found.state() == AgentDetector.State.MISSING || found.program() == null) {
      throw ProblemException.conflict("Not installed", spec.name() + " isn't installed on this computer. Install "
          + "it first.");
    }
    Jobs.Job job;
    synchronized (running) {
      if (jobs.running(running.get(accountId))) {
        throw ProblemException.conflict("Already signing in", "A sign-in of this account is running. Finish or "
            + "cancel it first.");
      }
      job = jobs.start("sign-in", spec.id() + "/" + account.name());
      running.put(accountId, job.id());
    }
    AgentCatalog.Launch login = AgentCatalog.login(spec, found.program(), folder, coreEnv.get());
    AgentProcess process;
    try {
      process = launcher.start(login.program(), login.args(), workDir, login.env());
    } catch (IOException e) {
      running.remove(accountId, job.id());
      job.line("Can't start " + spec.programs().getFirst() + ": " + e.getMessage());
      job.finish(Jobs.State.FAILED, null);
      return job.id();
    }
    jobs.watch(job, process, timeout, outcome -> {
      running.remove(accountId, job.id());
      if (outcome.state() == Jobs.State.SUCCEEDED) {
        String who = outcome.lines().stream().map(WHO::matcher).filter(Matcher::find).map(m -> m.group(1))
            .reduce((a, b) -> b).orElse(null);
        try {
          accounts.reportSignedIn(accountId, who);
        } catch (RuntimeException e) {
          // The account was removed or changed meanwhile: the sign-in itself still happened.
        }
      }
      ended.accept(accountId);
    });
    return job.id();
  }
}
