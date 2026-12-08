package com.gaterook.core.development;

import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.Taint;
import java.time.Clock;
import java.time.Instant;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Component;

/** Operator-authorized, snapshot-bound execution evidence kept separately from agent reports. */
@Component
public final class VerificationEvidence {
  public record Repository(String id) {}
  public record View(String tree, String workProfile, int round, String mode, List<Repository> repositories,
      List<String> criteria, java.util.Map<String,String> criterionLabels,
      List<VerificationRequirements.Obligation> obligations, List<VerificationPlanCase> plannedChecks, List<Check> checks) {}
  public record Observation(String criterion, String repository, String recipe, String selector, String phase,
      String tree, String outcome, String diagnostic, int discovered, int passed, int failed, boolean reconstructed, String assertionCase) {}
  public record AgentView(String tree, List<Repository> repositories, java.util.Map<String,String> criteria,
      List<String> requiredCriteria, List<VerificationRequirements.Obligation> obligations, List<VerificationPlanCase> plannedChecks,
      List<Observation> attempts) {}
  static Observation observe(Check c) {
    return new Observation(c.criterion(), c.repository(), c.recipe(), c.selector(), c.phase(), c.tree(),
        c.outcome(), c.diagnostic(), c.discovered(), c.passed(), c.failed(), c.reconstructed(), c.assertionCase());
  }
  AgentView agentView(String id) {
    View v = view(id);
    return new AgentView(v.tree(), v.repositories(), v.criterionLabels(), v.criteria(), v.obligations(), v.plannedChecks(),
        v.checks().stream().skip(Math.max(0, v.checks().size() - 50)).map(VerificationEvidence::observe).toList());
  }
  public record Request(String tree, String repository, String criterion, String recipe, String selector,
      String phase, String expectedFailure, String testFile) {}
  public record Check(String id, String repository, String criterion, String recipe, String selector, String phase,
      String expectedFailure, String testFile, String tree, String repositoryTree, String workProfile, int round,
      String mode, String runState, String environment, String policyVersion, String recipeVersion, String command,
      String baselineTree, String baselineRepositoryTree, String slice, String testBlob, String assertionCase,
      boolean reconstructed, String session, int attempt, String createdAt, String startedAt, String endedAt,
      String outcome, String diagnostic, Integer exitCode, int discovered, int passed, int failed, int skipped) {
    Check status(String next, String info, VerificationReports.Result result, Instant now) {
      return status(next, info, result, now, session);
    }
    Check status(String next, String info, VerificationReports.Result result, Instant now, String ownerSession) {
      return new Check(id, repository, criterion, recipe, selector, phase, expectedFailure, testFile, tree,
          repositoryTree, workProfile, round, mode, runState, environment, policyVersion, recipeVersion, command,
          baselineTree, baselineRepositoryTree, slice, testBlob,
          result != null && !result.assertionCase().isEmpty() ? result.assertionCase() : assertionCase,
          reconstructed, ownerSession, attempt, createdAt, "running".equals(next) ? now.toString() : startedAt,
          "running".equals(next) ? null : now.toString(), next, info,
          result == null ? null : result.exitCode(), result == null ? 0 : result.discovered(),
          result == null ? 0 : result.passed(), result == null ? 0 : result.failed(), result == null ? 0 : result.skipped());
    }
  }

  private final ObjectProvider<RunService> runs;
  private final VerificationLedger ledger;
  private final VerificationRunner runner;
  private final Masker masker;
  private final Clock clock;
  private final String session = UUID.randomUUID().toString();
  private final Semaphore capacity = new Semaphore(2);
  private final Object[] stripes = new Object[64];

  VerificationEvidence(ObjectProvider<RunService> runs, VerificationLedger ledger, VerificationRunner runner,
      Masker masker, Clock clock) {
    this.runs = runs;
    this.ledger = ledger;
    this.runner = runner;
    this.masker = masker;
    this.clock = clock;
    Arrays.setAll(stripes, i -> new Object());
  }

