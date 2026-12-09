package com.gaterook.core.development;

import com.gaterook.connectors.support.LocalPrograms;
import com.gaterook.core.development.internal.DisplayPaths;
import com.gaterook.core.development.internal.agents.AccountLogin;
import com.gaterook.core.development.internal.agents.AccountStatus;
import com.gaterook.core.development.internal.agents.AgentAccounts;
import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.agents.AgentDetector;
import com.gaterook.core.development.internal.agents.AgentSpec;
import com.gaterook.core.development.internal.agents.Jobs;
import com.gaterook.core.development.internal.install.AgentInstaller;
import com.gaterook.core.development.internal.session.AgentModelCatalog;
import com.gaterook.core.development.internal.session.CursorModelPreferences;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import tools.jackson.databind.node.JsonNodeFactory;

/**
 * The coding agents of this computer for the Development tab: which are installed and how old, their accounts, signing
 * an account in, installing or updating a program, and the jobs those start. Everything is named by ids the core
 * knows (an agent of the fixed catalog, an account row, a job); no command, URL or path comes in from the caller.
 */
public class DevelopmentAgents {

  /**
   * One account. {@code folder} is the real folder its program keeps the sign-in in ({@code null}: the OS keyring),
   * {@code folderDisplay} the same written from the home folder ({@code ~/.claude}).
   *
   * <p>{@code signIn} is {@code signedIn} or {@code notSignedIn} only when the agent's own status command said so, at
   * {@code signInCheckedAt}; otherwise {@code unknown}, with {@code signInCheckedAt} {@code null} when nothing was
   * asked (an agent without such a command, a missing program, an account not checked yet). {@code signedInAs} is who
   * the status command named ({@code signedInAsVerified}), or else who the last sign-in printed; nobody when the
   * status command said the account is signed out.
   */
  public record AccountView(String id, String name, String folder, boolean usual, boolean isDefault,
      String signedInAs, boolean signedInAsVerified, String plan, Instant limitedUntil, Instant createdAt,
      long version, boolean verified, String folderDisplay, String signIn, Instant signInCheckedAt) {}

  /**
   * One agent. {@code state} is {@code ready}, {@code tooOld}, {@code missing} or {@code unknown}; {@code methods} are
   * the ids ({@code install}, {@code update}) the person may ask for on this system. {@code programDisplay} is the
   * program written from the home folder.
   */
  public record AgentView(String id, String name, List<String> programs, String protocol, String accountEnv,
      String loginCommand, boolean interactiveLogin, int maxAccounts, String state, String program, String version,
      String minimum, List<String> methods, List<AccountView> accounts, String programDisplay) {}

  /** A job's state and the output lines after the sequence number asked for (masked). */
  public record JobView(String id, String kind, String subject, String state, Integer exitCode,
      List<LineView> lines, long last, Instant startedAt, Instant endedAt) {}

  /** A null favorite means the CLI did not distinguish any primary models. */
  public record ModelOption(String id, String label, Boolean favorite, Boolean supportsUltra, Boolean supportsFast) {
    public ModelOption(String id, String label, Boolean favorite) {
      this(id, label, favorite, null, null);
    }
  }
  /** Provider settings for the probed account/model, or null if the CLI did not report them. */
  public record ModelList(List<ModelOption> models, String message, List<String> recentModelIds, Boolean ultraMode,
      String defaultModel, Boolean fastMode) {
    public ModelList(List<ModelOption> models, String message) {
      this(models, message, List.of(), null, null, null);
    }
  }

  public record LineView(long seq, String text) {}

  /**
   * What the person is shown before running an installer, all of it from the catalog and the core. {@code command} is
   * what GateRook runs. {@code script}: GateRook downloaded a script from {@code source} (after {@code redirects}), and
   * {@code sha256} and {@code bytes} are the script's; without a script ({@code winget}) the three are {@code null}.
   * {@code confirmDigest} is what Install sends back ({@code confirmDigest} of the install request): the script's
   * SHA-256, or the hash of the command when there is no script, never to be shown as a script's. {@code vendorCommand}
   * is the maker's own command for the same installer, shown and never run; {@code installsTo} the folder the
   * installer puts the program in, written from the home folder; {@code elevation} whether it can ask for administrator
   * rights; {@code accepts} the agreements the command accepts for the person, in words ({@code null}: none);
   * {@code osUser} the account of this computer it runs as.
   */
  public record InstallPlanView(String agent, String methodId, String command, boolean script, String source,
      List<String> redirects, String sha256, Long bytes, String confirmDigest, String explanation,
      String vendorCommand, String installsTo, boolean elevation, String accepts, String osUser) {}

  private final AgentDetector detector;
  private final AgentModelCatalog models;
  private final AgentAccounts accounts;
  private final AccountStatus status;
  private final AccountLogin login;
  private final AgentInstaller installer;
  private final Jobs jobs;
  private final EventBus events;
  private final Supplier<Map<String, String>> coreEnv;
  private final Path userHome;
  private final AccountRemoval removal;
  private final Map<String, AgentDetector.Detection> detections = new ConcurrentHashMap<>();
  /** What the status commands said, by account id; kept in memory only. */
  private final Map<String, AccountStatus.Result> signIns = new ConcurrentHashMap<>();

