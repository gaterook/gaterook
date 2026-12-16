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
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Semaphore;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.node.JsonNodeFactory;

/**
 * The coding agents of this computer for the Development tab: which are installed and how old, their accounts, signing
 * an account in, installing or updating a program, and the jobs those start. Everything is named by ids the core
 * knows (an agent of the fixed catalog, an account row, a job); no command, URL or path comes in from the caller.
 */
public class DevelopmentAgents implements AutoCloseable {

  /** How long a discovered model list stays valid in memory before refreshing (or until restart). */
  public static final Duration MODEL_CACHE_TTL = Duration.ofHours(12);
  private static final Logger log = LoggerFactory.getLogger(DevelopmentAgents.class);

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
      long version, boolean verified, String folderDisplay, String signIn, Instant signInCheckedAt,
      boolean lastUsed) {}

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

  /**
   * Provider settings for the probed account or model. {@code loadedAt} is when this catalog was read from the CLI;
   * null when the answer was empty or failed and must not be cached.
   */
  public record ModelList(List<ModelOption> models, String message, List<String> recentModelIds, Boolean ultraMode,
      String defaultModel, Boolean fastMode, Instant loadedAt) {
    public ModelList(List<ModelOption> models, String message) {
      this(models, message, List.of(), null, null, null, null);
    }

    public ModelList(List<ModelOption> models, String message, List<String> recentModelIds) {
      this(models, message, recentModelIds, null, null, null, null);
    }

    public ModelList(List<ModelOption> models, String message, List<String> recentModelIds, Boolean ultraMode,
        String defaultModel, Boolean fastMode) {
      this(models, message, recentModelIds, ultraMode, defaultModel, fastMode, null);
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
  private final Clock clock;
  private final Map<String, AgentDetector.Detection> detections = new ConcurrentHashMap<>();
  /** What the status commands said, by account id; kept in memory only. */
  private final Map<String, AccountStatus.Result> signIns = new ConcurrentHashMap<>();
  /** In-memory model catalogs by account id, valid for {@link #MODEL_CACHE_TTL} or until restart. */
  private final Map<String, CachedModels> modelCache = new ConcurrentHashMap<>();
  /** Deduplicates concurrent model probes per account id. */
  private final Map<String, CompletableFuture<ModelList>> inFlightModels = new ConcurrentHashMap<>();
  /** Monotonic generation per account id so invalidated/removed accounts never accept stale completions. */
  private final Map<String, AtomicLong> modelGenerations = new ConcurrentHashMap<>();
  /** Bounds background preloads to two concurrent probes so interactive refreshes keep a catalog slot free. */
  private final Semaphore preloadSlots = new Semaphore(2);
  private final Set<Thread> preloadThreads = ConcurrentHashMap.newKeySet();
  private volatile boolean closed;

  private record CachedModels(ModelList catalog, Instant loadedAt) {
    boolean fresh(Instant now) {
      return loadedAt != null && now.isBefore(loadedAt.plus(MODEL_CACHE_TTL));
    }
  }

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
    this(detector, accounts, status, login, installer, jobs, events, coreEnv, userHome, removal, models,
        Clock.systemUTC());
  }

  public DevelopmentAgents(AgentDetector detector, AgentAccounts accounts, AccountStatus status, AccountLogin login,
      AgentInstaller installer, Jobs jobs, EventBus events, Supplier<Map<String, String>> coreEnv, Path userHome,
      AccountRemoval removal, AgentModelCatalog models, Clock clock) {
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
    this.clock = clock == null ? Clock.systemUTC() : clock;
  }

  /** Detects connected AI IDEs and preloads their model lists in the background without blocking startup or UI. */
  public void startBackgroundPreload() {
    if (closed || detector == null || accounts == null || models == null) return;
    runPreloadThread("development-models-startup", () -> {
      if (detections.size() < AgentCatalog.all().size()) {
        detectAll();
      }
      preloadAllReadyAccounts();
    });
  }

  @Override
  public void close() {
    closed = true;
    for (Thread thread : preloadThreads) {
      thread.interrupt();
    }
    preloadThreads.clear();
  }

  /**
   * The agents with what is known of them. The programs are looked for, and the accounts' sign-ins asked, on the first
   * call only: then on a scan, after an installer and after a sign-in.
   */
  public List<AgentView> agents() {
    if (detections.size() < AgentCatalog.all().size()) {
      detectAll();
      preloadAllReadyAccounts();
    }
    return view();
  }

  /** Looks for the programs again, the login shell's {@code PATH} included. */
  public List<AgentView> scan() {
    Map<String, AgentDetector.Detection> previous = Map.copyOf(detections);
    LocalPrograms.refresh();
    detectAll();
    announceChange();
    for (AgentSpec spec : AgentCatalog.all()) {
      AgentDetector.Detection before = previous.get(spec.id());
      AgentDetector.Detection after = detections.get(spec.id());
      boolean changed = before == null || before.state() != after.state()
          || !Objects.equals(before.program(), after.program()) || !Objects.equals(before.version(), after.version());
      preloadAgentModels(spec.id(), changed);
    }
    return view();
  }

  /** Looks for one agent's program again and asks its accounts' sign-ins; what an installer's end calls. */
  public void detectAgain(String agent) {
    AgentCatalog.find(agent).ifPresent(spec -> {
      detectAndCheck(spec);
      announceChange();
      preloadAgentModels(spec.id(), true);
    });
  }

  /** Asks the account's agent again whether the account is signed in; what the end of a sign-in calls. */
  public void checkSignIn(String accountId) {
    AgentAccounts.Account account = null;
    try {
      account = accounts.get(accountId);
      AgentSpec spec = AgentCatalog.find(account.agent()).orElseThrow();
      AgentDetector.Detection found = detections.get(spec.id());
      check(spec, found != null ? found : detector.detect(spec), account);
    } catch (RuntimeException e) {
      // The account was removed meanwhile: there is nothing to ask.
      signIns.remove(accountId);
    }
    invalidateModels(accountId);
    announceChange();
    if (account != null && canUseAccount(account)) {
      preloadAccountModels(account.id());
    }
  }

  public ModelList models(String accountId) {
    return models(accountId, null, false);
  }

  /** Only an intact account row and its checked folder determine which CLI and sign-in answer. */
  public ModelList models(String accountId, String model) {
    return models(accountId, model, false);
  }

  /**
   * Returns a cached catalog while it is inside {@link #MODEL_CACHE_TTL}. {@code model} probes one model's native
   * settings; {@code refresh} reads that catalog from the CLI again.
   */
  public ModelList models(String accountId, String model, boolean refresh) {
    if (model != null && !AgentModelCatalog.validModel(model)) {
      throw ProblemException.unprocessable("Model", "Choose a valid model.", "/model");
    }
    AgentAccounts.Account account = accounts.get(accountId);
    if (!account.verified()) {
      throw ProblemException.conflict("Account changed", "This account was changed outside GateRook.");
    }
    AgentSpec spec = AgentCatalog.find(account.agent()).orElseThrow();
    Path folder = accounts.folderFor(accountId);
    String key = cacheKey(accountId, model);
    if (!refresh) {
      CachedModels cached = modelCache.get(key);
      if (cached != null && cached.fresh(clock.instant())) {
        return withRecent(account.id(), cached.catalog(), cached.loadedAt());
      }
    }
    ModelList loaded = loadOrJoinModels(spec, account, folder, model, false);
    return withRecent(account.id(), loaded, loaded.loadedAt());
  }

  public AccountView addAccount(String agent, String name) {
    AgentAccounts.Account created = accounts.add(agent, name);
    AccountView added = view(created, null);
    announceChange();
    AgentDetector.Detection detected = detections.get(agent);
    if (detected == null || detected.state() == AgentDetector.State.READY) {
      preloadAccountModels(created.id());
    }
    return added;
  }

  public AccountView renameAccount(String id, String name, long version) {
    AccountView renamed = view(accounts.rename(id, name, version), lastUsedId());
    announceChange();
    return renamed;
  }

  public AccountView makeDefault(String id) {
    AccountView made = view(accounts.makeDefault(id), lastUsedId());
    announceChange();
    return made;
  }

  /** Removes the account: 409 while one of its runs is in progress. */
  public void removeAccount(String id, long version) {
    removal.remove(id, () -> accounts.remove(id, version));
    signIns.remove(id);
    invalidateModels(id);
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
    String last = lastUsedId();
    accounts.list().forEach(a -> byAgent.computeIfAbsent(a.agent(), k -> new ArrayList<>()).add(view(a, last)));
    return AgentCatalog.all().stream().map(spec -> {
      AgentDetector.Detection d = detections.get(spec.id());
      return new AgentView(spec.id(), spec.name(), spec.programs(), spec.protocol(), spec.accountEnv(),
          spec.loginCommand(), spec.interactiveLogin(), spec.maxAccounts(), d.state().id(), d.program() == null ? null
              : d.program().toString(), d.version(), spec.minimum(), installer.methods(spec.id()),
          byAgent.getOrDefault(spec.id(), List.of()), DisplayPaths.display(d.program(), userHome));
    }).toList();
  }

  private AccountView view(AgentAccounts.Account a, String lastUsedId) {
    AccountStatus.Result s = a.verified() ? signIns.getOrDefault(a.id(), AccountStatus.Result.NOT_CHECKED)
        : AccountStatus.Result.NOT_CHECKED;
    boolean named = s.state() == AccountStatus.State.SIGNED_IN && s.who() != null;
    String who = named ? s.who() : s.state() == AccountStatus.State.NOT_SIGNED_IN ? null : a.signedInAs();
    return new AccountView(a.id(), a.name(), a.folder() == null ? null : a.folder().toString(), a.usual(),
        a.isDefault(), who, named, a.plan(), a.limitedUntil(), a.createdAt(), a.version(), a.verified(),
        DisplayPaths.display(a.folder(), userHome), s.state().id(), s.checkedAt(), a.id().equals(lastUsedId));
  }

  /** Tells the UI that agents or accounts changed ({@code development.agents}); never what changed. */
  public void announceChange() {
    if (events != null) {
      events.publish("development.agents", JsonNodeFactory.instance.objectNode().put("changed", true));
    }
  }

  private void announceModelsLoaded(String accountId) {
    if (events != null) {
      events.publish("development.models", JsonNodeFactory.instance.objectNode().put("accountId", accountId));
    }
  }

  private void preloadAllReadyAccounts() {
    if (closed || models == null || accounts == null) return;
    for (AgentSpec spec : AgentCatalog.all()) {
      preloadAgentModels(spec.id(), false);
    }
  }

  private void preloadAgentModels(String agentId, boolean invalidate) {
    if (closed || models == null || accounts == null) return;
    AgentDetector.Detection detection = detections.get(agentId);
    boolean ready = detection != null && detection.program() != null && detection.state() == AgentDetector.State.READY;
    for (AgentAccounts.Account account : accounts.list(agentId)) {
      if (!ready || !canUseAccount(account)) {
        invalidateModels(account.id());
        continue;
      }
      if (invalidate) {
        invalidateModels(account.id());
      }
      preloadAccountModels(account.id());
    }
  }

  /** Suggest only a verified account that isn't known to be signed out or at its usage limit. */
  Optional<AgentAccounts.Account> lastUsedAccount() {
    return accounts.lastUsed().filter(this::canUseAccount)
        .filter(a -> a.limitedUntil() == null || !a.limitedUntil().isAfter(clock.instant()));
  }

  private String lastUsedId() {
    return lastUsedAccount().map(AgentAccounts.Account::id).orElse(null);
  }

  /** A different provider's default or usual account, with no known sign-in or quota problem. */
  Optional<AgentAccounts.Account> mergeFallback(String agent) {
    return accounts.list(agent).stream().filter(a -> a.isDefault() || a.usual()).filter(this::canUseAccount)
        .filter(a -> a.limitedUntil() == null || !a.limitedUntil().isAfter(clock.instant()))
        .sorted(java.util.Comparator.comparing(AgentAccounts.Account::isDefault).reversed()).findFirst();
  }

  private boolean canUseAccount(AgentAccounts.Account account) {
    if (!account.verified()) return false;
    AccountStatus.Result signIn = signIns.get(account.id());
    return signIn == null || signIn.state() != AccountStatus.State.NOT_SIGNED_IN;
  }

  private void preloadAccountModels(String accountId) {
    if (closed || models == null || accounts == null) return;
    CachedModels cached = modelCache.get(accountId);
    if (cached != null && cached.fresh(clock.instant())) return;
    if (inFlightModels.containsKey(accountId)) return;
    runPreloadThread("development-models-" + accountId, () -> {
      boolean acquired = false;
      try {
        preloadSlots.acquire();
        acquired = true;
        if (closed) return;
        CachedModels current = modelCache.get(accountId);
        if (current != null && current.fresh(clock.instant())) return;
        AgentAccounts.Account account = accounts.get(accountId);
        if (!canUseAccount(account)) return;
        AgentSpec spec = AgentCatalog.find(account.agent()).orElseThrow();
        Path folder = accounts.folderFor(accountId);
        AgentDetector.Detection program = detections.computeIfAbsent(spec.id(), ignored -> detector.detect(spec));
        if (program.state() != AgentDetector.State.READY) return;
        loadOrJoinModels(spec, account, folder, null, true);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      } catch (RuntimeException e) {
        log.debug("Background model preload skipped for {}: {}", accountId, e.getMessage());
      } finally {
        if (acquired) preloadSlots.release();
      }
    });
  }

  private void runPreloadThread(String name, Runnable task) {
    if (closed) return;
    Thread.ofVirtual().name(name).start(() -> {
      Thread self = Thread.currentThread();
      preloadThreads.add(self);
      try {
        if (!closed) task.run();
      } catch (RuntimeException e) {
        log.debug("Background task {} ended: {}", name, e.getMessage());
      } finally {
        preloadThreads.remove(self);
      }
    });
  }

  private ModelList loadOrJoinModels(AgentSpec spec, AgentAccounts.Account account, Path folder, String model,
      boolean background) {
    String accountId = account.id();
    String key = cacheKey(accountId, model);
    long gen = generation(accountId).get();
    CompletableFuture<ModelList> created = new CompletableFuture<>();
    CompletableFuture<ModelList> existing = inFlightModels.putIfAbsent(key, created);
    if (existing != null) {
      return existing.join();
    }
    try {
      ModelList fetched = fetchModels(spec, account, folder, model);
      if (!fetched.models().isEmpty()) {
        Instant loadedAt = clock.instant();
        ModelList result = copy(fetched, List.of(), loadedAt);
        if (!closed && generation(accountId).get() == gen) {
          modelCache.put(key, new CachedModels(result, loadedAt));
          if (background && model == null) announceModelsLoaded(accountId);
        }
        created.complete(result);
        return result;
      }
      ModelList empty = copy(fetched, List.of(), null);
      created.complete(empty);
      return empty;
    } catch (RuntimeException e) {
      created.completeExceptionally(e);
      throw e;
    } finally {
      inFlightModels.remove(key, created);
    }
  }

  private ModelList fetchModels(AgentSpec spec, AgentAccounts.Account account, Path folder, String model) {
    // A desktop update can change which Codex a new run will use since the last AI apps scan.
    AgentDetector.Detection program = "codex".equals(spec.id()) ? detector.detect(spec)
        : detections.computeIfAbsent(spec.id(), ignored -> detector.detect(spec));
    if (program.program() == null || program.state() == AgentDetector.State.TOO_OLD) {
      return new ModelList(List.of(), "Install or update " + spec.name() + " to list its models.");
    }
    Map<String, String> env = coreEnv.get();
    AgentCatalog.Launch launch = AgentCatalog.launch(spec, program.program(), folder, env);
    Supplier<AccountStatus.Result> signIn = () -> status.check(spec, launch.program(), launch.env());
    return models.list(spec, launch, model, () -> signIn.get().state() == AccountStatus.State.SIGNED_IN, catalog -> {
      ModelList grouped = model == null && spec.id().equals("cursor") && account.usual()
          ? CursorModelPreferences.apply(catalog, userHome, env, signIn)
          : catalog;
      return copy(grouped, List.of(), null);
    });
  }

  private ModelList withRecent(String accountId, ModelList catalog, Instant loadedAt) {
    if (catalog.models().isEmpty()) {
      return copy(catalog, List.of(), loadedAt);
    }
    var offered = catalog.models().stream().map(ModelOption::id).collect(Collectors.toSet());
    List<String> recent = accounts.recentModels(accountId).stream()
        .filter(id -> id.isEmpty() || offered.contains(id)).toList();
    return copy(catalog, recent, loadedAt);
  }

  private static ModelList copy(ModelList catalog, List<String> recent, Instant loadedAt) {
    return new ModelList(catalog.models(), catalog.message(), recent, catalog.ultraMode(), catalog.defaultModel(),
        catalog.fastMode(), loadedAt);
  }

  private static String cacheKey(String accountId, String model) {
    return model == null || model.isEmpty() ? accountId : accountId + '\0' + model;
  }

  private void invalidateModels(String accountId) {
    generation(accountId).incrementAndGet();
    modelCache.keySet().removeIf(key -> key.equals(accountId) || key.startsWith(accountId + '\0'));
    inFlightModels.keySet().removeIf(key -> key.equals(accountId) || key.startsWith(accountId + '\0'));
  }

  private AtomicLong generation(String accountId) {
    return modelGenerations.computeIfAbsent(accountId, ignored -> new AtomicLong());
  }
}