  public View view(String id) {
    var target = runs.getObject().verificationTarget(id);
    var checks = checks(id);
    return new View(target.tree(), target.workProfile(), target.round(), target.mode(),
        target.repositories().stream().map(r -> new Repository(r.id())).toList(), target.criteria(), target.criterionLabels(), target.obligations(), target.plannedChecks(), checks);
  }

  private Object lock(String id) { return stripes[Math.floorMod(id.hashCode(), stripes.length)]; }

  private List<Check> checks(String id) {
    synchronized (lock(id)) {
      List<Check> checks = ledger.read(id);
      if (checks.stream().noneMatch(this::orphan)) return checks;
      for (Check check : checks) if (orphan(check) && check.outcome().equals("running")) runner.cancel(check.id());
      ledger.update(id, rows -> rows.replaceAll(c -> orphan(c)
          ? c.status("interrupted", "The core restarted. Prepare a fresh attempt for the current snapshot.", null,
              clock.instant()) : c));
      return ledger.read(id);
    }
  }

  private boolean orphan(Check c) {
    return !session.equals(c.session()) && c.outcome().equals("running");
  }

  /** Binds approvals, reports and TDD evidence to the exact accepted plan and its frozen pre-write tree. */
  private static String policyVersion(RunService.VerificationTarget target) {
    if (!"tdd".equals(target.workProfile())) return "1";
    return target.tddAnchor() == null ? "" : "1:" + target.tddAnchor().plan();
  }

  public Check prepare(String id, Request request) {
    if ("agent-content".equals(request.recipe())) throw ProblemException.conflict("Agent inspection", "Only the task agent can report its document inspection.");
    return prepareCheck(id, request, false);
  }