  /** How an account is removed: the runs may refuse first, while one of the account's is in progress. */
  public interface AccountRemoval {

    /** Runs {@code removal} for the account, or refuses with a problem for the person. */
    void remove(String accountId, Runnable removal);
  }

  /**
   * @param coreEnv  the core's environment: the usual account of a core started with an account variable keeps it
   * @param userHome the folder paths are shown from
   * @param removal  how an account is removed (the runs' check of its runs in progress)
   */
  public DevelopmentAgents(AgentDetector detector, AgentAccounts accounts, AccountStatus status, AccountLogin login,
      AgentInstaller installer, Jobs jobs, EventBus events, Supplier<Map<String, String>> coreEnv, Path userHome,
      AccountRemoval removal, AgentModelCatalog models) {
    this.models = models;
    this.detector = detector;
    this.accounts = accounts;
    this.status = status;
    this.login = login;
    this.installer = installer;
    this.jobs = jobs;
    this.events = events;
    this.coreEnv = coreEnv;
    this.userHome = userHome;
    this.removal = removal;
  }

  /**
   * The agents with what is known of them. The programs are looked for, and the accounts' sign-ins asked, on the first
   * call only: then on a scan, after an installer and after a sign-in.
   */
  public List<AgentView> agents() {
    if (detections.size() < AgentCatalog.all().size()) {
      detectAll();
    }
    return view();
  }

  /** Looks for the programs again, the login shell's {@code PATH} included. */
  public List<AgentView> scan() {
    LocalPrograms.refresh();
    detectAll();
    announceChange();
    return view();
  }

  /** Looks for one agent's program again and asks its accounts' sign-ins; what an installer's end calls. */
  public void detectAgain(String agent) {
    AgentCatalog.find(agent).ifPresent(this::detectAndCheck);
    announceChange();
  }

  /** Asks the account's agent again whether the account is signed in; what the end of a sign-in calls. */
  public void checkSignIn(String accountId) {
    try {
      AgentAccounts.Account account = accounts.get(accountId);
      AgentSpec spec = AgentCatalog.find(account.agent()).orElseThrow();
      AgentDetector.Detection found = detections.get(spec.id());
      check(spec, found != null ? found : detector.detect(spec), account);
    } catch (RuntimeException e) {
      // The account was removed meanwhile: there is nothing to ask.
      signIns.remove(accountId);
    }
    announceChange();
  }

  public ModelList models(String accountId) {
    return models(accountId, null);
  }

  /** Only an intact account row and its checked folder determine which CLI and sign-in answer. */
  public ModelList models(String accountId, String model) {
    if (model != null && !AgentModelCatalog.validModel(model)) {
      throw ProblemException.unprocessable("Model", "Choose a valid model.", "/model");
    }
    AgentAccounts.Account account = accounts.get(accountId);
    if (!account.verified()) {
      throw ProblemException.conflict("Account changed", "This account was changed outside GateRook.");
    }
    AgentSpec spec = AgentCatalog.find(account.agent()).orElseThrow();
    Path folder = accounts.folderFor(accountId);
    AgentDetector.Detection program = detections.computeIfAbsent(spec.id(), ignored -> detector.detect(spec));
    if (program.program() == null || program.state() == AgentDetector.State.TOO_OLD) {
      return new ModelList(List.of(), "Install or update " + spec.name() + " to list its models.");
    }
    Map<String, String> env = coreEnv.get();
    AgentCatalog.Launch launch = AgentCatalog.launch(spec, program.program(), folder, env);
    Supplier<AccountStatus.Result> signIn = () -> status.check(spec, launch.program(), launch.env());
    return models.list(spec, launch, model, () -> signIn.get().state() == AccountStatus.State.SIGNED_IN, catalog -> {
      ModelList grouped = spec.id().equals("cursor") && account.usual()
          ? CursorModelPreferences.apply(catalog, userHome, env, signIn)
          : catalog;
      var offered = grouped.models().stream().map(ModelOption::id).collect(Collectors.toSet());
      List<String> recent = accounts.recentModels(account.id()).stream()
          .filter(id -> id.isEmpty() || offered.contains(id)).toList();
      return new ModelList(grouped.models(), grouped.message(), recent, grouped.ultraMode(), grouped.defaultModel(), grouped.fastMode());
    });
  }

  public AccountView addAccount(String agent, String name) {
    AccountView added = view(accounts.add(agent, name));
    announceChange();
    return added;
  }

  public AccountView renameAccount(String id, String name, long version) {
    AccountView renamed = view(accounts.rename(id, name, version));
    announceChange();
    return renamed;
  }

  public AccountView makeDefault(String id) {
    AccountView made = view(accounts.makeDefault(id));
    announceChange();
    return made;
  }