  Check prepareCheck(String id, Request request, boolean agent) {
    var target = runs.getObject().verificationTarget(id);
    authority(target, request.tree());
    String policy = policyVersion(target);
    if (policy.isEmpty()) throw ProblemException.conflict("TDD plan pending", "Agree the executable test plan before preparing evidence.");
    var repo = repository(target, request.repository());
    if (!target.criteria().contains(request.criterion())) throw stale();
    String expected = Objects.requireNonNullElse(request.expectedFailure(), "");
    String test = Objects.requireNonNullElse(request.testFile(), "");
    VerificationRecipe.validate(request.recipe(), request.selector(), request.phase(), expected, test, target.workProfile());
    var planned = target.plannedChecks().stream().filter(c -> c.id().equals(request.criterion())).findFirst().orElse(null);
    if (planned != null && (!request.phase().equals("check") || planned.method().equals("check"))) {
      if (planned.method().equals("check") && !request.phase().equals("check")
          || !planned.matches(request.repository(), request.recipe(), request.selector(), test, expected)) {
        throw ProblemException.unprocessable("Planned check", "Use the approved repository, recipe and selector for this case.", "/criterion");
      }
    }
    for (String content : List.of(expected, test, request.selector())) {
      if (masker.text(content, new Taint(), MaskPolicy.SECRETS_ONLY).outcome().masked()) {
        throw ProblemException.unprocessable("Verification", "Remove sensitive values from the recipe.", null);
      }
    }
    String environment = runner.environment(request.recipe(), repo.worktree(), repo.tree());
    synchronized (lock(id)) {
      List<Check> history = checks(id);
      String nextId = UUID.randomUUID().toString();
      String slice = "", base = "", baseRepo = "", blob = "", expectedCase = "";
      boolean reconstructed = false;
      if (request.phase().equals("baseline")) {
        slice = nextId;
        var anchor = target.tddAnchor();
        // Each later slice may open on a completed slice of the same plan. An arbitrary later working tree
        // can only reconstruct RED against the frozen pre-implementation input.
        boolean previousGreen = history.stream().anyMatch(c -> c.policyVersion().equals(policy)
            && c.tree().equals(target.tree()) && !c.criterion().equals(request.criterion())
            && (c.phase().equals("green") || c.phase().equals("refactor")) && c.outcome().equals("passed"));
        base = previousGreen ? target.tree() : anchor.tree();
        baseRepo = previousGreen ? repo.tree() : anchor.repositories().get(repo.id());
        if (baseRepo == null) throw stale();
        reconstructed = !base.equals(target.tree()) && !runner.onlyTestChanged(repo.worktree(), baseRepo, repo.tree(), test);
      } else if (!request.phase().equals("check")) {
        Check baseline = latest(history, request.repository(), request.criterion(), "baseline");
        if (baseline == null || !baseline.policyVersion().equals(policy) || !baseline.outcome().equals("baseline-captured") || !sameRecipe(baseline, request, test, expected)) {
          throw ProblemException.conflict("TDD baseline", "Capture the baseline with this recipe, test and expected assertion first.");
        }
        slice = baseline.id();
        base = baseline.baselineTree();
        baseRepo = baseline.baselineRepositoryTree();
        blob = runner.fileIdentity(repo.worktree(), repo.tree(), test);
        if (blob.isEmpty()) throw ProblemException.conflict("TDD test", "The approved tree must contain the selected test as a regular file.");
        if (request.phase().equals("red")) {
          reconstructed = baseline.reconstructed() || !runner.onlyTestChanged(repo.worktree(), baseRepo, repo.tree(), test);
        } else {
          Check red = latest(history, request.repository(), request.criterion(), "red");
          if (red == null || !red.slice().equals(slice) || !red.outcome().equals("expected-red")
              || !red.testBlob().equals(blob) || !red.environment().equals(environment)) {
            throw ProblemException.conflict("TDD RED", "Record the expected assertion failure with these exact test bytes and environment first.");
          }
          expectedCase = red.assertionCase();
          reconstructed = red.reconstructed();
          if (request.phase().equals("refactor")) {
            Check green = latest(history, request.repository(), request.criterion(), "green");
            if (green == null || !green.slice().equals(slice) || !green.outcome().equals("passed")) {
              throw ProblemException.conflict("TDD GREEN", "Record the passing test before verifying a refactor.");
            }
          }
        }
      }
      String command = VerificationRecipe.command(request.recipe(), request.selector());
      int attempt = (int) history.stream().filter(c -> c.criterion().equals(request.criterion())
          && c.repository().equals(repo.id()) && c.recipe().equals(request.recipe()) && c.phase().equals(request.phase())).count() + 1;
      String info = request.phase().equals("baseline") ? "Capture this pre-fix Git snapshot for " + command
          : request.recipe().equals("manual-content") ? command + " against the selected criterion."
          : environment.startsWith("unavailable:") ? VerificationRunner.prerequisite(environment)
          : command + " on the selected snapshot. " + (environment.startsWith("docker-")
              ? "Disposable writable copy, private loopback, offline dependencies and no external network." : "Read-only Git object inspection.");
      Check check = new Check(nextId, repo.id(), request.criterion(), request.recipe(), request.selector(), request.phase(),
          expected, test, target.tree(), repo.tree(), target.workProfile(), target.round(), target.mode(), target.state(),
          environment, policy, VerificationRecipe.VERSION, command, base, baseRepo, slice, blob, expectedCase, reconstructed,
          session, attempt, clock.instant().toString(), null, null, "awaiting-approval", info, null, 0, 0, 0, 0);
      Check previous = latest(history, check.repository(), check.criterion(), check.phase());
      if (previous != null && sameApproval(previous, check)
          && (previous.outcome().equals("awaiting-approval") || agent && Set.of("passed", "build-passed", "baseline-captured", "expected-red", "agent-reviewed").contains(previous.outcome()))) {
        return previous;
      }
      ledger.update(id, entries -> entries.add(check));
      return check;
    }
  }

  public Check execute(String id, String checkId, String tree) {
    return execute(id, checkId, tree, false);
  }

  public Check execute(String id, String checkId, String tree, boolean background) {
    return execute(id, checkId, tree, background, () -> true, null);
  }

  Check execute(String id, String checkId, String tree, boolean background, BooleanSupplier grant, Consumer<Check> agentDone) {
    if (!grant.getAsBoolean()) throw stale();
    var target = runs.getObject().verificationTarget(id);
    authority(target, tree);
    Check approved;
    RunService.VerificationRepository repo;
    Check running;
    synchronized (lock(id)) {
      var history = checks(id);
      approved = find(history, checkId);
      if (!approved.tree().equals(tree) || !approved.policyVersion().equals(policyVersion(target))) throw stale();
      if (!approved.outcome().equals("awaiting-approval")) return approved;
      if (history.stream().anyMatch(c -> c.outcome().equals("running"))) {
        throw ProblemException.conflict("Verification running", "Wait for the current attempt or revoke it.");
      }
      if (approved.phase().equals("green") || approved.phase().equals("refactor") || approved.phase().equals("red")) {
        var baseline = latest(history, approved.repository(), approved.criterion(), "baseline");
        if (baseline == null || !baseline.id().equals(approved.slice()) || !baseline.outcome().equals("baseline-captured")) throw stale();
        if (!approved.phase().equals("red")) {
          var red = latest(history, approved.repository(), approved.criterion(), "red");
          if (red == null || !red.outcome().equals("expected-red") || !approved.testBlob().equals(red.testBlob())
              || !approved.assertionCase().equals(red.assertionCase()) || !red.slice().equals(approved.slice())) throw stale();
        }
      }
      repo = repository(target, approved.repository());
      if (!approved.repositoryTree().equals(repo.tree()) || approved.round() != target.round()
          || !approved.workProfile().equals(target.workProfile()) || !approved.mode().equals(target.mode())
          || !approved.runState().equals(target.state()) || !target.criteria().contains(approved.criterion())) throw stale();
      if (!approved.environment().startsWith("unavailable:") && !approved.environment().equals(
          runner.environment(approved.recipe(), repo.worktree(), repo.tree()))) throw stale();
      if (!capacity.tryAcquire()) throw ProblemException.conflict("Executor busy", "Wait for one of the two local check slots.");
      try {
        running = approved.status("running", "Verification started.", null, clock.instant(), session);
        update(id, running);
      } catch (RuntimeException failed) {
        capacity.release();
        throw failed;
      }
    }
    if (!background) return finish(id, approved, target, repo, grant, agentDone == null ? Caller.DESKTOP : Caller.AGENT_IN_TURN);
    Thread.ofVirtual().name("task-verification-" + checkId).start(() -> {
      try {
        Check done = finish(id, approved, target, repo, grant, agentDone == null ? Caller.DESKTOP : Caller.AGENT_IN_BACKGROUND);
        if (agentDone != null) agentDone.accept(done);
      } catch (RuntimeException failure) {
        // finish stores the interrupted outcome. The operator can inspect and retry it from the task.
        org.slf4j.LoggerFactory.getLogger(VerificationEvidence.class).warn("Task verification ended ({})",
            failure.getClass().getSimpleName());
      }
    });
    return running;
  }

  private enum Caller { DESKTOP, AGENT_IN_TURN, AGENT_IN_BACKGROUND }