  /** Removes the account: 409 while one of its runs is in progress. */
  public void removeAccount(String id, long version) {
    removal.remove(id, () -> accounts.remove(id, version));
    signIns.remove(id);
    announceChange();
  }

  /** Starts the sign-in of the account; returns the job. */
  public String signIn(String accountId) {
    return login.start(accountId);
  }

  public InstallPlanView installPlan(String agent, String methodId) {
    AgentInstaller.Plan p = installer.plan(agent, methodId);
    return new InstallPlanView(p.agent(), p.methodId(), p.command(), p.script(), p.source(), p.redirects(), p.sha256(),
        p.bytes(), p.confirmDigest(), p.explanation(), p.about().vendorCommand(),
        DisplayPaths.display(userHome.resolve(p.about().installsTo()), userHome), p.about().elevation(),
        p.about().accepts(), System.getProperty("user.name"));
  }

  /** Runs the installer the person saw ({@code confirmDigest} is its plan's SHA-256); returns the job. */
  public String install(String agent, String methodId, String confirmDigest) {
    return installer.install(agent, methodId, confirmDigest);
  }

  public JobView job(String id, long after) {
    Jobs.Snapshot s = jobs.snapshot(id, after);
    return new JobView(s.id(), s.kind(), s.subject(), s.state().id(), s.exitCode(), s.lines().stream()
        .map(l -> new LineView(l.seq(), l.text())).toList(), s.last(), s.startedAt(), s.endedAt());
  }

  public void cancelJob(String id) {
    jobs.cancel(id);
  }

  private void detectAll() {
    join(AgentCatalog.all().stream().map(spec -> Thread.ofVirtual().start(() -> detectAndCheck(spec))).toList());
  }

  /** Finds the agent's program, then asks each of its accounts' sign-ins at the same time. */
  private void detectAndCheck(AgentSpec spec) {
    AgentDetector.Detection found = detector.detect(spec);
    detections.put(spec.id(), found);
    join(accounts.list(spec.id()).stream().map(a -> Thread.ofVirtual().start(() -> check(spec, found, a))).toList());
  }

  /**
   * Runs the agent's status command for the account, with the variables a run of it gets: its own folder, or for the
   * usual account what the agent uses by itself. A row changed outside GateRook or a missing program isn't asked.
   */
  private void check(AgentSpec spec, AgentDetector.Detection found, AgentAccounts.Account account) {
    if (!account.verified() || found.program() == null || !AccountStatus.checks(spec)) {
      signIns.remove(account.id());
      return;
    }
    Path folder;
    try {
      folder = accounts.folderFor(account.id());
    } catch (RuntimeException e) {
      signIns.remove(account.id());
      return;
    }
    signIns.put(account.id(), status.check(spec, found.program(), AgentCatalog.launch(spec, found.program(), folder,
        coreEnv.get()).env()));
  }

  private static void join(List<Thread> threads) {
    for (Thread t : threads) {
      try {
        t.join();
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw ProblemException.conflict("Interrupted", "The scan was interrupted.");
      }
    }
  }

  private List<AgentView> view() {
    Map<String, List<AccountView>> byAgent = new java.util.LinkedHashMap<>();
    accounts.list().forEach(a -> byAgent.computeIfAbsent(a.agent(), k -> new ArrayList<>()).add(view(a)));
    return AgentCatalog.all().stream().map(spec -> {
      AgentDetector.Detection d = detections.get(spec.id());
      return new AgentView(spec.id(), spec.name(), spec.programs(), spec.protocol(), spec.accountEnv(),
          spec.loginCommand(), spec.interactiveLogin(), spec.maxAccounts(), d.state().id(), d.program() == null ? null
              : d.program().toString(), d.version(), spec.minimum(), installer.methods(spec.id()),
          byAgent.getOrDefault(spec.id(), List.of()), DisplayPaths.display(d.program(), userHome));
    }).toList();
  }

  private AccountView view(AgentAccounts.Account a) {
    AccountStatus.Result s = a.verified() ? signIns.getOrDefault(a.id(), AccountStatus.Result.NOT_CHECKED)
        : AccountStatus.Result.NOT_CHECKED;
    boolean named = s.state() == AccountStatus.State.SIGNED_IN && s.who() != null;
    String who = named ? s.who() : s.state() == AccountStatus.State.NOT_SIGNED_IN ? null : a.signedInAs();
    return new AccountView(a.id(), a.name(), a.folder() == null ? null : a.folder().toString(), a.usual(),
        a.isDefault(), who, named, a.plan(), a.limitedUntil(), a.createdAt(), a.version(), a.verified(),
        DisplayPaths.display(a.folder(), userHome), s.state().id(), s.checkedAt());
  }

  /** Tells the UI that agents or accounts changed ({@code development.agents}); never what changed. */
  public void announceChange() {
    events.publish("development.agents", JsonNodeFactory.instance.objectNode().put("changed", true));
  }
}