  private Check finish(String id, Check approved, RunService.VerificationTarget target,
      RunService.VerificationRepository repo, BooleanSupplier grant, Caller caller) {
    boolean agent = caller != Caller.DESKTOP;
    String checkId = approved.id();
    try {
      var result = approved.phase().equals("baseline")
          ? VerificationReports.Result.outcome("baseline-captured", "The immutable pre-fix Git tree is recorded.")
          : runner.execute(approved, repo.worktree(), () -> grant.getAsBoolean() && authorized(id, approved, agent));
      String outcome = result.outcome(), diagnostic = result.diagnostic();
      if (approved.phase().equals("red")) {
        if (result.expectedAssertion()) {
          outcome = "expected-red";
          diagnostic = approved.reconstructed() ? "Expected assertion reproduced on the saved baseline with the later test."
              : "The selected assertion failed on the pre-fix implementation.";
        } else if (outcome.equals("passed")) {
          outcome = "inconclusive";
          diagnostic = "The test already passed on the baseline. Review the criterion or choose a different reproduction.";
        }
      }
      var current = runs.getObject().verificationTarget(id);
      if (!grant.getAsBoolean() || !policyVersion(current).equals(approved.policyVersion()) || !current.tree().equals(target.tree()) || !current.mode().equals(target.mode())
          || !current.workProfile().equals(target.workProfile()) || current.round() != target.round()
          || !current.criteria().equals(target.criteria()) || !sameState(current.state(), target.state(), agent)) {
        outcome = "superseded";
        diagnostic = "The run or its inputs changed during this attempt. Prepare a new check.";
      }
      Check finalCheck;
      synchronized (lock(id)) {
        var existing = find(ledger.read(id), checkId);
        if (!existing.outcome().equals("running")) return existing;
        finalCheck = existing.status(outcome, masker.text(diagnostic, new Taint(), MaskPolicy.SECRETS_ONLY).text(), result, clock.instant());
        update(id, finalCheck);
      }
      runs.getObject().verificationChanged(id, caller != Caller.AGENT_IN_TURN);
      return finalCheck;
    } catch (RuntimeException failure) {
      synchronized (lock(id)) {
        var existing = find(ledger.read(id), checkId);
        if (existing.outcome().equals("running")) update(id, existing.status("interrupted",
            "The attempt could not complete against its original run. Prepare a new check.", null, clock.instant()));
      }
      throw failure;
    } finally {
      capacity.release();
    }
  }

  private static boolean sameState(String a, String b, boolean agent) {
    return a.equals(b) || agent && Set.of("working", "idle").contains(a) && Set.of("working", "idle").contains(b);
  }

  boolean running(String id) {
    return checks(id).stream().anyMatch(c -> "running".equals(c.outcome()));
  }

  private boolean authorized(String id, Check approval, boolean agent) {
    var t = runs.getObject().verificationTarget(id);
    return approval.policyVersion().equals(policyVersion(t)) && t.tree().equals(approval.tree()) && t.round() == approval.round() && t.mode().equals(approval.mode())
        && sameState(t.state(), approval.runState(), agent) && t.workProfile().equals(approval.workProfile())
        && t.criteria().contains(approval.criterion())
        && find(ledger.read(id), approval.id()).outcome().equals("running");
  }

  public Check revoke(String id, String checkId) {
    runs.getObject().verificationTarget(id);
    synchronized (lock(id)) {
      Check check = find(checks(id), checkId);
      if (!Set.of("running","awaiting-approval").contains(check.outcome())) return check;
      var retired = check.status("revoked", "The desktop operator revoked this attempt.", null, clock.instant());
      update(id, retired);
      if (check.outcome().equals("running")) runner.cancel(checkId);
      return retired;
    }
  }

  public boolean satisfied(String id, RunService.VerificationTarget target) {
    if (target.workProfile().equals("legacy") || target.repositories().isEmpty()) return false;
    var environments = new java.util.HashMap<List<String>, String>();
    return satisfied(target, ledger.read(id), c -> {
      var repo = repository(target, c.repository());
      String active = environments.computeIfAbsent(List.of(repo.id(), c.recipe()),
          key -> runner.environment(c.recipe(), repo.worktree(), repo.tree()));
      return active.equals(c.environment());
    });
  }

  static boolean satisfied(RunService.VerificationTarget target, List<Check> history) {
    return satisfied(target, history, c -> true);
  }

  private static boolean satisfied(RunService.VerificationTarget target, List<Check> history,
      java.util.function.Predicate<Check> sameEnvironment) {
    String profile = target.workProfile();
    String policy = policyVersion(target);
    if (policy.isEmpty()) return false;
    var current = new java.util.ArrayList<Check>();
    var emptyLinkChecks = new java.util.ArrayList<Check>();
    for (var repo : target.repositories()) {
      Set<List<String>> seen = new HashSet<>();
      for (Check c : history.reversed()) {
        if (!c.repository().equals(repo.id()) || !c.repositoryTree().equals(repo.tree())
            || !c.workProfile().equals(profile) || !target.criteria().contains(c.criterion())
            || !c.policyVersion().equals(policy) || !c.recipeVersion().equals(VerificationRecipe.VERSION)) continue;
        if (Set.of("revoked", "superseded", "awaiting-approval").contains(c.outcome())) continue;
        if (!Set.of("check", "green", "refactor").contains(c.phase())
            || !seen.add(List.of(c.criterion(), c.recipe(), c.selector(), c.phase()))) continue;
        if (c.recipe().equals("markdown-links") && c.outcome().equals("inconclusive") && c.discovered() == 0) {
          emptyLinkChecks.add(c);
          continue;
        }
        if (!Set.of("passed", "build-passed", "manual-passed", "agent-reviewed").contains(c.outcome()) || !sameEnvironment.test(c)) return false;
        current.add(c);
      }
    }
    for (var empty : emptyLinkChecks) {
      if (current.stream().noneMatch(c -> Set.of("manual-content", "agent-content").contains(c.recipe()) && c.repository().equals(empty.repository())
          && c.criterion().equals(empty.criterion()) && c.selector().equals(empty.selector()))) return false;
    }
    for (var requirement : target.obligations()) {
      if (current.stream().noneMatch(c -> c.repository().equals(requirement.repository())
          && VerificationRequirements.matches(requirement, c, profile))) return false;
    }
    for (String criterion : target.criteria()) {
      boolean covered = false;
      var planned = target.plannedChecks().stream().filter(c -> c.id().equals(criterion)).findFirst().orElse(null);
      for (var repo : target.repositories()) {
        if (planned != null && !planned.repository().equals(repo.id())) continue;
        var scoped = target.obligations().stream().filter(o -> o.repository().equals(repo.id())).toList();
        if (planned == null && scoped.isEmpty() && !target.obligations().isEmpty()) continue;
        if (planned != null && "check".equals(planned.method())) {
          covered = current.stream().anyMatch(c -> c.repository().equals(repo.id()) && c.criterion().equals(criterion)
              && c.phase().equals("check") && planned.matches(c.repository(), c.recipe(), c.selector(), "", ""));
        } else if (profile.equals("tdd")) {
          var applicable = history.stream().filter(c -> c.repository().equals(repo.id()) && c.criterion().equals(criterion)
              && c.workProfile().equals(profile) && c.policyVersion().equals(policy)
              && c.recipeVersion().equals(VerificationRecipe.VERSION)).toList();
          covered = completedSlice(applicable, repo.tree());
        } else {
          covered = current.stream().anyMatch(c -> c.repository().equals(repo.id()) && c.criterion().equals(criterion)
              && !c.recipe().equals("npm-build") && (scoped.isEmpty() || scoped.stream()
                  .anyMatch(o -> VerificationRequirements.matches(o, c, profile))));
        }
        if (covered) break;
      }
      if (!covered) return false;
    }
    return !target.criteria().isEmpty() || target.obligations().isEmpty();
  }

  private static boolean completedSlice(List<Check> history, String tree) {
    Check baseline = null, red = null, green = null;
    for (Check c : history) {
      switch (c.phase()) {
        case "baseline" -> { baseline = c; red = null; green = null; }
        case "red" -> { red = c; green = null; }
        case "green", "refactor" -> green = c;
        default -> { }
      }
    }
    return baseline != null && baseline.outcome().equals("baseline-captured") && red != null
        && red.slice().equals(baseline.id()) && red.outcome().equals("expected-red") && green != null
        && green.slice().equals(red.slice()) && green.testBlob().equals(red.testBlob())
        && green.assertionCase().equals(red.assertionCase()) && green.repositoryTree().equals(tree)
        && green.outcome().equals("passed");
  }

  public boolean redReady(String id, String criterion, RunService.TddAnchor anchor) {
    if (anchor == null) return false;
    String policy = "1:" + anchor.plan();
    var checks = ledger.read(id);
    var red = checks.reversed().stream().filter(c -> c.criterion().equals(criterion) && c.phase().equals("red")
        && policy.equals(c.policyVersion())).findFirst().orElse(null);
    if (red == null || !red.outcome().equals("expected-red")) return false;
    var baseline = latest(checks, red.repository(), criterion, "baseline");
    return baseline != null && baseline.id().equals(red.slice()) && baseline.outcome().equals("baseline-captured")
        && baseline.policyVersion().equals(policy) && red.baselineTree().equals(baseline.baselineTree());
  }

  private void update(String id, Check replacement) {
    ledger.update(id, checks -> checks.replaceAll(c -> c.id().equals(replacement.id()) ? replacement : c));
  }

  private static boolean sameApproval(Check a, Check b) {
    return a.tree().equals(b.tree()) && a.repositoryTree().equals(b.repositoryTree())
        && a.round() == b.round() && a.mode().equals(b.mode()) && a.runState().equals(b.runState())
        && a.workProfile().equals(b.workProfile()) && a.policyVersion().equals(b.policyVersion())
        && a.recipeVersion().equals(b.recipeVersion()) && a.environment().equals(b.environment())
        && a.recipe().equals(b.recipe()) && a.selector().equals(b.selector()) && a.testFile().equals(b.testFile())
        && a.expectedFailure().equals(b.expectedFailure()) && a.testBlob().equals(b.testBlob())
        && a.assertionCase().equals(b.assertionCase()) && a.baselineTree().equals(b.baselineTree())
        && a.baselineRepositoryTree().equals(b.baselineRepositoryTree())
        && (a.phase().equals("baseline") || a.slice().equals(b.slice()));
  }

  private static boolean sameRecipe(Check c, Request r, String file, String expected) {
    return c.recipe().equals(r.recipe()) && c.selector().equals(r.selector()) && c.testFile().equals(file)
        && c.expectedFailure().equals(expected);
  }

  private static Check latest(List<Check> checks, String repo, String criterion, String phase) {
    return checks.reversed().stream().filter(c -> c.repository().equals(repo) && c.criterion().equals(criterion)
        && c.phase().equals(phase)).findFirst().orElse(null);
  }

  private static Check find(List<Check> checks, String id) {
    return checks.stream().filter(c -> c.id().equals(id)).findFirst()
        .orElseThrow(() -> ProblemException.notFound("Verification", "No such check in this run."));
  }

  private static RunService.VerificationRepository repository(RunService.VerificationTarget target, String id) {
    return target.repositories().stream().filter(r -> Objects.equals(r.id(), id)).findFirst().orElseThrow(VerificationEvidence::stale);
  }

  private static void authority(RunService.VerificationTarget target, String tree) {
    if (!target.tree().equals(tree)) throw stale();
    if (!Set.of("ask", "edit", "bypass").contains(target.mode()) || Set.of("handed-off", "discarded").contains(target.state())) {
      throw ProblemException.conflict("Verification unavailable", "This run's permissions or state do not allow execution.");
    }
    if (target.workProfile().equals("legacy") && !target.state().equals("stopped")) {
      throw ProblemException.conflict("Legacy verification", "Stop the legacy run before independently verifying its worktree.");
    }
  }

  private static ProblemException stale() {
    return ProblemException.conflict("Verification changed", "Refresh and approve the current run, recipe and input snapshot.");
  }
}
